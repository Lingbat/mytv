package main

import (
	"strings"
	"testing"
)

func TestMetadataTextRemovesLinksAndPreservesProse(t *testing.T) {
	got := metadataDescription(obj{
		"description": "前文 https://example.org/a 后文 www.example.org/b 结尾",
	})
	if got != "前文 后文 结尾" {
		t.Fatalf("description=%q", got)
	}
	if got := metadataDescription(obj{"description": "https://example.org/only", "summary": "摘要"}); got != "摘要" {
		t.Fatalf("fallback description=%q", got)
	}
	if got := metadataDescription(obj{"description": "https://example.org/only"}); got != "" {
		t.Fatalf("link-only description=%q", got)
	}
}

func TestMetadataCoverURLRejectsUnsafeAndCredentialedURLs(t *testing.T) {
	valid := "https://cdn.example.org/posters/title.jpg"
	if got := metadataCoverURL(valid); got != valid {
		t.Fatalf("valid cover=%q", got)
	}
	for _, raw := range []string{
		"http://cdn.example.org/title.jpg",
		"https://user:pass@cdn.example.org/title.jpg",
		"https://cdn.example.org/title.jpg?token=secret",
		"https://cdn.example.org/token/title.jpg",
		"https://127.0.0.1/title.jpg",
		"https://cdn.example.internal/title.jpg",
	} {
		if got := metadataCoverURL(raw); got != "" {
			t.Errorf("unsafe cover %q accepted as %q", raw, got)
		}
	}
}

func TestNormalizeCatalogCarriesSafeMetadataAndOpaqueCoverTicket(t *testing.T) {
	s := newService("", testToken, nil)
	p := catalogProvider(false)
	got := s.normalizeCatalog("alice", p, "search", map[string]string{"query": "q"}, obj{
		"items": []any{obj{
			"id":          "media-1",
			"title":       "标题",
			"summary":     strings.Repeat("摘要", 100),
			"description": "短描述",
			"year":        2024,
			"image":       "https://cdn.example.org/title.jpg",
		}},
	})
	items, ok := got["items"].([]obj)
	if !ok || len(items) != 1 {
		t.Fatalf("items=%T %#v", got["items"], got["items"])
	}
	item := items[0]
	if len([]rune(str(item["summary"]))) > 120 || str(item["summary"]) == "" {
		t.Fatalf("summary=%q", item["summary"])
	}
	if item["year"] != 2024 {
		t.Fatalf("year=%v", item["year"])
	}
	if str(item["coverTicket"]) == "" || strings.Contains(str(item["coverTicket"]), "://") {
		t.Fatal("expected opaque list cover ticket")
	}
}

func TestNormalizeDetailAddsMetadataWithoutLeakingCoverURL(t *testing.T) {
	s := newService("", testToken, nil)
	p := catalogProvider(false)
	result := s.normalizeProvider("alice\x00revision-1", p, "detail", map[string]string{"id": "media-1"}, obj{
		"title":        "详情",
		"overview":     "综述 https://example.org/read 后续",
		"year":         "2024",
		"poster":       "https://cdn.example.org/poster.jpg",
		"playlists":    []any{},
		"privateField": "secret",
	})
	if result["description"] != "综述 后续" {
		t.Fatalf("description=%v", result["description"])
	}
	if result["year"] != "2024" {
		t.Fatalf("year=%v", result["year"])
	}
	ticket := str(result["coverTicket"])
	if ticket == "" || ticket == "https://cdn.example.org/poster.jpg" || strings.Contains(ticket, "cdn.example") {
		t.Fatalf("coverTicket=%q", ticket)
	}
	if s.get(ticket, "alice\x00revision-1", p.ID, "cover", "") != "https://cdn.example.org/poster.jpg" {
		t.Fatal("cover ticket was not bound to user, provider, or cover kind")
	}
	if s.get(ticket, "bob\x00revision-1", p.ID, "cover", "") != "" {
		t.Fatal("cover ticket crossed user boundary")
	}
}

func TestLegacyNormalizeListDoesNotGainV2Metadata(t *testing.T) {
	s := newService("", testToken, nil)
	p := catalogProvider(false)
	got := s.normalizeProvider("alice", p, "search", nil, obj{"items": []any{obj{
		"id": "media-1", "title": "标题", "summary": "摘要", "year": 2024,
	}}})
	items, ok := got["items"].([]obj)
	if !ok || len(items) != 1 {
		t.Fatalf("items=%T %#v", got["items"], got["items"])
	}
	item := items[0]
	if _, ok := item["summary"]; ok {
		t.Fatal("legacy list exposed summary")
	}
	if _, ok := item["year"]; ok {
		t.Fatal("legacy list exposed year")
	}
}

func TestResourceObjectCover(t *testing.T) {
	s := newService("", testToken, nil)
	p := catalogProvider(false)
	if metadataCoverTicket(s, "test", p, obj{"cover": obj{"url": "https://img.example.org/a.jpg"}}) == "" {
		t.Fatal("native image object ignored")
	}
	if metadataCoverTicket(s, "test", p, obj{"cover": obj{"url": "https://img.example.org/a.jpg", "transform": "special"}}) != "" {
		t.Fatal("transform requirement ignored")
	}
}
