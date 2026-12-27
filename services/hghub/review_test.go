package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"strings"
	"testing"
)

func TestReviewCandidateFromResolve(t *testing.T) {
	ps := testProviders()
	s := newService("", testToken, ps)
	s.run = func(context.Context, string, []byte, string, string, obj) (obj, error) {
		return obj{"streams": []any{obj{"format": "hls", "kind": "media", "url": "https://new.example.org/private.m3u8?token=sensitive"}}}, nil
	}
	const user = "private-user"
	const id = "source-a"
	m := s.put(user, id, "media", "mid", "")
	pl := s.put(user, id, "playlist", "pl", m)
	ep := s.put(user, id, "episode", "ep", pl)
	b, _ := json.Marshal(obj{"provider": id, "mediaId": m, "playlistId": pl, "episodeId": ep})
	var logs, report bytes.Buffer
	before := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(before)
	w := requestService(s, "POST", "/v1/resolve", user, string(b))
	if w.Code != 422 || !strings.Contains(w.Body.String(), "host_not_allowed") || strings.Contains(w.Body.String(), "example.org") {
		t.Fatalf("unexpected response %d %s", w.Code, w.Body)
	}
	for _, bad := range []string{"sensitive", "private", testToken, m, ep, pl} {
		if strings.Contains(logs.String(), bad) {
			t.Fatal("unexpected sensitive log field")
		}
	}
	if err := reviewHosts(ps, strings.NewReader(strings.Repeat(logs.String(), 2)), &report); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(report.String(), `"observations":2`) || !strings.Contains(report.String(), "new.example.org") {
		t.Fatalf("wrong report %s", report.String())
	}
	if !pendingHost(ps[id], "new.example.org") {
		t.Fatal("review changed admission")
	}
}
func TestReviewDropsInvalidOrStaleEvents(t *testing.T) {
	var out bytes.Buffer
	input := "date time mytv_candidate source-a 0.8.0 old.example.org\ndate time mytv_candidate missing 1.0.0 new.example.org\n"
	for _, h := range []string{"media.example.com", "a.local", "host.internal", "127.0.0.1", "*.example.org", "oops.com/path", "a.123", "a.example.org?token=abc", "one.org another.org"} {
		input += "date time mytv_candidate source-a 1.0.0 " + h + "\n"
	}
	if err := reviewHosts(testProviders(), strings.NewReader(input), &out); err != nil || strings.TrimSpace(out.String()) != `{"pending":[]}` {
		t.Fatalf("%v / %s", err, out.String())
	}
}
