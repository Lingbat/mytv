package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRuntimePoolLocalDevHostStateAndIsolation(t *testing.T) {
	binary := os.Getenv("HGHUB_TEST_HOST")
	if info, err := os.Stat(binary); err != nil || info.Mode().Perm()&0111 == 0 {
		t.Skip("offline dev_host fixture is not executable")
	}
	root := t.TempDir()
	pool := newRuntimePool(binary, root)
	defer pool.Close()
	provider := Provider{ID: "fixture.mytv.smoke", Version: "1.0.0", Code: []byte(`export const meta={id:"fixture.mytv.smoke",name:"Local smoke fixture",version:"1.0.0",protocol:1,mature:false};let n=0;export default()=>({media:{getDetail(){return {id:"fixture",title:"fixture",playlists:[]};},resolvePlayback(){return {streams:[]};}},search:{search({query}){n++;return {items:[{id:query,title:String(n)}]};}}});`)}

	first, err := pool.Call(context.Background(), "ordinary-user", provider, "search.search", obj{"query": "same"})
	if err != nil {
		t.Fatal(err)
	}
	second, err := pool.Call(context.Background(), "ordinary-user", provider, "search.search", obj{"query": "same"})
	if err != nil {
		t.Fatal(err)
	}
	if got := first["items"].([]any)[0].(map[string]any)["title"]; got != "1" {
		t.Fatalf("first call counter=%v", got)
	}
	if got := second["items"].([]any)[0].(map[string]any)["title"]; got != "2" {
		t.Fatalf("second call counter=%v", got)
	}

	privateUser := "ordinary-user\x00binding"
	privateProvider := provider
	privateProvider.Private = true
	privateProvider.Code = []byte(`export const meta={id:"fixture.mytv.smoke",name:"Local smoke fixture",version:"1.0.0",protocol:1,mature:true};let n=0;export default()=>({media:{getDetail(){return {id:"private",title:"private",playlists:[]};},resolvePlayback(){return {streams:[]};}},search:{search(){n++;return {items:[{id:"private",title:String(n)}]};}}});`)
	privateResult, err := pool.Call(context.Background(), privateUser, privateProvider, "search.search", obj{"query": "private"})
	if err != nil {
		t.Fatal(err)
	}
	if got := privateResult["items"].([]any)[0].(map[string]any)["title"]; got != "1" {
		t.Fatalf("private runtime leaked state=%v", got)
	}

	if entries, err := os.ReadDir(root); err != nil || len(entries) != 1 {
		t.Fatalf("ordinary runtime state directory missing: entries=%d err=%v", len(entries), err)
	}
	pool.Revoke("ordinary-user")
	if _, err := pool.Call(context.Background(), "ordinary-user", provider, "search.search", obj{"query": "same"}); err != nil {
		t.Fatal(err)
	}
	pool.Close()
	reopened := newRuntimePool(binary, root)
	if _, err := reopened.Call(context.Background(), "ordinary-user", provider, "search.search", obj{"query": "reopened"}); err != nil {
		t.Fatal(err)
	}
	reopened.Close()
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 1 {
		t.Fatalf("ordinary runtime directory was not reusable: entries=%d err=%v", len(entries), err)
	}
}

func TestRuntimePoolTimeoutDropsRuntime(t *testing.T) {
	path := filepath.Join(t.TempDir(), "host.sh")
	if err := os.WriteFile(path, []byte("#!/bin/sh\nprintf '%s\\n' '{\"ready\":true}'\nIFS= read -r request\nsleep 5\n"), 0700); err != nil {
		t.Fatal(err)
	}
	p := newRuntimePool(path, t.TempDir())
	defer p.Close()
	provider := Provider{ID: "fixture.timeout", Version: "1.0.0", Code: []byte("code")}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := p.Call(ctx, "user", provider, "search.search", obj{}); err == nil {
		t.Fatal("canceled call must fail")
	}
}

func TestHomeListSectionIsAllowedByHostContract(t *testing.T) {
	binary := fakeHost(t, `{"id":2,"ok":true,"value":{"items":[]}}`)
	got, err := callHost(context.Background(), binary, []byte("fixture"), "demo.source", "1.2.3", "home.listSection", obj{"sectionId": "featured"})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := got["items"].([]any); !ok {
		t.Fatalf("unexpected home.listSection response: %#v", got)
	}
}

func TestRuntimePoolMergesConcurrentStarts(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "starts.log")
	binary := runtimePoolScriptHost(t, marker, `fixture.concurrent`, false)
	pool := newRuntimePool(binary, t.TempDir())
	defer pool.Close()
	provider := Provider{ID: "fixture.concurrent", Version: "1.0.0", Code: []byte("fixture")}

	var wait sync.WaitGroup
	errs := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wait.Add(1)
		go func() {
			defer wait.Done()
			_, err := pool.Call(context.Background(), "same-user", provider, "search.search", obj{"query": "x"})
			errs <- err
		}()
	}
	wait.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(marker)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(string(raw), "start\n"); got != 1 {
		t.Fatalf("concurrent same-key starts=%d log=%q", got, raw)
	}
}

func TestRuntimePoolDropCancelsStartWithoutPublishing(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "starts.log")
	binary := runtimePoolScriptHost(t, marker, `fixture.cancel`, true)
	pool := newRuntimePool(binary, t.TempDir())
	provider := Provider{ID: "fixture.cancel", Version: "1.0.0", Code: []byte("fixture")}
	result := make(chan error, 1)
	go func() {
		_, err := pool.Call(context.Background(), "user", provider, "search.search", obj{"query": "x"})
		result <- err
	}()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(marker); err == nil && strings.Contains(string(raw), "start\n") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	pool.Drop(provider.ID)
	select {
	case err := <-result:
		if err == nil {
			t.Fatal("drop must cancel the in-flight start")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("drop did not cancel the in-flight start")
	}
	pool.Close()
}

func runtimePoolScriptHost(t *testing.T, marker, providerID string, delayImport bool) string {
	t.Helper()
	delay := ""
	if delayImport {
		delay = "sleep 5"
	} else {
		delay = "sleep 0.15"
	}
	script := "#!/bin/sh\nprintf '%s\\n' 'start' >> " + shellQuote(marker) + "\nprintf '%s\\n' '{\"ready\":true}'\nread import_request\n" + delay + "\nprintf '%s\\n' '{\"id\":1,\"ok\":true,\"value\":{\"status\":\"ready\",\"meta\":{\"id\":\"" + providerID + "\",\"kind\":\"source\",\"version\":\"1.0.0\",\"mature\":false}}}'\nrequest=2\nwhile read call_request; do printf '{\"id\":%s,\"ok\":true,\"value\":{\"items\":[]}}\\n' \"$request\"; request=$((request+1)); done\n"
	path := filepath.Join(t.TempDir(), "host.sh")
	if err := os.WriteFile(path, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	return path
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\\"'\\\"'") + "'"
}
