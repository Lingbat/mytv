package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// Redacted provider-shaped fixtures retain the native field structure while
// replacing source-specific identifiers, prose, and media locations.
func TestCacheMetadataCopiesRedactedCatalogFixtures(t *testing.T) {
	fixtures := []struct {
		method string
		raw    obj
		check  func(t *testing.T, got obj)
	}{
		{
			method: "home.getSections",
			raw: obj{
				"sections": []any{obj{
					"id": "section-redacted", "title": "精选内容", "more": true,
					"items": []any{obj{
						"id": "media-redacted", "title": "示例影片", "titleEn": "Sample Feature",
						"year": 2025, "type": "movie", "status": "finished",
						"cover": "https://images.example.org/poster.jpg",
						"tags":  []any{"剧情", "示例"},
					}},
				}},
				"next": nil, "total": 1, "pluginPrivateNote": "redacted",
			},
			check: func(t *testing.T, got obj) {
				sections := got["sections"].([]obj)
				if len(sections) != 1 || sections[0]["id"] != "section-redacted" {
					t.Fatalf("sections=%#v", got["sections"])
				}
				items := sections[0]["items"].([]obj)
				if len(items) != 1 || items[0]["id"] != "media-redacted" || items[0]["cover"] != "https://images.example.org/poster.jpg" {
					t.Fatalf("section media=%#v", sections[0]["items"])
				}
				if _, leaked := got["pluginPrivateNote"]; leaked {
					t.Fatal("non-whitelisted scalar was copied")
				}
			},
		},
		{
			method: "home.listSection",
			raw: obj{"id": "section-redacted", "title": "继续浏览", "items": []any{
				obj{"id": "media-two", "title": "第二部", "subtitle": "2025"},
			}, "next": nil},
			check: func(t *testing.T, got obj) {
				if got["id"] != "section-redacted" || len(got["items"].([]obj)) != 1 {
					t.Fatalf("section page=%#v", got)
				}
			},
		},
		{
			method: "search.search",
			raw: obj{"items": []any{
				obj{
					"id": "search-media", "title": "搜索结果", "summary": "脱敏简介",
					"type": "short", "year": 2025, "durationSec": 634,
					"status": "finished", "episodeCount": 1, "totalEpisodes": 1,
					"entryEpisodeId": "episode-redacted",
					"cover":          "https://images.example.org/poster.jpg",
					"tags":           []any{"动画", "示例"},
					"author":         obj{"id": "creator-redacted", "name": "作者", "description": "脱敏署名"},
				},
			}, "next": nil, "total": 1},
			check: func(t *testing.T, got obj) {
				item := got["items"].([]obj)[0]
				if item["id"] != "search-media" || item["summary"] != "脱敏简介" || item["entryEpisodeId"] != "episode-redacted" || item["totalEpisodes"] != 1 {
					t.Fatalf("search item=%#v", item)
				}
			},
		},
		{
			method: "catalog.getCategories",
			raw: obj{"items": []any{
				obj{"id": "category-parent", "name": "电影", "children": []any{
					obj{"id": "category-child", "label": "动画"},
				}},
			}, "next": nil},
			check: func(t *testing.T, got obj) {
				children := got["items"].([]obj)[0]["children"].([]obj)
				if got["items"].([]obj)[0]["id"] != "category-parent" || children[0]["id"] != "category-child" {
					t.Fatalf("categories=%#v", got)
				}
			},
		},
		{
			method: "catalog.list",
			raw: obj{"items": []any{
				obj{"id": "listed-media", "title": "分类影片", "author": obj{"id": "creator-redacted", "name": "创作者"}},
			}, "next": nil},
			check: func(t *testing.T, got obj) {
				item := got["items"].([]obj)[0]
				if item["id"] != "listed-media" || as(item["author"])["id"] != "creator-redacted" {
					t.Fatalf("listed item=%#v", item)
				}
			},
		},
		{
			method: "media.getDetail",
			raw: obj{
				"id": "detail-media", "title": "详情标题", "description": "已脱敏简介",
				"year": 2025, "status": "completed",
				"cover": "https://images.example.org/poster.jpg",
				"playlists": []any{obj{
					"id": "playlist-redacted", "label": "主线路", "kind": "main",
					"episodes": []any{obj{
						"id": "episode-redacted", "index": 1, "episodeNumber": 1,
						"title": "第一集", "label": "正片", "durationSec": 634,
						"thumbnail": "https://images.example.org/episode.jpg",
					}},
				}},
			},
			check: func(t *testing.T, got obj) {
				playlists := got["playlists"].([]obj)
				episodes := playlists[0]["episodes"].([]obj)
				if got["id"] != "detail-media" || playlists[0]["id"] != "playlist-redacted" || episodes[0]["id"] != "episode-redacted" || episodes[0]["index"] != 1 || episodes[0]["thumbnail"] != "https://images.example.org/episode.jpg" {
					t.Fatalf("detail selection=%#v", got)
				}
			},
		},
	}

	for _, fixture := range fixtures {
		t.Run(fixture.method, func(t *testing.T) {
			got, ok := cacheMetadata(fixture.method, fixture.raw)
			if !ok {
				t.Fatal("redacted provider fixture was not cacheable")
			}
			fixture.check(t, got)
		})
	}
}

