package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func managerFixture(id, version string, mature bool) string {
	return `export const meta={id:"` + id + `",name:"Managed fixture",version:"` + version + `",protocol:1,mature:` + boolText(mature) + `};
export default ()=>({
  home:{getSections(){return {items:[]};}},
  search:{search(){return {items:[]};}},
  catalog:{getCategories(){return [];},list(){return {items:[]};}},
  media:{getDetail(){return {id:"m",title:"M",playlists:[]};},resolvePlayback(){return {streams:[]};}}
});`
}

func boolText(value bool) string {
	if value {
		return "true"
	}
	return "false"
}

func managerTestSetup(t *testing.T) (*pluginManager, string) {
	t.Helper()
	binary := os.Getenv("HGHUB_MANAGER_TEST_HOST")
	if binary == "" {
		binary = os.Getenv("HGHUB_TEST_HOST")
	}
	if info, err := os.Stat(binary); err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
		t.Skip("dev_host is unavailable")
	}
	code := []byte(managerFixture("seed.source", "1.0.0", false))
	digest := sha256.Sum256(code)
	seed := map[string]Provider{"seed.source": {
		ID: "seed.source", Name: "Seed", Version: "1.0.0", Code: code,
		MediaHosts: []string{"media.example.com"}, Methods: []string{"home.getSections"},
		Revision: hex.EncodeToString(digest[:]),
	}}
	m, err := openManager(t.TempDir(), binary, seed)
	if err != nil {
		t.Fatal(err)
	}
	return m, binary
}

