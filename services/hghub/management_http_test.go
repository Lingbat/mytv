package main

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestFrameTicketAndGrantLifetime(t *testing.T) {
	p := Provider{ID: "dynamic", Revision: "one", Managed: true, Private: true, MediaHosts: []string{"media.example.com"}, SegmentHosts: []string{"cdn.example.com"}}
	s := newService("", testToken, map[string]Provider{p.ID: p})
	grant := strings.Repeat("g", 43)
	u := "alice\x00" + grant
	scoped := u + "\x00one"
	a := s.put(scoped, p.ID, "media", "a", "")
	if s.put(scoped, p.ID, "media", "a", "") != a {
		t.Fatal("duplicate IDs across pages")
	}
	key := s.issueFrame(u, p)
	call := func(user, op, binding string) int {
		body := `{"space":"private"}`
		if op == "frame" {
			body = `{"space":"private","ticket":"` + key + `"}`
		}
		r := httptest.NewRequest("POST", "/v1/"+op, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+testToken)
		r.Header.Set("X-MyTV-User", user)
		r.Header.Set("X-MyTV-Private-Binding", binding)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if op == "frame" && w.Code == 200 && (!strings.Contains(w.Body.String(), "cdn.example.com") || strings.Contains(w.Body.String(), "dynamic")) {
			t.Fatal("wrong policy")
		}
		return w.Code
	}
	if call("alice", "frame", grant) != 200 || call("bob", "frame", grant) != 400 || call("alice", "frame", strings.Repeat("a", 43)) != 400 {
		t.Fatal("ticket binding")
	}
	old := key
	h := s.handles[key]
	h.until = time.Now().Add(-time.Minute)
	s.handles[key] = h
	if call("alice", "frame", grant) != 400 {
		t.Fatal("expired ticket")
	}
	key = s.issueFrame(u, p)
	if key == old {
		t.Fatal("ticket reused")
	}
	updated := p
	updated.Revision = "two"
	updatedProviders := map[string]Provider{p.ID: updated}
	s.live.Store(&updatedProviders)
	if call("alice", "frame", grant) != 400 {
		t.Fatal("ticket survived update")
	}
	if call("alice", "revoke", grant) != 200 || call("alice", "providers", grant) != 403 || s.get(a, scoped, p.ID, "media", "") != "" {
		t.Fatal("revoke did not retire handles")
	}
}

func TestManagedCatalogReopenWithoutSeed(t *testing.T) {
	root := t.TempDir()
	s := newService("unused", testToken, testProviders())
	if err := s.startManaged(root); err != nil {
		t.Fatal(err)
	}
	s.pool.Close()
	reopened := newService("unused", testToken, nil)
	if err := reopened.startManaged(root); err != nil {
		t.Fatal(err)
	}
	defer reopened.pool.Close()
	if len(reopened.activeProviders()) != 2 {
		t.Fatal("lost seed")
	}
}
