package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func diagnoseRequest(s *service, body string, headers map[string]string) (int, obj, string) {
	r := httptest.NewRequest(http.MethodPost, "/v1/diagnose", strings.NewReader(body))
	r.Header.Set("X-MyTV-User", "admin")
	for key, value := range headers {
		r.Header.Set(key, value)
	}
	w := httptest.NewRecorder()
	var failed obj
	s.diagnoseHTTP(w, r, func(status int, code string) {
		w.WriteHeader(status)
		failed = obj{"error": obj{"code": code}}
	})
	if failed != nil {
		data, _ := json.Marshal(failed)
		return w.Code, failed, string(data)
	}
	var response obj
	_ = json.Unmarshal(w.Body.Bytes(), &response)
	return w.Code, response, w.Body.String()
}

func TestDiagnoseHTTPReadyUsesPrivateChecksAndDirectValidation(t *testing.T) {
	oldResolver := net.DefaultResolver
	net.DefaultResolver = &net.Resolver{PreferGo: true, StrictErrors: true, Dial: fakeDNSDial}
	t.Cleanup(func() { net.DefaultResolver = oldResolver })

	p := Provider{ID: "diagnose.source", Revision: "rev-1", Managed: true, MediaHosts: []string{"media.example.com"}}
	s := newService("fake-host", testToken, map[string]Provider{p.ID: p})
	calls := []string{}
	s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, args obj) (obj, error) {
		calls = append(calls, method)
		switch method {
		case "home.getSections":
			return obj{"items": []any{
				obj{"id": "section-1", "title": "section", "items": []any{
					obj{"id": "locked-media", "title": "locked", "locked": true},
					obj{"id": "mature-media", "title": "mature", "mature": true},
					obj{"id": "media-1", "title": "private title"},
					obj{"id": "media-2", "title": "second"},
				}},
			}}, nil
		case "media.getDetail":
			return obj{"playlists": []any{obj{"id": "playlist-1", "episodes": []any{obj{"id": "episode-1"}}}}}, nil
		case "media.resolvePlayback":
			if args["reason"] != "play" {
				t.Fatalf("resolve reason=%v", args["reason"])
			}
			return obj{"streams": []any{obj{"kind": "media", "format": "hls", "url": "https://media.example.com/master.m3u8"}}}, nil
		default:
			return nil, errors.New("unexpected method")
		}
	}

	status, response, body := diagnoseRequest(s, `{"id":"diagnose.source","revision":"rev-1"}`, map[string]string{"X-MyTV-Admin": "1", "X-MyTV-Catalog": "2"})
	if status != http.StatusOK || response["stage"] != "ready" || response["code"] != "ok" {
		t.Fatalf("status=%d response=%v body=%s", status, response, body)
	}
	if response["items"] != float64(2) || response["playlists"] != float64(1) {
		t.Fatalf("counts=%v", response)
	}
	if strings.Contains(body, "media.example.com") || strings.Contains(body, "private title") || strings.Contains(body, "https://") {
		t.Fatalf("diagnostic leaked sensitive detail: %s", body)
	}
	if len(calls) != 3 || calls[0] != "home.getSections" || calls[1] != "media.getDetail" || calls[2] != "media.resolvePlayback" {
		t.Fatalf("calls=%v", calls)
	}
}

func TestDiagnoseHTTPFallsBackToCategoriesAndList(t *testing.T) {
	p := Provider{ID: "fallback.source", Revision: "rev-2"}
	s := newService("fake-host", testToken, map[string]Provider{p.ID: p})
	s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, _ obj) (obj, error) {
		switch method {
		case "home.getSections":
			return obj{"items": []any{}}, nil
		case "catalog.getCategories":
			return obj{"items": []any{obj{"id": "category-1", "title": "category"}}}, nil
		case "catalog.list":
			return obj{"items": []any{obj{"id": "media-2"}}}, nil
		case "media.getDetail":
			return obj{"playlists": []any{obj{"id": "playlist-2", "episodes": []any{obj{"id": "episode-2"}}}}}, nil
		case "media.resolvePlayback":
			return obj{"streams": []any{}}, nil
		default:
			return nil, errors.New("unexpected method")
		}
	}
	status, response, _ := diagnoseRequest(s, `{"id":"fallback.source","revision":"rev-2"}`, map[string]string{"X-MyTV-Admin": "1"})
	if status != http.StatusOK || response["stage"] != "resolve" || response["code"] != "unsupported" {
		t.Fatalf("status=%d response=%v", status, response)
	}
}

