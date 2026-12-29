package main

import (
	"context"
	"net"
	"reflect"
	"testing"
)

func TestDirectStreamReturnsOnlySafeDirectFields(t *testing.T) {
	raw := map[string]any{"streams": []any{map[string]any{
		"url": "https://media.example.test:443/video.m3u8?sig=abc", "format": "hls",
		"kind":    "media",
		"headers": map[string]any{"Referer": "https://site.test", "Origin": "https://site.test", "User-Agent": "player"},
		"referer": "https://site.test", "origin": "https://site.test", "userAgent": "ignored",
	}}}
	lookup := func(_ context.Context, host string) ([]net.IPAddr, error) {
		if host != "media.example.test" {
			t.Fatalf("lookup host = %q", host)
		}
		return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
	}
	got, err := directStreamWithLookup(context.Background(), raw, []string{"media.example.test"}, lookup)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"mode": "direct", "url": "https://media.example.test:443/video.m3u8?sig=abc", "format": "hls"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("directStream = %#v, want %#v", got, want)
	}
}

func TestDirectStreamKindMustBeMediaWhenNonempty(t *testing.T) {
	for _, kind := range []any{"external", "page", "subtitle", 42} {
		_, err := directStreamWithLookup(context.Background(), map[string]any{"streams": []any{
			map[string]any{"url": "https://media.example.test/a.m3u8", "format": "hls", "kind": kind},
		}}, []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
			return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
		})
		if err == nil {
			t.Errorf("accepted stream kind %#v", kind)
		}
	}
	for _, kind := range []any{"", "media"} {
		_, err := directStreamWithLookup(context.Background(), map[string]any{"streams": []any{
			map[string]any{"url": "https://media.example.test/a.m3u8", "format": "hls", "kind": kind},
		}}, []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
			return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
		})
		if err != nil {
			t.Errorf("rejected stream kind %#v: %v", kind, err)
		}
	}
}

func TestDirectStreamHeaderAllowlist(t *testing.T) {
	for _, headers := range []any{
		map[string]any{"Authorization": "Bearer secret"},
		map[string]any{"Cookie": "session=secret"},
		map[string]any{"X-Forwarded-For": "127.0.0.1"},
		map[string]any{"Referer": "line1\r\nAuthorization: secret"},
		[]string{"Referer"},
	} {
		_, err := directStreamWithLookup(context.Background(), map[string]any{"streams": []any{
			map[string]any{"url": "https://media.example.test/a.m3u8", "format": "hls", "headers": headers},
		}}, []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
			return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
		})
		if err == nil {
			t.Errorf("accepted unsafe headers %#v", headers)
		}
	}
}

func TestDirectStreamUsesFirstAcceptableCandidate(t *testing.T) {
	raw := map[string]any{"streams": []any{
		map[string]any{"url": "https://sub.media.example.test/a.mp4", "format": "progressive"},
		map[string]any{"url": "https://media.example.test/a.mp4", "format": "progressive"},
	}}
	got, err := directStreamWithLookup(context.Background(), raw, []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP("1.1.1.1")}}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if got["url"] != "https://media.example.test/a.mp4" {
		t.Fatalf("selected URL = %#v", got["url"])
	}
}

func TestDirectStreamRejectsUnsafeCandidates(t *testing.T) {
	unsafe := []map[string]any{
		{"url": "http://media.example.test/a.m3u8", "format": "hls"},
		{"url": "https://media.example.test:8443/a.m3u8", "format": "hls"},
		{"url": "https://user:pass@media.example.test/a.m3u8", "format": "hls"},
		{"url": "https://media.example.test.evil.test/a.m3u8", "format": "hls"},
		{"url": "https://media.example.test/a.m3u8#fragment", "format": "hls"},
		{"url": "https://media.example.test/a.m3u8", "format": "hls", "transforms": []any{}},
		{"url": "https://media.example.test/a.m3u8", "format": "dash"},
	}
	for i, stream := range unsafe {
		t.Run(string(rune('a'+i)), func(t *testing.T) {
			calls := 0
			_, err := directStreamWithLookup(context.Background(), map[string]any{"streams": []any{stream}}, []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
				calls++
				return []net.IPAddr{{IP: net.ParseIP("8.8.4.4")}}, nil
			})
			if err == nil {
				t.Fatal("unsafe stream accepted")
			}
			if calls != 0 {
				t.Fatalf("DNS called for structurally unsafe URL %d times", calls)
			}
		})
	}
}

func TestDirectStreamRequiresEveryDNSAnswerPublic(t *testing.T) {
	for _, ips := range [][]net.IPAddr{
		{{IP: net.ParseIP("8.8.8.8")}, {IP: net.ParseIP("192.168.1.5")}},
		{{IP: net.ParseIP("127.0.0.1")}},
		{{IP: net.ParseIP("2001:db8::1")}},
		{},
	} {
		_, err := directStreamWithLookup(context.Background(), map[string]any{"streams": []any{
			map[string]any{"url": "https://media.example.test/a.m3u8", "format": "hls"},
		}}, []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) { return ips, nil })
		if err == nil {
			t.Fatalf("accepted DNS answers %#v", ips)
		}
	}
}

func TestDirectStreamContextAndMalformedResponse(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	lookupCalled := false
	lookup := func(context.Context, string) ([]net.IPAddr, error) {
		lookupCalled = true
		return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
	}
	_, err := directStreamWithLookup(ctx, map[string]any{"streams": []any{}}, []string{"media.example.test"}, lookup)
	if err == nil || lookupCalled {
		t.Fatal("cancelled context should fail before DNS lookup")
	}
	_, err = directStreamWithLookup(context.Background(), map[string]any{"streams": "not-an-array"}, []string{"media.example.test"}, lookup)
	if err == nil || lookupCalled {
		t.Fatal("malformed response should fail before DNS lookup")
	}
}

func TestIsPublicMediaIP(t *testing.T) {
	for _, tc := range []struct {
		ip   string
		want bool
	}{
		{"8.8.8.8", true}, {"2606:4700:4700::1111", true},
		{"10.1.2.3", false}, {"100.64.0.1", false}, {"192.0.2.1", false},
		{"::1", false}, {"fc00::1", false}, {"fe80::1", false}, {"2001:db8::1", false},
	} {
		if got := isPublicMediaIP(net.ParseIP(tc.ip)); got != tc.want {
			t.Errorf("isPublicMediaIP(%s) = %v, want %v", tc.ip, got, tc.want)
		}
	}
}
