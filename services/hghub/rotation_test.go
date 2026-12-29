package main

import (
	"context"
	"net"
	"testing"
)

func TestRotationScope(t *testing.T) {
	p := Provider{ID: "rotating", Managed: true, Revision: "one", RotatingParent: "cdn.example.com", MediaHosts: []string{"one.cdn.example.com", "two.cdn.example.com"}}
	lookup := func(_ context.Context, _ string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
	}
	sample := func(u string) obj { return obj{"streams": []any{obj{"url": u, "format": "hls"}}} }
	valid := "https://new.cdn.example.com/list.m3u8"
	for _, url := range []string{"https://a.b.cdn.example.com/", "https://cdn.example.com/", "http://new.cdn.example.com/", "https://new.cdn.example.com:8080/", "https://new.cdn.example.com.other.com/", "https://badcdn.example.com/"} {
		if _, err := selectDirect(context.Background(), sample(url), p.MediaHosts, p.RotatingParent, lookup); err == nil {
			t.Fatal("unexpected permission", url)
		}
	}
	if _, err := selectDirect(context.Background(), sample(valid), p.MediaHosts, "", lookup); err == nil {
		t.Fatal("unapproved source")
	}
	if _, err := selectDirect(context.Background(), sample(valid), p.MediaHosts, p.RotatingParent, lookup); err != nil {
		t.Fatal(err)
	}
	mixed := func(_ context.Context, _ string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}, {IP: net.ParseIP("192.168.0.1")}}, nil
	}
	if _, err := selectDirect(context.Background(), sample(valid), p.MediaHosts, p.RotatingParent, mixed); err == nil {
		t.Fatal("mixed addresses")
	}
	s := newService("", testToken, map[string]Provider{p.ID: p})
	key := s.issueFrameFor("u", p, "new.cdn.example.com")
	if got := s.frameHosts("u", key, false); len(got) != 1 || got[0] != "new.cdn.example.com" {
		t.Fatal(got)
	}
}
func TestRotationEligibility(t *testing.T) {
	g := managerGeneration{Grade: "normal", Managed: true, RotatingParent: "example.com", MediaHosts: []string{"a.example.com", "b.example.com"}}
	if !g.validRotation() {
		t.Fatal("valid scope rejected")
	}
	g.Private = true
	if g.validRotation() {
		t.Fatal("private scope")
	}
	g.Private = false
	g.MediaHosts[1] = "other.com"
	if g.validRotation() {
		t.Fatal("foreign anchor")
	}
}
