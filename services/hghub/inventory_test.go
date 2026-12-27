package main

import (
	"strings"
	"testing"
)

func TestInventorySortsProvidersAndDeduplicatesHosts(t *testing.T) {
	ps := map[string]Provider{
		"zeta":  {ID: "zeta", Version: "2.1.0", Code: []byte("SECRET SOURCE CODE"), MediaHosts: []string{"z.media.example", "shared.media.example"}},
		"alpha": {ID: "alpha", Version: "1.4.2", Code: []byte("OTHER SECRET SOURCE CODE"), MediaHosts: []string{"shared.media.example", "a.media.example"}},
	}
	got, err := inventory(ps)
	if err != nil {
		t.Fatal(err)
	}
	want := "enabled providers:\n" +
		"alpha\t1.4.2\n" +
		"zeta\t2.1.0\n" +
		"HGHUB_MEDIA_HOSTS=a.media.example,shared.media.example,z.media.example\n"
	if got != want {
		t.Fatalf("inventory output:\n%s\nwant:\n%s", got, want)
	}
	for _, secret := range []string{"SECRET SOURCE CODE", "https://", "token", "cookie", "sha256"} {
		if strings.Contains(strings.ToLower(got), strings.ToLower(secret)) {
			t.Errorf("inventory output contains forbidden content %q", secret)
		}
	}
}

func TestInventoryRejectsInvalidProviderOrHost(t *testing.T) {
	for _, tc := range []struct {
		name string
		ps   map[string]Provider
	}{
		{name: "key and provider ID disagree", ps: map[string]Provider{"alpha": {ID: "beta", Version: "1.0.0"}}},
		{name: "invalid version", ps: map[string]Provider{"alpha": {ID: "alpha", Version: "latest"}}},
		{name: "non-concrete host", ps: map[string]Provider{"alpha": {ID: "alpha", Version: "1.0.0", MediaHosts: []string{"*.example.com"}}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, err := inventory(tc.ps); err == nil || got != "" {
				t.Fatalf("inventory() = (%q, %v), want empty output and error", got, err)
			}
		})
	}
}

func TestInventoryEmptyRegistry(t *testing.T) {
	got, err := inventory(map[string]Provider{})
	if err != nil {
		t.Fatal(err)
	}
	want := "enabled providers:\nHGHUB_MEDIA_HOSTS=\n"
	if got != want {
		t.Fatalf("inventory output = %q, want %q", got, want)
	}
}
