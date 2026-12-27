package main

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPlaybackObservationBoundToRevision(t *testing.T) {
	p := Provider{ID: "normal", Revision: "rev", Managed: true, MediaHosts: []string{"media.example.org"}}
	s := newService("", testToken, map[string]Provider{"normal": p})
	token := s.put("alice", "normal", "observe", p.Revision, "media.example.org")
	post := func(user, host string, admin bool) int {
		r := httptest.NewRequest("POST", "/v1/observe", strings.NewReader(`{"ticket":"`+token+`","host":"`+host+`"}`))
		r.Header.Set("Authorization", "Bearer "+testToken)
		r.Header.Set("X-MyTV-User", user)
		if admin {
			r.Header.Set("X-MyTV-Admin", "1")
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w.Code
	}
	if post("alice", "cdn.example.org", false) != 403 || post("bob", "cdn.example.org", true) != 400 {
		t.Fatal("scope")
	}
	for _, h := range []string{"media.example.org", "cdn.example.org/path?secret=yes", "127.0.0.1", "*.example.org", "bad.internal"} {
		if post("alice", h, true) != 400 {
			t.Fatal("invalid observation", h)
		}
	}
	if post("alice", "cdn.example.org", true) != 200 || post("alice", "cdn.example.org", true) != 200 {
		t.Fatal("valid candidate")
	}
	if len(s.segmentHostsFor(p.Revision)) != 1 || len(s.candidateHosts(p.Revision)) != 0 || len(s.activeProviders()[p.ID].SegmentHosts) != 0 {
		t.Fatal("unexpected approval")
	}
	p.Revision = "new"
	s.providers[p.ID] = p
	if post("alice", "cdn.example.org", true) != 400 {
		t.Fatal("stale observation accepted")
	}
}
func TestBoundCoverLookup(t *testing.T) {
	p := Provider{ID: "private", Private: true, Revision: "rev"}
	s := newService("", testToken, map[string]Provider{p.ID: p})
	u := "user\x00grant"
	token := metadataCoverTicket(s, u+"\x00rev", p, obj{"cover": "https://img.example.org/cover.jpg"})
	if s.lookupCover(u, token, true) == "" || s.lookupCover("user", token, false) != "" || s.lookupCover("user\x00new", token, true) != "" {
		t.Fatal("invalid binding")
	}
	p.Revision = "new"
	s.providers[p.ID] = p
	if s.lookupCover(u, token, true) != "" {
		t.Fatal("stale ticket")
	}
}
