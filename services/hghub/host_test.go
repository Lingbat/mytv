package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func fakeHost(t *testing.T, secondLine string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "host.sh")
	script := "#!/bin/sh\nprintf '%s\\n' '{\"ready\":true}'\nIFS= read -r import_request || exit 1\nprintf '%s\\n' '{\"id\":1,\"ok\":true,\"value\":{\"status\":\"ready\",\"meta\":{\"id\":\"demo.source\",\"kind\":\"source\",\"version\":\"1.2.3\",\"mature\":false}}}'\nIFS= read -r call_request || exit 1\nprintf '%s\\n' '" + secondLine + "'\n"
	if err := os.WriteFile(path, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestCallHostWrapsCategoriesArray(t *testing.T) {
	binary := fakeHost(t, `{"id":2,"ok":true,"value":[]}`)
	got, err := callHost(context.Background(), binary, []byte("fixture"), "demo.source", "1.2.3", "catalog.getCategories", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	items, ok := got["items"].([]any)
	if !ok || len(items) != 0 {
		t.Fatalf("expected empty items array, got %#v", got)
	}
}

func TestCallHostRejectsUnexpectedIPCID(t *testing.T) {
	binary := fakeHost(t, `{"id":9,"ok":true,"value":{}}`)
	_, err := callHost(context.Background(), binary, []byte("fixture"), "demo.source", "1.2.3", "search.search", map[string]any{"query": "x"})
	if err == nil || strings.Contains(err.Error(), "fixture") {
		t.Fatalf("expected a sanitized protocol error, got %v", err)
	}
}

func TestCallHostRejectsMatureSource(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "host.sh")
	script := "#!/bin/sh\nprintf '%s\\n' '{\"ready\":true}'\nIFS= read -r request || exit 1\nprintf '%s\\n' '{\"id\":1,\"ok\":true,\"value\":{\"status\":\"ready\",\"meta\":{\"id\":\"demo.source\",\"kind\":\"source\",\"version\":\"1.2.3\",\"mature\":true}}}'\n"
	if err := os.WriteFile(binary, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	_, err := callHost(context.Background(), binary, []byte("fixture"), "demo.source", "1.2.3", "search.search", map[string]any{})
	if err == nil {
		t.Fatal("expected mature source rejection")
	}
}

func TestLocalDevHostOfflineSmoke(t *testing.T) {
	binary := os.Getenv("HGHUB_TEST_HOST")
	if _, err := os.Stat(binary); err != nil {
		t.Skip("local dev_host binary not present")
	}
	code := []byte(`export const meta={id:"fixture.mytv.smoke",name:"Local smoke fixture",version:"1.0.0",protocol:1,mature:false};
export default ()=>({media:{getDetail({id}){return {id,title:id,playlists:[]};},resolvePlayback(){return {streams:[]};}},search:{search({query}){return {items:[{id:"fixture-item",title:query}]};}}});`)
	got, err := callHost(context.Background(), binary, code, "fixture.mytv.smoke", "1.0.0", "search.search", map[string]any{"query": "offline"})
	if err != nil {
		t.Fatal(err)
	}
	items, ok := got["items"].([]any)
	if !ok || len(items) != 1 {
		t.Fatalf("expected one fixture result, got %#v", got)
	}
	item, ok := items[0].(map[string]any)
	if !ok || item["title"] != "offline" {
		t.Fatalf("unexpected fixture result: %#v", items[0])
	}
}

func TestCallHostHonorsContextTimeout(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "host.sh")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\nsleep 5\n"), 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := callHost(ctx, binary, []byte("fixture"), "demo.source", "1.2.3", "search.search", map[string]any{})
	if err == nil || time.Since(start) > time.Second {
		t.Fatalf("expected prompt timeout error, err=%v elapsed=%s", err, time.Since(start))
	}
}

func TestCallHostRejectsMethodBeforeStartingHost(t *testing.T) {
	_, err := callHost(context.Background(), "/does/not/exist", []byte("fixture"), "demo.source", "1.2.3", "proxy.test", nil)
	if err == nil || err.Error() != "HGhub method not allowed" {
		t.Fatalf("expected method allowlist error, got %v", err)
	}
}

func TestHostVersionMismatch(t *testing.T) {
	binary := fakeHost(t, `{"id":2,"ok":true,"value":{"items":[]}}`)
	if _, err := callHost(context.Background(), binary, []byte("fixture"), "demo.source", "1.2.4", "search.search", map[string]any{}); err == nil {
		t.Fatal("wrong version must fail")
	}
}
