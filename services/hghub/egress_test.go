package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

const testEgressWindow = "w-0123456789ab"

func captureEgressLines(t *testing.T, fn func()) []string {
	t.Helper()
	file, err := os.CreateTemp(t.TempDir(), "egress-*.log")
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stderr
	os.Stderr = file
	restored := false
	restore := func() {
		if !restored {
			os.Stderr = old
			restored = true
		}
	}
	defer restore()
	fn()
	restore()
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(file.Name())
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) == 0 {
		return nil
	}
	text := string(raw)
	if !strings.HasSuffix(text, "\n") {
		t.Fatalf("egress output is not newline terminated: %q", text)
	}
	return strings.Split(strings.TrimSuffix(text, "\n"), "\n")
}

func assertEgressLine(t *testing.T, line, window, kind string, wantBytes *int64) {
	t.Helper()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(line), &fields); err != nil {
		t.Fatalf("invalid egress JSON %q: %v", line, err)
	}
	keys := make([]string, 0, len(fields))
	for key := range fields {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	wantKeys := []string{"blocked", "bytes", "kind", "layer", "requests", "schema", "window"}
	if strings.Join(keys, ",") != strings.Join(wantKeys, ",") {
		t.Fatalf("egress keys=%v want=%v line=%q", keys, wantKeys, line)
	}
	wantStrings := map[string]string{
		"schema": egressSchema,
		"window": window,
		"layer":  egressLayerHGHub,
		"kind":   kind,
	}
	for key, want := range wantStrings {
		var got string
		if err := json.Unmarshal(fields[key], &got); err != nil || got != want {
			t.Fatalf("egress %s=%s err=%v want=%q", key, fields[key], err, want)
		}
	}
	var requests, blocked int64
	if err := json.Unmarshal(fields["requests"], &requests); err != nil || requests != 1 {
		t.Fatalf("egress requests=%s err=%v want=1", fields["requests"], err)
	}
	if err := json.Unmarshal(fields["blocked"], &blocked); err != nil || blocked != 0 {
		t.Fatalf("egress blocked=%s err=%v want=0", fields["blocked"], err)
	}
	if wantBytes == nil {
		if string(fields["bytes"]) != "null" {
			t.Fatalf("egress bytes=%s want null", fields["bytes"])
		}
	} else {
		var got int64
		if err := json.Unmarshal(fields["bytes"], &got); err != nil || got != *wantBytes {
			t.Fatalf("egress bytes=%s err=%v want=%d", fields["bytes"], err, *wantBytes)
		}
	}
	for _, forbidden := range []string{"http://", "https://", ".example.test", "secret-token"} {
		if strings.Contains(line, forbidden) {
			t.Fatalf("egress line leaked %q: %q", forbidden, line)
		}
	}
}

func assertUnknownEgressLine(t *testing.T, line, window string) {
	t.Helper()
	assertEgressLine(t, line, window, egressKindUnknown, nil)
}

func assertControlEgressLine(t *testing.T, line, window string, bytes int64) {
	t.Helper()
	assertEgressLine(t, line, window, egressKindControl, &bytes)
}

func egressStreamFixture() map[string]any {
	return map[string]any{"streams": []any{map[string]any{
		"kind": "media", "format": "hls",
		"url": "https://media.example.test/secret-token.m3u8",
	}}}
}

