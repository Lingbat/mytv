package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func savedLibraryTestService(t *testing.T, root string, private bool) (*service, Provider) {
	t.Helper()
	id := "ordinary.source"
	if private {
		id = "private.source"
	}
	stableID := id
	if !private {
		stableID = "stable.ordinary.source"
	}
	p := Provider{ID: id, SourceID: stableID, Name: "Fixture", Version: "1.0.0", Revision: "revision-1", Private: private}
	s := newService("fixture-host", testToken, map[string]Provider{id: p})
	s.manager = &pluginManager{root: root}
	s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, args map[string]any) (map[string]any, error) {
		if method != "media.getDetail" || args["id"] != "native-item-1" {
			return nil, context.Canceled
		}
		return obj{"title": "服务端片名", "playlists": []any{
			obj{"id": "line-1-season-1", "label": "线路一 第 1 季", "episodes": []any{
				obj{"id": "episode-1", "label": "第 1 集"}, obj{"id": "episode-2", "label": "第 2 集"},
			}},
			obj{"id": "line-1-season-2", "label": "线路一 第 2 季", "episodes": []any{
				obj{"id": "episode-3", "label": "第 1 集"}, obj{"id": "episode-4", "label": "第 2 集"},
			}},
			obj{"id": "line-2-season-1", "label": "线路二 第 1 季", "episodes": []any{
				obj{"id": "episode-1", "label": "第 1 集"}, obj{"id": "episode-2", "label": "第 2 集"},
			}},
		}}, nil
	}
	return s, p
}

func savedLibraryTestRequest(s *service, user, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/v1/library", strings.NewReader(body))
	r.Header.Set("X-MyTV-User", user)
	w := httptest.NewRecorder()
	s.libraryHTTP(w, r, func(status int, code string) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(obj{"error": obj{"code": code}})
	})
	return w
}

func savedLibraryTestDetail(s *service, user string, p Provider) (string, obj) {
	boundUser := savedHandleUser(user, p)
	mediaID := s.put(boundUser, p.ID, "media", "native-item-1", "")
	detail := s.normalizeProvider(boundUser, p, "detail", map[string]string{"id": mediaID}, obj{
		"title": "服务端片名",
		"playlists": []any{
			obj{"id": "line-1-season-1", "label": "线路一 第 1 季", "episodes": []any{
				obj{"id": "episode-1", "label": "第 1 集"}, obj{"id": "episode-2", "label": "第 2 集"},
			}},
			obj{"id": "line-1-season-2", "label": "线路一 第 2 季", "episodes": []any{
				obj{"id": "episode-3", "label": "第 1 集"}, obj{"id": "episode-4", "label": "第 2 集"},
			}},
			obj{"id": "line-2-season-1", "label": "线路二 第 1 季", "episodes": []any{
				obj{"id": "episode-1", "label": "第 1 集"}, obj{"id": "episode-2", "label": "第 2 集"},
			}},
		},
	})
	s.rememberDetail(user, p, mediaID, "native-item-1", detail)
	return mediaID, detail
}

