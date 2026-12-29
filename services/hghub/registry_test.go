package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type testEntry struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Version    string   `json:"version"`
	File       string   `json:"file"`
	SHA256     string   `json:"sha256"`
	Enabled    bool     `json:"enabled"`
	Rating     string   `json:"rating"`
	MediaHosts []string `json:"mediaHosts"`
}

func putTestRegistry(t *testing.T, dir string, entries []testEntry) string {
	t.Helper()
	b, err := json.Marshal(map[string]any{"providers": entries})
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "registry.json")
	if err := os.WriteFile(p, b, 0600); err != nil {
		t.Fatal(err)
	}
	return p
}

func putCode(t *testing.T, dir, name, code string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(code), 0600); err != nil {
		t.Fatal(err)
	}
	return p
}

func entryFor(id, version, file, code string) testEntry {
	digest := sha256.Sum256([]byte(code))
	return testEntry{ID: id, Name: "Provider", Version: version, File: file,
		SHA256: hex.EncodeToString(digest[:]), Enabled: true, Rating: "normal",
		MediaHosts: []string{"media.example.com"}}
}

func TestLoadRegistrySelectsHighestEligibleVersion(t *testing.T) {
	dir := t.TempDir()
	putCode(t, dir, "v1.js", "one")
	putCode(t, dir, "v2.js", "two")
	putCode(t, dir, "v3.js", "three")
	e1 := entryFor("source", "1.0.0", "v1.js", "one")
	e2 := entryFor("source", "2.0.0", "v2.js", "two")
	e3 := entryFor("source", "3.0.0", "v3.js", "three")
	e3.Enabled = false
	p := putTestRegistry(t, dir, []testEntry{e1, e3, e2})
	got, err := loadRegistry(p)
	if err != nil {
		t.Fatal(err)
	}
	if got["source"].Version != "2.0.0" || string(got["source"].Code) != "two" {
		t.Fatalf("selected provider = %#v, want version 2.0.0", got["source"])
	}
}

func TestLoadRegistryFiltersNonNormalAndDisabled(t *testing.T) {
	dir := t.TempDir()
	putCode(t, dir, "a.js", "a")
	putCode(t, dir, "b.js", "b")
	a := entryFor("a", "1.0.0", "a.js", "a")
	a.Rating = "private"
	b := entryFor("b", "1.0.0", "b.js", "b")
	b.Enabled = false
	got, err := loadRegistry(putTestRegistry(t, dir, []testEntry{a, b}))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 0 {
		t.Fatalf("got %v; want no eligible providers", got)
	}
}

func TestLoadRegistryRejectsDuplicateVersionAndHashMismatch(t *testing.T) {
	for _, tc := range []struct {
		name    string
		entries []testEntry
		want    string
	}{
		{name: "duplicate", entries: func() []testEntry { e := entryFor("x", "1.0.0", "x.js", "code"); return []testEntry{e, e} }(), want: "duplicate"},
		{name: "hash", entries: []testEntry{func() testEntry {
			e := entryFor("x", "1.0.0", "x.js", "code")
			e.SHA256 = strings.Repeat("0", 64)
			return e
		}()}, want: "mismatch"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			putCode(t, dir, "x.js", "code")
			_, err := loadRegistry(putTestRegistry(t, dir, tc.entries))
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %v, want containing %q", err, tc.want)
			}
		})
	}
}

func TestLoadRegistryRejectsTraversalAndSymlink(t *testing.T) {
	t.Run("traversal", func(t *testing.T) {
		dir := t.TempDir()
		outside := filepath.Join(filepath.Dir(dir), "outside-provider.js")
		if err := os.WriteFile(outside, []byte("code"), 0600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(outside) })
		e := entryFor("x", "1.0.0", "../outside-provider.js", "code")
		_, err := loadRegistry(putTestRegistry(t, dir, []testEntry{e}))
		if err == nil || !strings.Contains(err.Error(), "escapes") {
			t.Fatalf("error = %v, want path escape", err)
		}
	})
	t.Run("symlink", func(t *testing.T) {
		dir := t.TempDir()
		target := putCode(t, dir, "target.js", "code")
		if err := os.Symlink(target, filepath.Join(dir, "link.js")); err != nil {
			t.Fatal(err)
		}
		e := entryFor("x", "1.0.0", "link.js", "code")
		_, err := loadRegistry(putTestRegistry(t, dir, []testEntry{e}))
		if err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("error = %v, want symlink rejection", err)
		}
	})
}

func TestLoadRegistryRejectsNonConcreteMediaHost(t *testing.T) {
	dir := t.TempDir()
	putCode(t, dir, "x.js", "code")
	e := entryFor("x", "1.0.0", "x.js", "code")
	e.MediaHosts = []string{"*.example.com"}
	_, err := loadRegistry(putTestRegistry(t, dir, []testEntry{e}))
	if err == nil || !strings.Contains(err.Error(), "media host") {
		t.Fatalf("error = %v, want host rejection", err)
	}
}