func TestDiagnoseHTTPMethodsSkipHomeAndPureSearchDoesNotCall(t *testing.T) {
	t.Run("categories without home", func(t *testing.T) {
		p := Provider{ID: "category-only.source", Revision: "rev-5", Methods: []string{"catalog.getCategories", "catalog.list", "media.getDetail", "media.resolvePlayback"}}
		s := newService("fake-host", testToken, map[string]Provider{p.ID: p})
		calls := []string{}
		s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, _ obj) (obj, error) {
			calls = append(calls, method)
			switch method {
			case "catalog.getCategories":
				return obj{"items": []any{obj{"id": "cat-5"}}}, nil
			case "catalog.list":
				return obj{"items": []any{obj{"id": "media-5"}, obj{"id": "media-6"}}}, nil
			case "media.getDetail":
				return obj{"playlists": []any{obj{"id": "pl-5", "episodes": []any{obj{"id": "ep-5"}}}}}, nil
			case "media.resolvePlayback":
				return obj{"streams": []any{}}, nil
			default:
				return nil, errors.New("unexpected method")
			}
		}
		status, response, _ := diagnoseRequest(s, `{"id":"category-only.source","revision":"rev-5"}`, map[string]string{"X-MyTV-Admin": "1"})
		if status != http.StatusOK || response["stage"] != "resolve" || response["items"] != float64(2) || len(calls) != 4 || calls[0] == "home.getSections" {
			t.Fatalf("status=%d response=%v calls=%v", status, response, calls)
		}
	})

	t.Run("pure search", func(t *testing.T) {
		p := Provider{ID: "search-only.source", Revision: "rev-6", Methods: []string{"search.search"}}
		s := newService("fake-host", testToken, map[string]Provider{p.ID: p})
		called := false
		s.run = func(context.Context, string, []byte, string, string, obj) (obj, error) {
			called = true
			return nil, errors.New("must not call")
		}
		status, response, _ := diagnoseRequest(s, `{"id":"search-only.source","revision":"rev-6"}`, map[string]string{"X-MyTV-Admin": "1"})
		if status != http.StatusOK || response["code"] != "no_home" || called || len(response["steps"].([]any)) != 0 {
			t.Fatalf("status=%d response=%v called=%t", status, response, called)
		}
	})
}

func TestDiagnoseHTTPHomeFailureFallsBackUnlessTimeout(t *testing.T) {
	p := Provider{ID: "home-failure.source", Revision: "rev-7", Methods: []string{"home.getSections", "catalog.getCategories", "catalog.list", "media.getDetail", "media.resolvePlayback"}}
	s := newService("fake-host", testToken, map[string]Provider{p.ID: p})
	s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, _ obj) (obj, error) {
		switch method {
		case "home.getSections":
			return nil, errors.New("HGhub source failed")
		case "catalog.getCategories":
			return obj{"items": []any{obj{"id": "cat-7"}}}, nil
		case "catalog.list":
			return obj{"items": []any{obj{"id": "media-7"}}}, nil
		case "media.getDetail":
			return obj{"playlists": []any{obj{"id": "pl-7", "episodes": []any{obj{"id": "ep-7"}}}}}, nil
		case "media.resolvePlayback":
			return obj{"streams": []any{}}, nil
		default:
			return nil, errors.New("unexpected method")
		}
	}
	status, response, _ := diagnoseRequest(s, `{"id":"home-failure.source","revision":"rev-7"}`, map[string]string{"X-MyTV-Admin": "1"})
	if status != http.StatusOK || response["stage"] != "resolve" || response["code"] != "unsupported" {
		t.Fatalf("status=%d response=%v", status, response)
	}
}

