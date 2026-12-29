package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

const testToken = "test-token-with-more-than-thirty-two-characters"

func testProviders() map[string]Provider {
	return map[string]Provider{
		"source-a": {ID: "source-a", Name: "A", Version: "1.0.0", Code: []byte("a"), MediaHosts: []string{"media.example.com"}},
		"source-b": {ID: "source-b", Name: "B", Version: "1.0.0", Code: []byte("b"), MediaHosts: []string{"media.example.com"}},
	}
}

func requestService(s *service, method, path, user, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+testToken)
	r.Header.Set("X-MyTV-User", user)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func decodeResponse(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var v map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
		t.Fatalf("decode response: %v; body=%s", err, w.Body.String())
	}
	return v
}

func TestServiceAuthenticationAndMethodRejection(t *testing.T) {
	s := newService("", testToken, testProviders())
	for _, tc := range []struct {
		name, method, path, user, token string
		want                            int
	}{
		{name: "missing auth", method: "POST", path: "/v1/health", user: "alice", want: http.StatusUnauthorized},
		{name: "bad user", method: "POST", path: "/v1/health", user: "alice/other", token: testToken, want: http.StatusUnauthorized},
		{name: "short server token", method: "POST", path: "/v1/health", user: "alice", token: "short", want: http.StatusUnauthorized},
		{name: "get rejected", method: "GET", path: "/v1/health", user: "alice", token: testToken, want: http.StatusNotFound},
		{name: "put rejected", method: "PUT", path: "/v1/providers", user: "alice", token: testToken, want: http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(`{}`))
			r.Header.Set("Authorization", "Bearer "+tc.token)
			r.Header.Set("X-MyTV-User", tc.user)
			w := httptest.NewRecorder()
			s.ServeHTTP(w, r)
			if w.Code != tc.want {
				t.Fatalf("status=%d want=%d body=%s", w.Code, tc.want, w.Body.String())
			}
		})
	}
}

func TestServiceBindsReferencesToUserProviderAndPlaylist(t *testing.T) {
	s := newService("", testToken, testProviders())
	s.run = func(_ context.Context, _ string, _ []byte, _ string, method string, _ map[string]any) (map[string]any, error) {
		switch method {
		case "home.getSections":
			return obj{"items": []any{obj{"items": []any{obj{"id": "media-real-id-001", "title": "Title"}}}}}, nil
		case "media.getDetail":
			return obj{"title": "Title", "playlists": []any{
				obj{"id": "playlist-real-id-001", "label": "One", "episodes": []any{obj{"id": "episode-one-real-001", "label": "1"}}},
				obj{"id": "playlist-real-id-002", "label": "Two", "episodes": []any{obj{"id": "episode-two-real-002", "label": "2"}}},
			}}, nil
		default:
			return obj{}, nil
		}
	}
	if w := requestService(s, "POST", "/v1/home", "alice", `{"provider":"source-a"}`); w.Code != http.StatusOK {
		t.Fatalf("home status=%d", w.Code)
	}
	home := requestService(s, "POST", "/v1/home", "alice", `{"provider":"source-a"}`)
	homeItem := arr(decodeResponse(t, home)["items"])[0]
	media := str(as(homeItem)["id"])
	detail := requestService(s, "POST", "/v1/detail", "alice", `{"provider":"source-a","id":"`+media+`"}`)
	if detail.Code != http.StatusOK {
		t.Fatalf("detail status=%d body=%s", detail.Code, detail.Body.String())
	}
	playlists := arr(decodeResponse(t, detail)["playlists"])
	pl1, pl2 := as(playlists[0]), as(playlists[1])
	ep1 := as(arr(pl1["episodes"])[0])
	ep2 := as(arr(pl2["episodes"])[0])

	cases := []struct{ name, user, provider, playlist, episode string }{
		{name: "other user", user: "bob", provider: "source-a", playlist: str(pl1["id"]), episode: str(ep1["id"])},
		{name: "other provider", user: "alice", provider: "source-b", playlist: str(pl1["id"]), episode: str(ep1["id"])},
		{name: "cross playlist episode", user: "alice", provider: "source-a", playlist: str(pl1["id"]), episode: str(ep2["id"])},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body := `{"provider":"` + tc.provider + `","mediaId":"` + media + `","playlistId":"` + tc.playlist + `","episodeId":"` + tc.episode + `"}`
			w := requestService(s, "POST", "/v1/resolve", tc.user, body)
			if w.Code != http.StatusBadRequest {
				t.Fatalf("status=%d want=400 body=%s", w.Code, w.Body.String())
			}
		})
	}
}