func TestEgressWindowValidationAndDefaultSilence(t *testing.T) {
	invalid := []string{
		"", "w-", "w-0123456789a", "w-0123456789abc", "w-0123456789aB",
		"W-0123456789ab", "x-0123456789ab", "w-0123456789ag", " w-0123456789ab",
		"w-0123456789ab ", "w-0123456789ab\n", "w-0123456789ab-extra",
	}
	for i, window := range invalid {
		t.Run("invalid_"+string(rune('a'+i)), func(t *testing.T) {
			t.Setenv("MYTV_EGRESS_WINDOW", window)
			lookups := 0
			lines := captureEgressLines(t, func() {
				if _, err := directStreamWithLookup(context.Background(), egressStreamFixture(), []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
					lookups++
					return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
				}); err != nil {
					t.Fatal(err)
				}
			})
			if lookups != 1 || len(lines) != 0 {
				t.Fatalf("invalid window emitted lines=%d lookups=%d", len(lines), lookups)
			}
		})
	}

	t.Run("unset", func(t *testing.T) {
		old, existed := os.LookupEnv("MYTV_EGRESS_WINDOW")
		if err := os.Unsetenv("MYTV_EGRESS_WINDOW"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if existed {
				_ = os.Setenv("MYTV_EGRESS_WINDOW", old)
			} else {
				_ = os.Unsetenv("MYTV_EGRESS_WINDOW")
			}
		})
		lines := captureEgressLines(t, func() {
			if _, err := directStreamWithLookup(context.Background(), egressStreamFixture(), []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
				return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
			}); err != nil {
				t.Fatal(err)
			}
		})
		if len(lines) != 0 {
			t.Fatalf("unset window emitted %d lines", len(lines))
		}
	})

	t.Run("valid", func(t *testing.T) {
		t.Setenv("MYTV_EGRESS_WINDOW", testEgressWindow)
		lines := captureEgressLines(t, func() {
			if _, err := directStreamWithLookup(context.Background(), egressStreamFixture(), []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
				return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
			}); err != nil {
				t.Fatal(err)
			}
		})
		if len(lines) != 1 {
			t.Fatalf("valid window emitted %d lines, want 1", len(lines))
		}
		assertUnknownEgressLine(t, lines[0], testEgressWindow)
	})
}

func TestEgressDNSAndTLSBoundariesAreUnknown(t *testing.T) {
	t.Setenv("MYTV_EGRESS_WINDOW", testEgressWindow)
	public := []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}, {IP: net.ParseIP("1.1.1.1")}}
	probes := 0
	lines := captureEgressLines(t, func() {
		err := verifyApprovalHostWithProbe(context.Background(), "stream.example.org",
			func(context.Context, string) ([]net.IPAddr, error) { return public, nil },
			func(context.Context, string, net.IP) error {
				probes++
				if probes == 1 {
					return errors.New("first TLS probe failed")
				}
				return nil
			})
		if err != nil {
			t.Fatal(err)
		}
	})
	if probes != 2 || len(lines) != 3 {
		t.Fatalf("probes=%d events=%d want 2 TLS probes plus one DNS event", probes, len(lines))
	}
	for _, line := range lines {
		assertUnknownEgressLine(t, line, testEgressWindow)
	}

	lines = captureEgressLines(t, func() {
		err := verifyApprovalHostWithProbe(context.Background(), "stream.example.org",
			func(context.Context, string) ([]net.IPAddr, error) { return nil, context.DeadlineExceeded },
			func(context.Context, string, net.IP) error {
				t.Fatal("TLS probe must not run after DNS failure")
				return nil
			})
		if err == nil {
			t.Fatal("DNS failure was accepted")
		}
	})
	if len(lines) != 1 {
		t.Fatalf("DNS error emitted %d events, want 1", len(lines))
	}
	assertUnknownEgressLine(t, lines[0], testEgressWindow)

	lines = captureEgressLines(t, func() {
		mixed := append(append([]net.IPAddr(nil), public...), net.IPAddr{IP: net.ParseIP("10.0.0.5")})
		err := verifyApprovalHostWithProbe(context.Background(), "stream.example.org",
			func(context.Context, string) ([]net.IPAddr, error) { return mixed, nil },
			func(context.Context, string, net.IP) error {
				t.Fatal("TLS probe must not run for private DNS answer")
				return nil
			})
		if err == nil {
			t.Fatal("mixed DNS answer was accepted")
		}
	})
	if len(lines) != 1 {
		t.Fatalf("mixed DNS answer emitted %d events, want DNS-only event", len(lines))
	}
	assertUnknownEgressLine(t, lines[0], testEgressWindow)
}