func TestPluginManagerLifecycleAndImmutableSnapshots(t *testing.T) {
	m, _ := managerTestSetup(t)
	initial := m.Snapshot()
	initial["seed.source"] = Provider{}
	if got := m.Snapshot()["seed.source"].ID; got != "seed.source" {
		t.Fatalf("snapshot map was mutable: %q", got)
	}
	all := m.All()
	if _, ok := all["seed.source"]; !ok {
		t.Fatal("seed was not migrated")
	}

	code := managerFixture("managed.source", "1.0.0", false)
	digest := sha256.Sum256([]byte(code))
	preview, err := m.Manage(context.Background(), obj{"action": "preview", "code": code})
	if err != nil || preview["id"] != "managed.source" || preview["mature"] != false || preview["sha256"] != hex.EncodeToString(digest[:]) {
		t.Fatalf("preview=%v err=%v", preview, err)
	}
	if _, err := m.Manage(context.Background(), obj{"action": "install", "code": code, "sha256": hex.EncodeToString(digest[:]), "rating": "normal", "mediaHosts": []string{"media.example.com"}}); err != nil {
		t.Fatal(err)
	}
	if got := m.Snapshot()["managed.source"]; got.ID != "" {
		t.Fatalf("new install unexpectedly enabled: %#v", got)
	}
	if _, err := m.Manage(context.Background(), obj{"action": "enable", "id": "managed.source"}); err != nil {
		t.Fatal(err)
	}
	firstRevision := m.Snapshot()["managed.source"].Revision
	if got := m.Snapshot()["managed.source"]; got.Version != "1.0.0" || got.Revision == "" {
		t.Fatalf("enabled provider=%#v", got)
	}
	if _, err := m.Manage(context.Background(), obj{"action": "disable", "id": "managed.source"}); err != nil {
		t.Fatal(err)
	}
	if got := m.All()["managed.source"]; got.Revision == firstRevision {
		t.Fatal("disable reused the previous revision")
	}
	if _, err := m.Manage(context.Background(), obj{"action": "enable", "id": "managed.source"}); err != nil {
		t.Fatal(err)
	}

	updated := managerFixture("managed.source", "2.0.0", false)
	updatedDigest := sha256.Sum256([]byte(updated))
	if _, err := m.Manage(context.Background(), obj{"action": "install", "code": updated, "sha256": hex.EncodeToString(updatedDigest[:]), "rating": "normal", "mediaHosts": []string{"media.example.com"}}); err != nil {
		t.Fatal(err)
	}
	updatedRevision := m.Snapshot()["managed.source"].Revision
	if got := m.Snapshot()["managed.source"]; got.Version != "2.0.0" || got.Revision == firstRevision {
		t.Fatalf("enabled update did not switch: %#v", got)
	}
	if _, err := m.Manage(context.Background(), obj{"action": "rollback", "id": "managed.source"}); err != nil {
		t.Fatal(err)
	}
	if got := m.Snapshot()["managed.source"]; got.Version != "1.0.0" || got.Revision == updatedRevision {
		t.Fatalf("rollback provider=%#v", got)
	}
	if _, err := m.Manage(context.Background(), obj{"action": "disable", "id": "managed.source"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := m.Snapshot()["managed.source"]; ok {
		t.Fatal("disabled provider remained in Snapshot")
	}
	if _, ok := m.All()["managed.source"]; !ok {
		t.Fatal("disabled provider missing from All")
	}
	if len(m.state.Generations["managed.source"]) != managerMaxGenerations {
		t.Fatalf("generations=%d want=%d", len(m.state.Generations["managed.source"]), managerMaxGenerations)
	}
}

func TestPluginManagerRejectsMatureDowngradeAndDigestMismatch(t *testing.T) {
	m, _ := managerTestSetup(t)
	code := managerFixture("mature.source", "1.0.0", true)
	digest := sha256.Sum256([]byte(code))
	if _, err := m.Manage(context.Background(), obj{"action": "preview", "id": "wrong.source", "code": code}); err == nil {
		t.Fatal("preview accepted mismatched id")
	}
	if _, err := m.Manage(context.Background(), obj{"action": "install", "code": code, "sha256": hex.EncodeToString(digest[:]), "rating": "normal", "mediaHosts": []string{"media.example.com"}}); err == nil {
		t.Fatal("mature source was downgraded to normal")
	}
	if _, err := m.Manage(context.Background(), obj{"action": "install", "code": code, "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "rating": "adult", "mediaHosts": []string{"media.example.com"}}); err == nil {
		t.Fatal("digest mismatch was accepted")
	}
}

func TestPluginManagerRejectsPrivateRatingOverwriteAndRestoresOnPersistFailure(t *testing.T) {
	m, binary := managerTestSetup(t)
	privateSeedCode := []byte(managerFixture("private-seed.source", "1.0.0", false))
	privateManager, err := openManager(t.TempDir(), binary, map[string]Provider{
		"private-seed.source": {ID: "private-seed.source", Name: "Private", Version: "1.0.0", Code: privateSeedCode, Private: true, MediaHosts: []string{"media.example.com"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(privateSeedCode)
	if _, err := privateManager.Manage(context.Background(), obj{"action": "install", "id": "private-seed.source", "code": string(privateSeedCode), "sha256": hex.EncodeToString(digest[:]), "rating": "normal", "mediaHosts": []string{"media.example.com"}}); err == nil {
		t.Fatal("normal rating overwrote a private provider")
	}

	before := m.Snapshot()["seed.source"]
	oldRoot := m.root
	m.root = filepath.Join(t.TempDir(), "missing")
	if _, err := m.Manage(context.Background(), obj{"action": "disable", "id": "seed.source"}); err == nil {
		t.Fatal("persist failure was not returned")
	}
	m.root = oldRoot
	after := m.Snapshot()["seed.source"]
	if after.Revision != before.Revision {
		t.Fatalf("memory state changed after persist failure: before=%q after=%q", before.Revision, after.Revision)
	}
}

func TestPluginManagerPersistsAndDetectsTampering(t *testing.T) {
	dir := t.TempDir()
	binary := os.Getenv("HGHUB_MANAGER_TEST_HOST")
	if binary == "" {
		binary = os.Getenv("HGHUB_TEST_HOST")
	}
	if _, err := os.Stat(binary); err != nil {
		t.Skip("dev_host is unavailable")
	}
	code := []byte(managerFixture("persist.source", "1.0.0", false))
	m, err := openManager(dir, binary, map[string]Provider{"persist.source": {ID: "persist.source", Name: "Persist", Version: "1.0.0", Code: code, MediaHosts: []string{"media.example.com"}}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Manage(context.Background(), obj{"action": "disable", "id": "persist.source"}); err != nil {
		t.Fatal(err)
	}
	if _, err := openManager(dir, binary, nil); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, managerStateName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	data[len(data)-2] ^= 1
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := openManager(dir, binary, nil); err == nil {
		t.Fatal("tampered state was accepted")
	}
}

func TestCandidateReadFailurePreservesLivePlugin(t *testing.T) {
	m, _ := managerTestSetup(t)
	before := m.Snapshot()["seed.source"]
	code := strings.Replace(managerFixture("seed.source", "2.0.0", false), "getSections(){return {items:[]};}", "getSections(){throw new Error('fixture offline');}", 1)
	digest := sha256.Sum256([]byte(code))
	_, err := m.Manage(context.Background(), obj{"action": "install", "id": "seed.source", "code": code, "sha256": hex.EncodeToString(digest[:]), "rating": "normal", "mediaHosts": []string{"media.example.com"}})
	if err == nil || err.Error() != "candidate check failed" {
		t.Fatalf("expected candidate read to fail, got %v", err)
	}
	if after := m.Snapshot()["seed.source"]; after.Revision != before.Revision || after.Version != before.Version {
		t.Fatal("previous live version was replaced")
	}
}