func TestDiagnoseFiltersLockedAndMatureDetailAndStreams(t *testing.T) {
	p := Provider{ID: "filter.source", Revision: "rev-8", MediaHosts: []string{"media.example.com"}}
	s := newService("fake-host", testToken, map[string]Provider{p.ID: p})
	oldResolver := net.DefaultResolver
	net.DefaultResolver = &net.Resolver{PreferGo: true, StrictErrors: true, Dial: fakeDNSDial}
	t.Cleanup(func() { net.DefaultResolver = oldResolver })
	s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, _ obj) (obj, error) {
		switch method {
		case "home.getSections":
			return obj{"items": []any{obj{"id": "media-8"}}}, nil
		case "media.getDetail":
			return obj{"playlists": []any{
				obj{"id": "locked-pl", "locked": true, "episodes": []any{obj{"id": "locked-ep"}}},
				obj{"id": "mature-pl", "mature": true, "episodes": []any{obj{"id": "mature-ep"}}},
				obj{"id": "pl-8", "episodes": []any{
					obj{"id": "locked-ep-2", "locked": true},
					obj{"id": "mature-ep-2", "mature": true},
					obj{"id": "ep-8"},
				}},
			}}, nil
		case "media.resolvePlayback":
			return obj{"streams": []any{
				obj{"url": "https://blocked.example/locked.m3u8", "format": "hls", "locked": true},
				obj{"url": "https://blocked.example/mature.m3u8", "format": "hls", "mature": true},
				obj{"url": "https://media.example.com/ok.m3u8", "format": "hls"},
			}}, nil
		default:
			return nil, errors.New("unexpected method")
		}
	}
	status, response, _ := diagnoseRequest(s, `{"id":"filter.source","revision":"rev-8"}`, map[string]string{"X-MyTV-Admin": "1"})
	if status != http.StatusOK || response["stage"] != "ready" || response["code"] != "ok" || response["playlists"] != float64(1) {
		t.Fatalf("status=%d response=%v", status, response)
	}
}

func TestDiagnoseHTTPRejectsScopeAndStaleRevision(t *testing.T) {
	p := Provider{ID: "private.source", Revision: "rev-3", Private: true}
	s := newService("fake-host", testToken, map[string]Provider{p.ID: p})
	status, _, _ := diagnoseRequest(s, `{"id":"private.source","revision":"rev-3","space":"private"}`, map[string]string{"X-MyTV-Admin": "1"})
	if status != http.StatusForbidden {
		t.Fatalf("missing binding status=%d", status)
	}
	status, response, _ := diagnoseRequest(s, `{"id":"private.source","revision":"old","space":"private"}`, map[string]string{"X-MyTV-Admin": "1", "X-MyTV-Private-Binding": strings.Repeat("a", 43)})
	if status != http.StatusOK || response["code"] != "stale" || len(response["steps"].([]any)) != 0 {
		t.Fatalf("stale status=%d response=%v", status, response)
	}
	status, _, _ = diagnoseRequest(s, `{"id":"private.source","revision":"rev-3"}`, map[string]string{"X-MyTV-Admin": "1"})
	if status != http.StatusNotFound {
		t.Fatalf("scope mismatch status=%d", status)
	}
}

func TestDiagnoseHTTPBusyHasEmptySteps(t *testing.T) {
	p := Provider{ID: "busy.source", Revision: "rev-busy"}
	s := newService("fake-host", testToken, map[string]Provider{p.ID: p})
	diagnoseSlot <- struct{}{}
	t.Cleanup(func() { <-diagnoseSlot })
	status, response, _ := diagnoseRequest(s, `{"id":"busy.source","revision":"rev-busy"}`, map[string]string{"X-MyTV-Admin": "1"})
	if status != http.StatusOK || response["code"] != "busy" || len(response["steps"].([]any)) != 0 {
		t.Fatalf("status=%d response=%v", status, response)
	}
}

func TestDiagnoseHTTPRecordsOnlyExactCandidates(t *testing.T) {
	p := Provider{ID: "candidate.source", Revision: "rev-4", Managed: true, MediaHosts: []string{"media.example.com"}}
	s := newService("fake-host", testToken, map[string]Provider{p.ID: p})
	s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, _ obj) (obj, error) {
		switch method {
		case "home.getSections":
			return obj{"items": []any{obj{"id": "media-3"}}}, nil
		case "media.getDetail":
			return obj{"playlists": []any{obj{"id": "playlist-3", "episodes": []any{obj{"id": "episode-3"}}}}}, nil
		case "media.resolvePlayback":
			return obj{"streams": []any{obj{"kind": "media", "format": "hls", "url": "https://new.example.com/master.m3u8"}}}, nil
		default:
			return nil, errors.New("unexpected method")
		}
	}
	status, response, body := diagnoseRequest(s, `{"id":"candidate.source","revision":"rev-4"}`, map[string]string{"X-MyTV-Admin": "1", "X-MyTV-Catalog": "2"})
	if status != http.StatusOK || response["code"] != "host_not_allowed" || response["stage"] != "resolve" {
		t.Fatalf("status=%d response=%v", status, response)
	}
	candidates := response["candidates"].([]any)
	if len(candidates) != 1 || candidates[0] != "new.example.com" || strings.Contains(body, "://") {
		t.Fatalf("candidate leakage: %s", body)
	}
}