func TestEgressDirectStreamLookupErrorsAndPreflightRejects(t *testing.T) {
	t.Setenv("MYTV_EGRESS_WINDOW", testEgressWindow)
	lines := captureEgressLines(t, func() {
		_, err := directStreamWithLookup(context.Background(), egressStreamFixture(), []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
			return nil, context.DeadlineExceeded
		})
		if err == nil {
			t.Fatal("DNS timeout was accepted")
		}
	})
	if len(lines) != 1 {
		t.Fatalf("DNS timeout emitted %d events, want 1", len(lines))
	}
	assertUnknownEgressLine(t, lines[0], testEgressWindow)

	lookupCalled := false
	lines = captureEgressLines(t, func() {
		_, err := directStreamWithLookup(context.Background(), map[string]any{"streams": []any{map[string]any{
			"kind": "media", "format": "hls", "url": "http://media.example.test/secret-token.m3u8",
		}}}, []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
			lookupCalled = true
			return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
		})
		if err == nil {
			t.Fatal("unsafe scheme was accepted")
		}
	})
	if lookupCalled || len(lines) != 0 {
		t.Fatalf("preflight reject called lookup=%v emitted=%d", lookupCalled, len(lines))
	}
}

func TestEgressPluginHostBoundariesAreUnknown(t *testing.T) {
	t.Setenv("MYTV_EGRESS_WINDOW", testEgressWindow)
	binary := fakeHost(t, `{"id":2,"ok":true,"value":{"items":[]}}`)
	lines := captureEgressLines(t, func() {
		if _, err := callHost(context.Background(), binary, []byte("fixture"), "demo.source", "1.2.3", "search.search", map[string]any{"query": "x"}); err != nil {
			t.Fatal(err)
		}
	})
	if len(lines) != 1 {
		t.Fatalf("host call emitted %d events, want 1", len(lines))
	}
	assertUnknownEgressLine(t, lines[0], testEgressWindow)

	slow := filepath.Join(t.TempDir(), "slow-host.sh")
	script := "#!/bin/sh\nprintf '%s\\n' '{\"ready\":true}'\nIFS= read -r import_request || exit 1\nprintf '%s\\n' '{\"id\":1,\"ok\":true,\"value\":{\"status\":\"ready\",\"meta\":{\"id\":\"demo.source\",\"kind\":\"source\",\"version\":\"1.2.3\",\"mature\":false}}}'\nIFS= read -r call_request || exit 1\nsleep 5\n"
	if err := os.WriteFile(slow, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	lines = captureEgressLines(t, func() {
		if _, err := callHost(ctx, slow, []byte("fixture"), "demo.source", "1.2.3", "search.search", map[string]any{}); err == nil {
			t.Fatal("host timeout was accepted")
		}
	})
	if len(lines) != 1 {
		t.Fatalf("host timeout emitted %d events, want 1", len(lines))
	}
	assertUnknownEgressLine(t, lines[0], testEgressWindow)

	lines = captureEgressLines(t, func() {
		if _, err := callHost(context.Background(), "/does/not/exist", []byte("fixture"), "demo.source", "1.2.3", "proxy.test", nil); err == nil {
			t.Fatal("disallowed method was accepted")
		}
	})
	if len(lines) != 0 {
		t.Fatalf("preflight method reject emitted %d events", len(lines))
	}

	marker := filepath.Join(t.TempDir(), "runs.log")
	pool := newRuntimePool(runtimePoolScriptHost(t, marker, "fixture.egress", false), t.TempDir())
	provider := Provider{ID: "fixture.egress", Version: "1.0.0", Code: []byte("fixture")}
	lines = captureEgressLines(t, func() {
		for i := 0; i < 2; i++ {
			if _, err := pool.Call(context.Background(), "same-user", provider, "search.search", obj{"query": "x"}); err != nil {
				t.Fatal(err)
			}
		}
		pool.Close()
	})
	if len(lines) != 2 {
		t.Fatalf("two pooled host calls emitted %d events, want 2", len(lines))
	}
	for _, line := range lines {
		assertUnknownEgressLine(t, line, testEgressWindow)
	}

	verifyHost := filepath.Join(t.TempDir(), "verify-host.sh")
	verifyScript := "#!/bin/sh\nprintf '%s\\n' '{\"ready\":true}'\nIFS= read -r import_request || exit 1\nprintf '%s\\n' '{\"id\":1,\"ok\":false}'\n"
	if err := os.WriteFile(verifyHost, []byte(verifyScript), 0700); err != nil {
		t.Fatal(err)
	}
	manager := &pluginManager{binary: verifyHost, root: t.TempDir()}
	lines = captureEgressLines(t, func() {
		if _, err := manager.verify(context.Background(), []byte("fixture"), true, false); err == nil {
			t.Fatal("plugin import rejection was accepted")
		}
	})
	if len(lines) != 1 {
		t.Fatalf("verification host failed call emitted %d events, want 1", len(lines))
	}
	assertUnknownEgressLine(t, lines[0], testEgressWindow)
}

func TestEgressConcurrentEventsRemainSingleLine(t *testing.T) {
	t.Setenv("MYTV_EGRESS_WINDOW", testEgressWindow)
	const calls = 64
	var wait sync.WaitGroup
	failures := make(chan error, calls)
	lines := captureEgressLines(t, func() {
		for i := 0; i < calls; i++ {
			wait.Add(1)
			go func() {
				defer wait.Done()
				_, err := directStreamWithLookup(context.Background(), egressStreamFixture(), []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
					return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
				})
				if err != nil {
					failures <- err
				}
			}()
		}
		wait.Wait()
		close(failures)
	})
	for err := range failures {
		t.Fatal(err)
	}
	if len(lines) != calls {
		t.Fatalf("concurrent calls emitted %d events, want %d", len(lines), calls)
	}
	for _, line := range lines {
		assertUnknownEgressLine(t, line, testEgressWindow)
	}
}