func decodeSavedLibraryItems(t *testing.T, w *httptest.ResponseRecorder) []any {
	t.Helper()
	var response struct {
		Items []any `json:"items"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode saved library: %v; body=%s", err, w.Body.String())
	}
	return response.Items
}

func TestSavedLibrarySaveListTrackRemoveAndReopen(t *testing.T) {
	root := t.TempDir()
	s, p := savedLibraryTestService(t, root, false)
	oldID, _ := savedLibraryTestDetail(s, "alice", p)
	if _, err := os.Stat(filepath.Join(root, savedLibraryDirectory)); !os.IsNotExist(err) {
		t.Fatalf("uncollected detail created persistent storage: err=%v", err)
	}
	listBeforeSave := savedLibraryTestRequest(s, "alice", `{"action":"list"}`)
	if listBeforeSave.Code != http.StatusOK || len(decodeSavedLibraryItems(t, listBeforeSave)) != 0 {
		t.Fatalf("empty list status=%d body=%s", listBeforeSave.Code, listBeforeSave.Body.String())
	}
	if _, err := os.Stat(filepath.Join(root, savedLibraryDirectory)); !os.IsNotExist(err) {
		t.Fatalf("listing created persistent storage: err=%v", err)
	}
	save := savedLibraryTestRequest(s, "alice", `{"action":"save","provider":"ordinary.source","id":"`+oldID+`","tracking":true}`)
	if save.Code != http.StatusOK {
		t.Fatalf("save status=%d body=%s", save.Code, save.Body.String())
	}
	items := decodeSavedLibraryItems(t, save)
	if len(items) != 1 {
		t.Fatalf("items=%v", items)
	}
	item := as(items[0])
	key := str(item["key"])
	if !savedLibraryKeyPattern.MatchString(key) || item["provider"] != p.ID || item["title"] != "服务端片名" || item["tracking"] != true || item["available"] != true || item["episodeCount"] != float64(4) || item["updatedAt"].(float64) <= 0 {
		t.Fatalf("saved row=%v", item)
	}
	if _, ok := item["nativeId"]; ok {
		t.Fatal("native identifier leaked into API response")
	}
	if _, ok := item["url"]; ok {
		t.Fatal("URL leaked into API response")
	}
	bobList := savedLibraryTestRequest(s, "bob", `{"action":"list"}`)
	if bobList.Code != http.StatusOK || len(decodeSavedLibraryItems(t, bobList)) != 0 {
		t.Fatalf("other account saw saved item: status=%d body=%s", bobList.Code, bobList.Body.String())
	}

	track := savedLibraryTestRequest(s, "alice", `{"action":"track","key":"`+key+`","tracking":false}`)
	if track.Code != http.StatusOK || as(decodeSavedLibraryItems(t, track)[0])["tracking"] != false {
		t.Fatalf("track status=%d body=%s", track.Code, track.Body.String())
	}

	reopenRequest := httptest.NewRequest(http.MethodPost, "/v1/reopen", strings.NewReader(`{"key":"`+key+`"}`))
	reopenRequest.Header.Set("X-MyTV-User", "alice")
	reopened := httptest.NewRecorder()
	s.reopenHTTP(reopened, reopenRequest, func(status int, code string) {
		reopened.WriteHeader(status)
		_ = json.NewEncoder(reopened).Encode(obj{"error": obj{"code": code}})
	})
	if reopened.Code != http.StatusOK {
		t.Fatalf("reopen status=%d body=%s", reopened.Code, reopened.Body.String())
	}
	var detail obj
	if err := json.Unmarshal(reopened.Body.Bytes(), &detail); err != nil {
		t.Fatal(err)
	}
	newID := str(detail["id"])
	if newID == "" || newID == oldID || detail["provider"] != p.ID || detail["libraryKey"] != key || s.get(newID, savedHandleUser("alice", p), p.ID, "media", "") != "native-item-1" {
		t.Fatalf("reopened detail=%v oldID=%q", detail, oldID)
	}

	restarted, _ := savedLibraryTestService(t, root, false)
	list := savedLibraryTestRequest(restarted, "alice", `{"action":"list"}`)
	if list.Code != http.StatusOK || len(decodeSavedLibraryItems(t, list)) != 1 || str(as(decodeSavedLibraryItems(t, list)[0])["key"]) != key {
		t.Fatalf("restart list status=%d body=%s", list.Code, list.Body.String())
	}
	staleSave := savedLibraryTestRequest(restarted, "alice", `{"action":"save","provider":"ordinary.source","id":"`+oldID+`","tracking":true}`)
	if staleSave.Code != http.StatusBadRequest {
		t.Fatalf("pre-restart handle remained authorized: status=%d body=%s", staleSave.Code, staleSave.Body.String())
	}
	restartedReopenRequest := httptest.NewRequest(http.MethodPost, "/v1/reopen", strings.NewReader(`{"key":"`+key+`"}`))
	restartedReopenRequest.Header.Set("X-MyTV-User", "alice")
	restartedReopen := httptest.NewRecorder()
	restarted.reopenHTTP(restartedReopen, restartedReopenRequest, func(status int, code string) {
		restartedReopen.WriteHeader(status)
		_ = json.NewEncoder(restartedReopen).Encode(obj{"error": obj{"code": code}})
	})
	if restartedReopen.Code != http.StatusOK {
		t.Fatalf("restart reopen status=%d body=%s", restartedReopen.Code, restartedReopen.Body.String())
	}
	var restartedDetail obj
	if err := json.Unmarshal(restartedReopen.Body.Bytes(), &restartedDetail); err != nil {
		t.Fatal(err)
	}
	if str(restartedDetail["id"]) == "" || restartedDetail["id"] == oldID || restartedDetail["provider"] != p.ID {
		t.Fatalf("restart reopened detail=%v", restartedDetail)
	}

	remove := savedLibraryTestRequest(restarted, "alice", `{"action":"remove","key":"`+key+`"}`)
	if remove.Code != http.StatusOK || len(decodeSavedLibraryItems(t, remove)) != 0 {
		t.Fatalf("remove status=%d body=%s", remove.Code, remove.Body.String())
	}
}

func TestSavedLibraryRejectsHandleFromOldProviderRevision(t *testing.T) {
	root := t.TempDir()
	s, p := savedLibraryTestService(t, root, false)
	id, _ := savedLibraryTestDetail(s, "alice", p)
	updated := p
	updated.Revision = "revision-2"
	s.providers[p.ID] = updated
	response := savedLibraryTestRequest(s, "alice", `{"action":"save","provider":"`+p.ID+`","id":"`+id+`","tracking":false}`)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("old revision handle status=%d body=%s", response.Code, response.Body.String())
	}
	if _, err := os.Stat(filepath.Join(root, savedLibraryDirectory)); !os.IsNotExist(err) {
		t.Fatalf("rejected old handle created persistent storage: err=%v", err)
	}
}

func TestSavedLibraryRejectsForeignHandlesPrivateSourcesAndClientMetadata(t *testing.T) {
	root := t.TempDir()
	s, p := savedLibraryTestService(t, root, false)
	id, _ := savedLibraryTestDetail(s, "alice", p)
	foreign := savedLibraryTestRequest(s, "bob", `{"action":"save","provider":"ordinary.source","id":"`+id+`","tracking":false}`)
	if foreign.Code != http.StatusBadRequest {
		t.Fatalf("foreign handle status=%d body=%s", foreign.Code, foreign.Body.String())
	}
	for _, body := range []string{
		`{"action":"save","provider":"ordinary.source","id":"` + id + `","tracking":false,"title":"client title"}`,
		`{"action":"save","provider":"ordinary.source","id":"` + id + `","tracking":false,"url":"https://example.invalid"}`,
		`{"action":"list","space":"private"}`,
		`{"action":"remove","key":"` + strings.Repeat("A", 64) + `"}`,
	} {
		response := savedLibraryTestRequest(s, "alice", body)
		if response.Code != http.StatusBadRequest {
			t.Fatalf("body=%s status=%d response=%s", body, response.Code, response.Body.String())
		}
	}

	privateService, privateProvider := savedLibraryTestService(t, t.TempDir(), true)
	privateID, detail := savedLibraryTestDetail(privateService, "alice", privateProvider)
	if _, ok := detail["id"]; !ok {
		t.Fatal("test detail setup failed")
	}
	privateSave := savedLibraryTestRequest(privateService, "alice", `{"action":"save","provider":"private.source","id":"`+privateID+`","tracking":false}`)
	if privateSave.Code != http.StatusNotFound && privateSave.Code != http.StatusBadRequest {
		t.Fatalf("private save status=%d body=%s", privateSave.Code, privateSave.Body.String())
	}
}

func TestSavedLibraryKeyIsStableAndAccountScoped(t *testing.T) {
	_, p := savedLibraryTestService(t, t.TempDir(), false)
	first, restarted := newService("", testToken, nil), newService("", "rotated-test-token-with-more-than-thirty-two-characters", nil)
	key := first.libraryKey("alice", p, "native-item-1")
	if key == "" || restarted.libraryKey("alice", p, "native-item-1") != key {
		t.Fatal("key changed across service secret rotation")
	}
	if restarted.libraryKey("bob", p, "native-item-1") == key || restarted.libraryKey("alice", p, "another-item") == key {
		t.Fatal("library key crossed account or item boundary")
	}
	renamedProvider := p
	renamedProvider.ID = "renamed.instance"
	if restarted.libraryKey("alice", renamedProvider, "native-item-1") != key {
		t.Fatal("library key changed with an internal provider instance id")
	}
}
