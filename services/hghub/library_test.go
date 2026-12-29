package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"
	"testing"
)

func libraryFixture(id, v, grade string) libraryEntry {
	code := managerFixture(id, v, grade == "adult")
	sum := sha256.Sum256([]byte(code))
	return libraryEntry{Code: code, SHA256: hex.EncodeToString(sum[:]), ID: id, Version: v, Grade: grade, Repositories: []string{"qa/test"}}
}
func TestLibraryMergeIdentitiesAndPartialVerification(t *testing.T) {
	m, binary := managerTestSetup(t)
	existing := m.Snapshot()["seed.source"]
	a := libraryFixture("new.source", "1.0.0", "normal")
	b := libraryFixture("new.source", "1.1.0", "missing")
	c := libraryFixture("private.source", "1.0.0", "adult")
	input := libraryBundle{Entries: []libraryEntry{a, b, a, c}, Approved: map[string]libraryPolicy{a.SHA256: {Roots: []string{"stream.example.com"}}}}
	for i := 0; i < 2; i++ {
		if err := m.mergeLibrary(input); err != nil {
			t.Fatal(err)
		}
	}
	if len(m.All()) != 4 || len(m.Snapshot()) != 2 || m.Snapshot()["seed.source"].Revision != existing.Revision {
		t.Fatal("merge changed existing state")
	}
	alias := b.ID + "-" + b.SHA256[:12]
	if p := m.All()[alias]; p.nativeID() != b.ID || !p.Private || !p.Unclassified {
		t.Fatal("private alias incorrect")
	}
	if _, e := m.Manage(context.Background(), obj{"action": "enable", "id": alias}); e != nil {
		t.Fatal(e)
	}
	pool := newRuntimePool(binary, t.TempDir())
	defer pool.Close()
	if _, e := pool.Call(context.Background(), "user\x00grant", m.Snapshot()[alias], "search.search", obj{"query": "x"}); e != nil {
		t.Fatal(e)
	}
	if _, e := m.Manage(context.Background(), obj{"action": "remove", "id": alias}); e != nil {
		t.Fatal(e)
	}
	if _, ok := m.Snapshot()[a.ID]; !ok {
		t.Fatal("removed other version")
	}
	before, _ := os.ReadFile(m.root + "/plugins.json")
	bad := libraryFixture("bad.source", "1.0.0", "adult")
	if err := m.mergeLibrary(libraryBundle{Entries: []libraryEntry{bad}, Approved: map[string]libraryPolicy{bad.SHA256: {Roots: []string{"example.com"}}}}); err == nil {
		t.Fatal("auto-enabled private plugin")
	}
	after, _ := os.ReadFile(m.root + "/plugins.json")
	if string(before) != string(after) {
		t.Fatal("failed import wrote partial state")
	}
}
func TestCandidateDoesNotGrantAccess(t *testing.T) {
	s := newService("", testToken, nil)
	p := Provider{ID: "one", Revision: "v1", Managed: true}
	s.noteCandidate(p, "media.example.com")
	s.noteCandidate(p, "*.example.com")
	if got := s.candidateHosts("v1"); len(got) != 1 || got[0] != "media.example.com" || len(p.MediaHosts) > 0 {
		t.Fatal(got)
	}
	if len(s.candidateHosts("v2")) > 0 {
		t.Fatal("candidate mixed across revisions")
	}
}
func TestPermissionResetAndBrowseOnly(t *testing.T) {
	m, _ := managerTestSetup(t)
	id := "seed.source"
	for _, hosts := range [][]string{{}, {"film.example.com"}} {
		old := m.Snapshot()[id]
		if _, err := m.Manage(context.Background(), obj{"action": "permissions", "id": id, "mediaHosts": hosts}); err != nil {
			t.Fatal(err)
		}
		p := m.Snapshot()[id]
		if p.Revision == old.Revision || strings.Join(p.MediaHosts, ",") != strings.Join(hosts, ",") {
			t.Fatal("policy did not change")
		}
	}
}