func TestEgressWriteFailureDoesNotChangeBusinessResult(t *testing.T) {
	t.Setenv("MYTV_EGRESS_WINDOW", testEgressWindow)
	closed, err := os.CreateTemp(t.TempDir(), "closed-egress-*.log")
	if err != nil {
		t.Fatal(err)
	}
	if err := closed.Close(); err != nil {
		t.Fatal(err)
	}
	old := os.Stderr
	os.Stderr = closed
	defer func() { os.Stderr = old }()
	got, err := directStreamWithLookup(context.Background(), egressStreamFixture(), []string{"media.example.test"}, func(context.Context, string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP("8.8.8.8")}}, nil
	})
	if err != nil || got["mode"] != "direct" {
		t.Fatalf("write failure changed direct stream result: got=%v err=%v", got, err)
	}
}

type egressFailResponseWriter struct {
	header http.Header
	status int
	mode   string
}

func (w *egressFailResponseWriter) Header() http.Header { return w.header }
func (w *egressFailResponseWriter) WriteHeader(status int) {
	w.status = status
}
func (w *egressFailResponseWriter) Write(p []byte) (int, error) {
	switch w.mode {
	case "error":
		return 0, errors.New("write failed")
	case "partial_error":
		return len(p) - 1, errors.New("short write")
	case "full_error":
		return len(p), errors.New("flush failed")
	case "short_without_error":
		return len(p) - 1, nil
	default:
		return len(p), nil
	}
}

func newHealthRequest() *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/v1/health", strings.NewReader("{}"))
	r.Header.Set("Authorization", "Bearer "+testToken)
	r.Header.Set("X-MyTV-User", "alice")
	return r
}

