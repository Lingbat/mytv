package main

import "testing"

func TestNormalizePiankuPlaylistCapabilities(t *testing.T) {
	labels := []struct {
		label, capability string
	}{
		{label: "腾讯", capability: "external"},
		{label: "腾讯视频", capability: "external"},
		{label: "奇异", capability: "external"},
		{label: "爱奇艺", capability: "external"},
		{label: "优酷", capability: "external"},
		{label: "B站", capability: "external"},
		{label: "哔哩哔哩", capability: "external"},
		{label: "芒果TV", capability: "external"},
		{label: "自营", capability: "direct"},
		{label: "备用线路", capability: "direct"},
		{label: "未知线路", capability: ""},
	}

	playlists := make([]any, 0, len(labels))
	for i, tc := range labels {
		playlists = append(playlists, obj{
			"id":       "playlist-" + string(rune('a'+i)),
			"label":    tc.label,
			"episodes": []any{obj{"id": "episode-" + string(rune('a'+i)), "label": "1"}},
		})
	}

	s := newService("", testToken, nil)
	result := s.normalize("alice", "pianku.source", "detail", map[string]string{"id": "media-1"}, obj{
		"title":     "片库测试",
		"playlists": playlists,
	})
	got, ok := result["playlists"].([]obj)
	if !ok {
		t.Fatalf("playlists type=%T", result["playlists"])
	}
	if len(got) != len(labels) {
		t.Fatalf("playlists=%d want=%d", len(got), len(labels))
	}
	for i, tc := range labels {
		playlist := as(got[i])
		if capability := str(playlist["capability"]); capability != tc.capability {
			t.Fatalf("label %q capability=%q want=%q", tc.label, capability, tc.capability)
		}
		if tc.capability == "" {
			if _, ok := playlist["capability"]; ok {
				t.Fatalf("label %q unexpectedly includes capability", tc.label)
			}
		}
	}

	other := s.normalize("alice", "source-a", "detail", map[string]string{"id": "media-1"}, obj{
		"title":     "其他来源",
		"playlists": []any{obj{"id": "playlist-other", "label": "腾讯", "episodes": []any{obj{"id": "episode-other", "label": "1"}}}},
	})
	otherPlaylists, ok := other["playlists"].([]obj)
	if !ok || len(otherPlaylists) != 1 {
		t.Fatalf("other playlists=%#v", other["playlists"])
	}
	if playlist := otherPlaylists[0]; playlist["capability"] != nil {
		t.Fatalf("non-pianku playlist capability=%v", playlist["capability"])
	}
}
