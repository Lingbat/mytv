package main

import (
	"context"
	"errors"
	"net"
	"testing"
)

func TestMediaFailureUnknownSafeHostDoesNotResolveDNS(t *testing.T) {
	calls := 0
	raw := map[string]any{"streams": []any{map[string]any{
		"kind": "media", "format": "hls", "url": "https://v99.media.example.com/master.m3u8",
		"headers": map[string]any{"Referer": "https://player.example.com/"},
	}}}
	_, err := directStreamWithLookup(context.Background(), raw, []string{"v15.media.example.com"},
		func(context.Context, string) ([]net.IPAddr, error) {
			calls++
			return nil, errors.New("lookup must not run")
		})
	if !errors.Is(err, errNoSafeDirectStream) {
		t.Fatalf("error %v is not compatible with errNoSafeDirectStream", err)
	}
	code, host := mediaFailure(err)
	if code != "host_not_allowed" || host != "v99.media.example.com" {
		t.Fatalf("mediaFailure = (%q, %q), want (host_not_allowed, v99.media.example.com)", code, host)
	}
	if calls != 0 {
		t.Fatalf("unknown host triggered DNS lookup %d times", calls)
	}
}

func TestMediaFailureDoesNotExposeHostForOtherRejections(t *testing.T) {
	unsafe := []map[string]any{
		{"kind": "external", "format": "hls", "url": "https://v99.media.example.com/a.m3u8"},
		{"kind": "page", "format": "hls", "url": "https://v99.media.example.com/a.m3u8"},
		{"kind": "media", "format": "hls", "url": "https://v99.media.example.com/a.m3u8", "transforms": []any{}},
		{"kind": "media", "format": "dash", "url": "https://v99.media.example.com/a.m3u8"},
		{"kind": "media", "format": "hls", "url": "https://user:secret@v99.media.example.com/a.m3u8"},
		{"kind": "media", "format": "hls", "url": "http://v99.media.example.com/a.m3u8"},
		{"kind": "media", "format": "hls", "url": "https://video.internal/a.m3u8"},
		{"kind": "media", "format": "hls", "url": "https://v99.media.example.com/a.m3u8", "headers": map[string]any{"Authorization": "secret"}},
	}
	for i, stream := range unsafe {
		t.Run(string(rune('a'+i)), func(t *testing.T) {
			calls := 0
			_, err := directStreamWithLookup(context.Background(), map[string]any{"streams": []any{stream}},
				[]string{"v15.media.example.com"}, func(context.Context, string) ([]net.IPAddr, error) {
					calls++
					return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
				})
			if !errors.Is(err, errNoSafeDirectStream) {
				t.Fatalf("error %v is not compatible with errNoSafeDirectStream", err)
			}
			code, host := mediaFailure(err)
			if code != "unsupported" || host != "" {
				t.Fatalf("mediaFailure = (%q, %q), want (unsupported, empty)", code, host)
			}
			if calls != 0 {
				t.Fatalf("unsafe candidate triggered DNS lookup %d times", calls)
			}
		})
	}
}

func TestMediaFailureDNSAndUnsafeAddress(t *testing.T) {
	stream := map[string]any{"kind": "media", "format": "progressive", "url": "https://v15.media.example.com/video.mp4"}
	makeRaw := func() map[string]any { return map[string]any{"streams": []any{stream}} }

	_, err := directStreamWithLookup(context.Background(), makeRaw(), []string{"v15.media.example.com"},
		func(context.Context, string) ([]net.IPAddr, error) { return nil, errors.New("dns unavailable") })
	if !errors.Is(err, errNoSafeDirectStream) {
		t.Fatalf("DNS error %v is not compatible with errNoSafeDirectStream", err)
	}
	if code, host := mediaFailure(err); code != "dns_failed" || host != "" {
		t.Fatalf("DNS failure = (%q, %q), want (dns_failed, empty)", code, host)
	}

	_, err = directStreamWithLookup(context.Background(), makeRaw(), []string{"v15.media.example.com"},
		func(context.Context, string) ([]net.IPAddr, error) {
			return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}, {IP: net.ParseIP("10.0.0.7")}}, nil
		})
	if !errors.Is(err, errNoSafeDirectStream) {
		t.Fatalf("unsafe address error %v is not compatible with errNoSafeDirectStream", err)
	}
	if code, host := mediaFailure(err); code != "unsafe_address" || host != "" {
		t.Fatalf("unsafe address = (%q, %q), want (unsafe_address, empty)", code, host)
	}
}

func TestMediaFailurePreservesContextCause(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := directStreamWithLookup(ctx, map[string]any{"streams": []any{}}, nil,
		func(context.Context, string) ([]net.IPAddr, error) { t.Fatal("lookup called"); return nil, nil })
	if !errors.Is(err, errNoSafeDirectStream) || !errors.Is(err, context.Canceled) {
		t.Fatalf("context error does not preserve sentinels: %v", err)
	}
	if code, host := mediaFailure(err); code != "dns_failed" || host != "" {
		t.Fatalf("context failure = (%q, %q), want (dns_failed, empty)", code, host)
	}
}

func TestMediaFailureDoesNotBlockLaterAllowedCandidate(t *testing.T) {
	lookups := []string{}
	raw := map[string]any{"streams": []any{
		map[string]any{"kind": "media", "format": "hls", "url": "https://v99.media.example.com/master.m3u8"},
		map[string]any{"kind": "media", "format": "hls", "url": "https://v15.media.example.com/master.m3u8"},
	}}
	got, err := directStreamWithLookup(context.Background(), raw, []string{"v15.media.example.com"},
		func(_ context.Context, host string) ([]net.IPAddr, error) {
			lookups = append(lookups, host)
			return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
		})
	if err != nil {
		t.Fatal(err)
	}
	if got["url"] != "https://v15.media.example.com/master.m3u8" {
		t.Fatalf("allowed candidate was not selected: %#v", got)
	}
	if len(lookups) != 1 || lookups[0] != "v15.media.example.com" {
		t.Fatalf("DNS lookups = %#v, want only the registered host", lookups)
	}
}

func TestMediaFailureUnknownDomainMustBeSyntacticallyPublic(t *testing.T) {
	for _, host := range []string{"localhost", "video.internal", "video.example.test", "singlelabel"} {
		raw := map[string]any{"streams": []any{map[string]any{
			"kind": "media", "format": "hls", "url": "https://" + host + "/master.m3u8",
		}}}
		_, err := directStreamWithLookup(context.Background(), raw, nil,
			func(context.Context, string) ([]net.IPAddr, error) { t.Fatal("lookup called"); return nil, nil })
		if code, gotHost := mediaFailure(err); code != "unsupported" || gotHost != "" {
			t.Errorf("host %q classified as (%q, %q), want (unsupported, empty)", host, code, gotHost)
		}
	}
}