func TestEgressHealthControlSelfCheckPreservesOriginalResponse(t *testing.T) {
	t.Setenv("MYTV_EGRESS_WINDOW", testEgressWindow)
	s := newService("", testToken, testProviders())
	var response *httptest.ResponseRecorder
	lines := captureEgressLines(t, func() {
		response = httptest.NewRecorder()
		s.ServeHTTP(response, newHealthRequest())
	})
	if response.Code != http.StatusOK {
		t.Fatalf("health status=%d want=200 body=%q", response.Code, response.Body.String())
	}
	if got := response.Header().Get("Content-Type"); got != "application/json" {
		t.Fatalf("Content-Type=%q want=application/json", got)
	}
	if got := response.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control=%q want=no-store", got)
	}
	const wantBody = "{\"ok\":true,\"version\":\"0.11.0\"}\n"
	if got := response.Body.String(); got != wantBody {
		t.Fatalf("health body=%q want=%q", got, wantBody)
	}
	if len(lines) != 1 {
		t.Fatalf("successful health emitted %d egress lines, want 1", len(lines))
	}
	assertControlEgressLine(t, lines[0], testEgressWindow, int64(response.Body.Len()))
}

func TestEgressHealthControlSelfCheckSkipsRejectedOrNonHealthResponses(t *testing.T) {
	t.Setenv("MYTV_EGRESS_WINDOW", testEgressWindow)
	s := newService("", testToken, testProviders())
	paddedBinding := strings.Repeat("a", 43)
	validToken := "Bearer " + testToken
	cases := []struct {
		name       string
		method     string
		path       string
		body       string
		auth       string
		user       string
		binding    string
		wantStatus int
	}{
		{name: "missing auth", method: http.MethodPost, path: "/v1/health", body: "{}", user: "alice", wantStatus: http.StatusUnauthorized},
		{name: "wrong token", method: http.MethodPost, path: "/v1/health", body: "{}", auth: "Bearer wrong-token-with-at-least-thirty-two-characters", user: "alice", wantStatus: http.StatusUnauthorized},
		{name: "invalid user", method: http.MethodPost, path: "/v1/health", body: "{}", auth: validToken, user: "alice/other", wantStatus: http.StatusUnauthorized},
		{name: "wrong method", method: http.MethodGet, path: "/v1/health", body: "{}", auth: validToken, user: "alice", wantStatus: http.StatusNotFound},
		{name: "query rejected", method: http.MethodPost, path: "/v1/health?x=1", body: "{}", auth: validToken, user: "alice", wantStatus: http.StatusNotFound},
		{name: "invalid json", method: http.MethodPost, path: "/v1/health", body: "{", auth: validToken, user: "alice", wantStatus: http.StatusBadRequest},
		{name: "nonempty object", method: http.MethodPost, path: "/v1/health", body: `{"x":1}`, auth: validToken, user: "alice", wantStatus: http.StatusBadRequest},
		{name: "private scope with binding", method: http.MethodPost, path: "/v1/health", body: `{"space":"private"}`, auth: validToken, user: "alice", binding: paddedBinding, wantStatus: http.StatusForbidden},
		{name: "private scope without binding", method: http.MethodPost, path: "/v1/health", body: `{"space":"private"}`, auth: validToken, user: "alice", wantStatus: http.StatusForbidden},
		{name: "unexpected binding header", method: http.MethodPost, path: "/v1/health", body: "{}", auth: validToken, user: "alice", binding: paddedBinding, wantStatus: http.StatusBadRequest},
		{name: "other successful op", method: http.MethodPost, path: "/v1/providers", body: "{}", auth: validToken, user: "alice", wantStatus: http.StatusOK},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var response *httptest.ResponseRecorder
			lines := captureEgressLines(t, func() {
				req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
				if tc.auth != "" {
					req.Header.Set("Authorization", tc.auth)
				}
				if tc.user != "" {
					req.Header.Set("X-MyTV-User", tc.user)
				}
				if tc.binding != "" {
					req.Header.Set("X-MyTV-Private-Binding", tc.binding)
				}
				response = httptest.NewRecorder()
				s.ServeHTTP(response, req)
			})
			if response.Code != tc.wantStatus {
				t.Fatalf("status=%d want=%d body=%q", response.Code, tc.wantStatus, response.Body.String())
			}
			if len(lines) != 0 {
				t.Fatalf("non-qualifying response emitted %d egress lines: %v", len(lines), lines)
			}
		})
	}
}