func TestCacheMetadataRejectsSensitiveAndUnknownStructures(t *testing.T) {
	fixtures := []struct {
		name   string
		method string
		raw    obj
	}{
		{name: "playback url", method: "search.search", raw: obj{"items": []any{obj{"id": "m1", "title": "片名", "playbackUrl": "redacted"}}}},
		{name: "cookie", method: "media.getDetail", raw: obj{"id": "m1", "title": "片名", "cookie": "redacted"}},
		{name: "signature", method: "catalog.list", raw: obj{"items": []any{obj{"id": "m1", "title": "片名", "sign": "redacted"}}}},
		{name: "unknown nested shape", method: "search.search", raw: obj{"items": []any{obj{"id": "m1", "title": "片名", "providerState": obj{"private": true}}}}},
		{name: "typed unknown nested shape", method: "catalog.list", raw: obj{"items": []any{obj{"id": "m1", "title": "片名", "providerState": map[string]string{"private": "redacted"}}}}},
		{name: "unsafe cover query", method: "search.search", raw: obj{"items": []any{obj{"id": "m1", "title": "片名", "cover": "https://images.example.org/poster.jpg?token=redacted"}}}},
		{name: "credential in text", method: "search.search", raw: obj{"items": []any{obj{"id": "m1", "title": "片名", "description": "session=redacted"}}}},
		{name: "opaque cursor", method: "search.search", raw: obj{"items": []any{}, "next": "opaque-redacted-cursor"}},
		{name: "unapproved method", method: "media.resolvePlayback", raw: obj{"streams": []any{}}},
		{name: "missing result shape", method: "search.search", raw: obj{"total": 0}},
	}
	for _, fixture := range fixtures {
		t.Run(fixture.name, func(t *testing.T) {
			if got, ok := cacheMetadata(fixture.method, fixture.raw); ok || got != nil {
				t.Fatalf("unsafe metadata accepted: %#v", got)
			}
		})
	}
}

func TestCacheMetadataAcceptsSafeCoverResource(t *testing.T) {
	got, ok := cacheMetadata("search.search", obj{"items": []any{obj{
		"id": "media-redacted", "title": "封面资源样例",
		"coverUrl": obj{"url": "https://images.example.org/poster.jpg", "alt": "海报", "width": 640},
	}}, "next": nil})
	if !ok {
		t.Fatal("safe cover resource was rejected")
	}
	cover := as(got["items"].([]obj)[0]["coverUrl"])
	if cover["alt"] != "海报" || cover["width"] != 640 || cover["url"] != "https://images.example.org/poster.jpg" {
		t.Fatalf("cover resource=%#v", cover)
	}
}

func TestCacheMetadataReturnsDetachedCopyAndRedactsProseURLs(t *testing.T) {
	raw := obj{"items": []any{obj{
		"id": "media-redacted", "title": "片名", "description": "前文 https://private.example.org/path 后文",
		"unknownScalar": "not copied",
	}}, "next": nil}
	got, ok := cacheMetadata("search.search", raw)
	if !ok {
		t.Fatal("safe metadata was rejected")
	}
	item := got["items"].([]obj)[0]
	if item["description"] != "前文 后文" {
		t.Fatalf("description=%q", item["description"])
	}
	if _, exists := item["unknownScalar"]; exists {
		t.Fatal("unknown scalar was copied")
	}
	item["title"] = "mutated"
	if rawItem := as(arr(raw["items"])[0]); rawItem["title"] != "片名" {
		t.Fatal("copy aliases plugin result")
	}
	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"private.example.org", "https://", "unknownScalar"} {
		if strings.Contains(string(encoded), forbidden) {
			t.Fatalf("cached metadata contains %q", forbidden)
		}
	}
}

func TestCacheLifetimeByMethodAndDetailState(t *testing.T) {
	tests := []struct {
		method string
		raw    obj
		want   time.Duration
	}{
		{"catalog.getCategories", nil, 24 * time.Hour},
		{"home.getSections", nil, 3 * time.Hour},
		{"home.listSection", nil, 3 * time.Hour},
		{"search.search", nil, 6 * time.Hour},
		{"media.getDetail", obj{"status": "完结"}, 72 * time.Hour},
		{"media.getDetail", obj{"completed": true}, 72 * time.Hour},
		{"media.getDetail", obj{"status": "连载中"}, 30 * time.Minute},
		{"media.getDetail", obj{"title": "未知状态"}, 30 * time.Minute},
		{"unknown.method", nil, 30 * time.Minute},
	}
	for _, test := range tests {
		if got := cacheLifetime(test.method, test.raw); got != test.want {
			t.Errorf("cacheLifetime(%q)=%s, want %s", test.method, got, test.want)
		}
	}
}