func TestServiceRejectsExpiredHandle(t *testing.T) {
	s := newService("", testToken, testProviders())
	key := s.put("alice", "source-a", "media", "opaque-media-real-id", "")
	s.mu.Lock()
	h := s.handles[key]
	h.until = time.Now().Add(-time.Second)
	s.handles[key] = h
	s.mu.Unlock()
	w := requestService(s, "POST", "/v1/detail", "alice", `{"provider":"source-a","id":"`+key+`"}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d want=400 body=%s", w.Code, w.Body.String())
	}
}

func TestServiceHomeDetailResolveAndSensitiveFieldRemoval(t *testing.T) {
	oldResolver := net.DefaultResolver
	net.DefaultResolver = &net.Resolver{PreferGo: true, StrictErrors: true, Dial: fakeDNSDial}
	t.Cleanup(func() { net.DefaultResolver = oldResolver })

	s := newService("fake-host", testToken, testProviders())
	var mu sync.Mutex
	var calls []struct {
		id, method string
		args       map[string]any
	}
	s.run = func(_ context.Context, binary string, code []byte, id, method string, args map[string]any) (map[string]any, error) {
		if binary != "fake-host" || len(code) == 0 {
			t.Errorf("runner context binary=%q code=%q", binary, code)
		}
		mu.Lock()
		calls = append(calls, struct {
			id, method string
			args       map[string]any
		}{id, method, args})
		mu.Unlock()
		switch method {
		case "home.getSections":
			return obj{"items": []any{obj{"items": []any{obj{
				"id": "upstream-media-id-001", "title": "Visible title", "subtitle": "Episode",
				"url": "https://secret.example/video", "image": "https://secret.example/poster", "cookie": "secret-cookie", "headers": obj{"Authorization": "secret"}, "plugin": obj{"private": true},
			}}}}}, nil
		case "media.getDetail":
			if args["id"] != "upstream-media-id-001" {
				t.Errorf("detail id=%v", args["id"])
			}
			return obj{"title": "Detail title", "description": "Short synopsis", "url": "https://secret.example/video", "headers": obj{"X-Secret": "value"}, "playlists": []any{
				obj{"id": "upstream-playlist-id-01", "label": "Season", "cookie": "secret-cookie", "episodes": []any{obj{"id": "upstream-episode-id-001", "label": "Episode 1", "url": "https://secret.example/ep"}}},
			}}, nil
		case "media.resolvePlayback":
			if args["mediaId"] != "upstream-media-id-001" || args["playlistId"] != "upstream-playlist-id-01" || args["episodeId"] != "upstream-episode-id-001" || args["reason"] != "play" {
				t.Errorf("resolve args=%v", args)
			}
			return obj{"streams": []any{obj{"format": "hls", "url": "https://media.example.com/master.m3u8?token=short-lived"}}}, nil
		default:
			t.Errorf("unexpected runner method %q", method)
			return nil, nil
		}
	}

	home := requestService(s, "POST", "/v1/home", "alice", `{"provider":"source-a"}`)
	if home.Code != http.StatusOK {
		t.Fatalf("home status=%d body=%s", home.Code, home.Body.String())
	}
	homeBody := home.Body.String()
	for _, secret := range []string{"secret.example", "secret-cookie", "Authorization", "private"} {
		if strings.Contains(homeBody, secret) {
			t.Errorf("home leaked %q: %s", secret, homeBody)
		}
	}
	items := arr(decodeResponse(t, home)["items"])
	if len(items) != 1 {
		t.Fatalf("home items=%d", len(items))
	}
	mediaKey := str(as(items[0])["id"])

	detail := requestService(s, "POST", "/v1/detail", "alice", `{"provider":"source-a","id":"`+mediaKey+`"}`)
	if detail.Code != http.StatusOK {
		t.Fatalf("detail status=%d body=%s", detail.Code, detail.Body.String())
	}
	detailBody := detail.Body.String()
	for _, secret := range []string{"secret.example", "secret-cookie", "X-Secret"} {
		if strings.Contains(detailBody, secret) {
			t.Errorf("detail leaked %q: %s", secret, detailBody)
		}
	}
	playlist := as(arr(decodeResponse(t, detail)["playlists"])[0])
	episode := as(arr(playlist["episodes"])[0])

	resolve := requestService(s, "POST", "/v1/resolve", "alice", `{"provider":"source-a","mediaId":"`+mediaKey+`","playlistId":"`+str(playlist["id"])+`","episodeId":"`+str(episode["id"])+`"}`)
	if resolve.Code != http.StatusOK {
		t.Fatalf("resolve status=%d body=%s", resolve.Code, resolve.Body.String())
	}
	resolved := decodeResponse(t, resolve)
	if resolved["mode"] != "direct" || resolved["format"] != "hls" || resolved["url"] != "https://media.example.com/master.m3u8?token=short-lived" {
		t.Fatalf("resolve response=%v", resolved)
	}
	if _, leaked := resolved["headers"]; leaked {
		t.Fatalf("resolve includes headers: %v", resolved)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 3 {
		t.Fatalf("runner calls=%d want=3", len(calls))
	}
}

func TestServiceEnforcesConcurrentRunnerLimit(t *testing.T) {
	s := newService("", testToken, testProviders())
	entered := make(chan struct{}, 2)
	release := make(chan struct{})
	s.run = func(context.Context, string, []byte, string, string, map[string]any) (map[string]any, error) {
		entered <- struct{}{}
		<-release
		return obj{"items": []any{}}, nil
	}
	var wg sync.WaitGroup
	responses := make(chan *httptest.ResponseRecorder, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			responses <- requestService(s, "POST", "/v1/home", "alice", `{"provider":"source-a"}`)
		}()
	}
	for i := 0; i < 2; i++ {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			close(release)
			wg.Wait()
			t.Fatal("two requests did not enter runner")
		}
	}
	busy := requestService(s, "POST", "/v1/home", "alice", `{"provider":"source-a"}`)
	if busy.Code != http.StatusTooManyRequests {
		t.Errorf("third request status=%d want=429", busy.Code)
	}
	close(release)
	wg.Wait()
	close(responses)
	for w := range responses {
		if w.Code != http.StatusOK {
			t.Errorf("accepted request status=%d body=%s", w.Code, w.Body.String())
		}
	}
}

func fakeDNSDial(ctx context.Context, network, address string) (net.Conn, error) {
	_ = network
	_ = address
	client, server := net.Pipe()
	go func() {
		defer server.Close()
		for {
			header := make([]byte, 2)
			if _, err := io.ReadFull(server, header); err != nil {
				return
			}
			query := make([]byte, binary.BigEndian.Uint16(header))
			if _, err := io.ReadFull(server, query); err != nil {
				return
			}
			response := dnsResponse(query)
			if len(response) == 0 {
				return
			}
			frame := make([]byte, len(response)+2)
			binary.BigEndian.PutUint16(frame[:2], uint16(len(response)))
			copy(frame[2:], response)
			_, err := server.Write(frame)
			if err != nil {
				return
			}
		}
	}()
	return client, nil
}

func dnsResponse(query []byte) []byte {
	if len(query) < 17 {
		return nil
	}
	start := 12
	for start < len(query) && query[start] != 0 {
		labelLen := int(query[start])
		if labelLen > 63 || start+1+labelLen > len(query) {
			return nil
		}
		start += labelLen + 1
	}
	if start+5 > len(query) {
		return nil
	}
	questionEnd := start + 5
	qtype := binary.BigEndian.Uint16(query[start+1 : start+3])
	answerCount := uint16(0)
	if qtype == 1 {
		answerCount = 1
	}
	out := make([]byte, 12, questionEnd+16)
	copy(out[:2], query[:2])
	binary.BigEndian.PutUint16(out[2:4], 0x8180)
	binary.BigEndian.PutUint16(out[4:6], 1)
	binary.BigEndian.PutUint16(out[6:8], answerCount)
	out = append(out, query[12:questionEnd]...)
	if answerCount == 1 {
		out = append(out, 0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3c, 0x00, 0x04, 8, 8, 8, 8)
	}
	return out
}