func TestEgressHealthControlSelfCheckWindowGateCompatibility(t *testing.T) {
	s := newService("", testToken, testProviders())
	const wantBody = "{\"ok\":true,\"version\":\"0.11.0\"}\n"
	invalid := []string{
		"", "w-", "w-0123456789a", "w-0123456789abc", "w-0123456789aB",
		"W-0123456789ab", "x-0123456789ab", "w-0123456789ag", " w-0123456789ab",
		"w-0123456789ab ", "w-0123456789ab\n", "w-0123456789ab-extra",
	}
	for i, window := range invalid {
		t.Run("invalid_"+string(rune('a'+i)), func(t *testing.T) {
			t.Setenv("MYTV_EGRESS_WINDOW", window)
			var response *httptest.ResponseRecorder
			lines := captureEgressLines(t, func() {
				response = httptest.NewRecorder()
				s.ServeHTTP(response, newHealthRequest())
			})
			if response.Code != http.StatusOK || response.Body.String() != wantBody {
				t.Fatalf("health response changed: status=%d body=%q", response.Code, response.Body.String())
			}
			if len(lines) != 0 {
				t.Fatalf("invalid window emitted %d egress lines: %v", len(lines), lines)
			}
		})
	}

	t.Run("unset", func(t *testing.T) {
		old, existed := os.LookupEnv("MYTV_EGRESS_WINDOW")
		if err := os.Unsetenv("MYTV_EGRESS_WINDOW"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if existed {
				_ = os.Setenv("MYTV_EGRESS_WINDOW", old)
			} else {
				_ = os.Unsetenv("MYTV_EGRESS_WINDOW")
			}
		})
		lines := captureEgressLines(t, func() {
			response := httptest.NewRecorder()
			s.ServeHTTP(response, newHealthRequest())
			if response.Code != http.StatusOK || response.Body.String() != wantBody {
				t.Fatalf("health response changed: status=%d body=%q", response.Code, response.Body.String())
			}
		})
		if len(lines) != 0 {
			t.Fatalf("unset window emitted %d egress lines: %v", len(lines), lines)
		}
	})

	t.Run("valid", func(t *testing.T) {
		t.Setenv("MYTV_EGRESS_WINDOW", testEgressWindow)
		var response *httptest.ResponseRecorder
		lines := captureEgressLines(t, func() {
			response = httptest.NewRecorder()
			s.ServeHTTP(response, newHealthRequest())
		})
		if len(lines) != 1 {
			t.Fatalf("valid window emitted %d egress lines, want 1", len(lines))
		}
		assertControlEgressLine(t, lines[0], testEgressWindow, int64(len(wantBody)))
	})
}

func TestEgressHealthControlSelfCheckWriteFailureIsNotSuccess(t *testing.T) {
	t.Setenv("MYTV_EGRESS_WINDOW", testEgressWindow)
	s := newService("", testToken, testProviders())
	for _, mode := range []string{"error", "partial_error", "full_error", "short_without_error"} {
		t.Run(mode, func(t *testing.T) {
			writer := &egressFailResponseWriter{header: make(http.Header), mode: mode}
			lines := captureEgressLines(t, func() {
				s.ServeHTTP(writer, newHealthRequest())
			})
			if len(lines) != 0 {
				t.Fatalf("failed write emitted %d egress lines: %v", len(lines), lines)
			}
		})
	}
}
