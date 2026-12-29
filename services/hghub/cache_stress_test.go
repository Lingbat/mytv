package main

import (
	"context"
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func cacheStressProvider(id, version, revision string, private bool) Provider {
	return Provider{
		ID: id, Name: id, Version: version, Revision: revision,
		Private: private, Methods: []string{"search.search", "media.resolvePlayback"},
	}
}

func cacheStressResult(method, id, title string) obj {
	item := obj{"id": id, "title": title}
	switch method {
	case "home.getSections":
		return obj{"sections": []any{obj{"id": "section-fixture", "title": "Fixture section", "items": []any{item}}}, "next": nil}
	case "home.listSection", "search.search", "catalog.list":
		return obj{"items": []any{item}, "next": nil, "total": 1}
	case "catalog.getCategories":
		return obj{"items": []any{obj{"id": id, "title": title}}, "next": nil}
	case "media.getDetail":
		return obj{"id": id, "title": title, "playlists": []any{obj{"id": "playlist-fixture", "label": "Fixture", "episodes": []any{obj{"id": "episode-fixture", "index": 1, "label": "Episode"}}}}}
	case "media.resolvePlayback":
		return obj{"streams": []any{obj{"url": "redacted-playback-value", "format": "hls"}}}
	default:
		return obj{}
	}
}

func cacheStressService(t *testing.T, dir string, providers map[string]Provider, run runner) (*service, *catalogCache) {
	t.Helper()
	c, err := newCatalogCache(dir)
	if err != nil {
		t.Fatalf("newCatalogCache: %v", err)
	}
	s := newService("", testToken, providers)
	s.cache = c
	if run != nil {
		s.run = run
	}
	return s, c
}

func cacheStressCall(t *testing.T, s *service, user string, p Provider, method string, args obj, force bool) obj {
	t.Helper()
	got, err := s.catalogCall(context.Background(), user, p, method, args, force)
	if err != nil {
		t.Fatalf("catalogCall(%s, %s): %v", p.ID, method, err)
	}
	if got == nil {
		t.Fatalf("catalogCall(%s, %s) returned nil", p.ID, method)
	}
	return got
}

func cacheStressTitle(t *testing.T, result obj) string {
	t.Helper()
	items, ok := result["items"].([]any)
	if !ok || len(items) != 1 {
		t.Fatalf("result items=%#v", result["items"])
	}
	return str(as(items[0])["title"])
}

func TestCatalogCacheCoalescesConcurrentMisses(t *testing.T) {
	const callers = 16
	p := cacheStressProvider("stress.concurrent", "1.0.0", "revision-1", false)
	var calls atomic.Int64
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	s, c := cacheStressService(t, t.TempDir(), map[string]Provider{p.ID: p}, func(ctx context.Context, _ string, _ []byte, id, method string, _ map[string]any) (obj, error) {
		calls.Add(1)
		started <- struct{}{}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-release:
			return cacheStressResult(method, id+"-native", "coalesced fixture"), nil
		}
	})
	defer c.close()
	var releaseOnce sync.Once
	openGate := func() { releaseOnce.Do(func() { close(release) }) }
	defer openGate()

	results := make(chan obj, callers)
	errors := make(chan error, callers)
	var group sync.WaitGroup
	for i := 0; i < callers; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			result, err := s.catalogCall(context.Background(), "alice", p, "search.search", obj{"query": "same"}, false)
			if err != nil {
				errors <- err
				return
			}
			results <- result
		}()
	}
	groupDone := make(chan struct{})
	go func() { group.Wait(); close(groupDone) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("initial catalog fetch did not start")
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		c.mu.Lock()
		coalesced := c.coalesced
		c.mu.Unlock()
		if coalesced >= callers-1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("only %d of %d concurrent callers coalesced", coalesced, callers-1)
		}
		time.Sleep(time.Millisecond)
	}
	openGate()
	select {
	case <-groupDone:
	case <-time.After(3 * time.Second):
		t.Fatal("coalesced callers did not complete")
	}
	close(errors)
	for err := range errors {
		t.Errorf("catalogCall error: %v", err)
	}
	close(results)
	count := 0
	for result := range results {
		count++
		if title := cacheStressTitle(t, result); title != "coalesced fixture" {
			t.Errorf("result title=%q", title)
		}
	}
	if count != callers || calls.Load() != 1 {
		t.Fatalf("results=%d upstream calls=%d, want %d and 1", count, calls.Load(), callers)
	}
}

func TestCatalogCacheSeparatesPluginsAccountsVersionsAndQueries(t *testing.T) {
	pA := cacheStressProvider("stress.plugin-a", "1.0.0", "revision-a", false)
	pB := cacheStressProvider("stress.plugin-b", "1.0.0", "revision-b", false)
	providers := map[string]Provider{pA.ID: pA, pB.ID: pB}
	var calls atomic.Int64
	s, c := cacheStressService(t, t.TempDir(), providers, func(_ context.Context, _ string, _ []byte, id, method string, args map[string]any) (obj, error) {
		n := calls.Add(1)
		return cacheStressResult(method, id+"-"+str(args["query"]), fmt.Sprintf("response-%d", n)), nil
	})
	defer c.close()

	argsA := obj{"query": "query-a"}
	first := cacheStressCall(t, s, "alice", pA, "search.search", argsA, false)
	second := cacheStressCall(t, s, "alice", pA, "search.search", argsA, false)
	if cacheStressTitle(t, first) != cacheStressTitle(t, second) || calls.Load() != 1 {
		t.Fatalf("same key missed cache, calls=%d", calls.Load())
	}
	cacheStressCall(t, s, "alice", pB, "search.search", argsA, false)
	cacheStressCall(t, s, "bob", pA, "search.search", argsA, false)
	cacheStressCall(t, s, "alice", pA, "search.search", obj{"query": "query-b"}, false)
	if got := calls.Load(); got != 4 {
		t.Fatalf("plugin/account/query isolation upstream calls=%d, want 4", got)
	}

	// Version participates in the key even if a caller retains the revision.
	pAV2 := pA
	pAV2.Version = "2.0.0"
	active := map[string]Provider{pA.ID: pAV2, pB.ID: pB}
	s.live.Store(&active)
	cacheStressCall(t, s, "alice", pAV2, "search.search", argsA, false)
	if got := calls.Load(); got != 5 {
		t.Fatalf("version change reused old cache entry, upstream calls=%d", got)
	}
	cacheStressCall(t, s, "alice", pAV2, "search.search", argsA, false)
	if got := calls.Load(); got != 5 {
		t.Fatalf("new version did not cache its own result, upstream calls=%d", got)
	}
}

func TestCatalogCacheSeparatesABDirectories(t *testing.T) {
	root := t.TempDir()
	p := cacheStressProvider("stress.ab", "1.0.0", "revision-ab", false)
	var callsA, callsB atomic.Int64
	runWithTitle := func(title string, calls *atomic.Int64) runner {
		return func(_ context.Context, _ string, _ []byte, id, method string, _ map[string]any) (obj, error) {
			calls.Add(1)
			return cacheStressResult(method, id+"-native", title), nil
		}
	}
	sA, cA := cacheStressService(t, filepath.Join(root, "A"), map[string]Provider{p.ID: p}, runWithTitle("directory-A", &callsA))
	defer cA.close()
	sB, cB := cacheStressService(t, filepath.Join(root, "B"), map[string]Provider{p.ID: p}, runWithTitle("directory-B", &callsB))
	defer cB.close()

	args := obj{"query": "same catalog query"}
	if got := cacheStressTitle(t, cacheStressCall(t, sA, "alice", p, "search.search", args, false)); got != "directory-A" {
		t.Fatalf("A directory returned %q", got)
	}
	if got := cacheStressTitle(t, cacheStressCall(t, sB, "alice", p, "search.search", args, false)); got != "directory-B" {
		t.Fatalf("B directory returned %q", got)
	}
	cacheStressCall(t, sA, "alice", p, "search.search", args, false)
	cacheStressCall(t, sB, "alice", p, "search.search", args, false)
	if callsA.Load() != 1 || callsB.Load() != 1 {
		t.Fatalf("directory caches not isolated and reusable, A calls=%d B calls=%d", callsA.Load(), callsB.Load())
	}
}

func TestPrivateCatalogCacheIsGrantScopedAndRetired(t *testing.T) {
	p := cacheStressProvider("stress.private", "1.0.0", "revision-private", true)
	var calls atomic.Int64
	s, c := cacheStressService(t, t.TempDir(), map[string]Provider{p.ID: p}, func(_ context.Context, _ string, _ []byte, id, method string, _ map[string]any) (obj, error) {
		n := calls.Add(1)
		return cacheStressResult(method, id+"-native", fmt.Sprintf("private-result-%d", n)), nil
	})
	defer c.close()

	grantOne := "alice\x00grant-one"
	grantTwo := "alice\x00grant-two"
	first := cacheStressCall(t, s, grantOne, p, "search.search", obj{"query": "private"}, false)
	firstHit := cacheStressCall(t, s, grantOne, p, "search.search", obj{"query": "private"}, false)
	secondGrant := cacheStressCall(t, s, grantTwo, p, "search.search", obj{"query": "private"}, false)
	if calls.Load() != 2 || cacheStressTitle(t, first) != cacheStressTitle(t, firstHit) || cacheStressTitle(t, first) == cacheStressTitle(t, secondGrant) {
		t.Fatalf("private grants were not isolated, calls=%d", calls.Load())
	}
	c.mu.Lock()
	privateBytes := c.privateSize
	c.mu.Unlock()
	if privateBytes == 0 {
		t.Fatal("private metadata was not kept in the isolated memory cache")
	}
	if entries, bytes := c.disk.Stats(); entries != 0 || bytes != 0 {
		t.Fatalf("private metadata reached disk, entries=%d bytes=%d", entries, bytes)
	}

	retiredGrant := cacheDigest(grantOne)
	s.retire(grantOne)
	c.mu.Lock()
	defer c.mu.Unlock()
	remainingGrant := false
	for _, element := range c.hot {
		item := element.Value.(hotItem)
		if item.grant == retiredGrant {
			t.Fatal("retiring a user left that grant's private metadata in memory")
		}
		if item.grant == cacheDigest(grantTwo) {
			remainingGrant = true
		}
	}
	if !remainingGrant {
		t.Fatal("retiring one grant cleared another grant's private cache")
	}
}

func TestOrdinaryCatalogCacheHitsDiskAfterRestart(t *testing.T) {
	dir := t.TempDir()
	p := cacheStressProvider("stress.disk", "1.0.0", "revision-disk", false)
	var calls atomic.Int64
	run := func(_ context.Context, _ string, _ []byte, id, method string, _ map[string]any) (obj, error) {
		n := calls.Add(1)
		return cacheStressResult(method, id+"-native", fmt.Sprintf("disk-fixture-%d", n)), nil
	}
	s1, c1 := cacheStressService(t, dir, map[string]Provider{p.ID: p}, run)
	closed := false
	defer func() {
		if !closed {
			c1.close()
		}
	}()
	first := cacheStressCall(t, s1, "alice", p, "search.search", obj{"query": "persist"}, false)
	if cacheStressTitle(t, first) != "disk-fixture-1" {
		t.Fatalf("first result=%#v", first)
	}
	c1.close()
	closed = true

	s2, c2 := cacheStressService(t, dir, map[string]Provider{p.ID: p}, run)
	defer c2.close()
	afterRestart := cacheStressCall(t, s2, "alice", p, "search.search", obj{"query": "persist"}, false)
	if cacheStressTitle(t, afterRestart) != "disk-fixture-1" || calls.Load() != 1 {
		t.Fatalf("disk fixture missed after restart, result=%#v calls=%d", afterRestart, calls.Load())
	}
}

func TestCatalogCacheForceRefreshAndPlaybackBypass(t *testing.T) {
	p := cacheStressProvider("stress.refresh", "1.0.0", "revision-refresh", false)
	var calls atomic.Int64
	s, c := cacheStressService(t, t.TempDir(), map[string]Provider{p.ID: p}, func(_ context.Context, _ string, _ []byte, id, method string, _ map[string]any) (obj, error) {
		n := calls.Add(1)
		return cacheStressResult(method, id+"-native", fmt.Sprintf("response-%d", n)), nil
	})
	defer c.close()

	args := obj{"query": "refresh"}
	cacheStressCall(t, s, "alice", p, "search.search", args, false)
	refreshed := cacheStressCall(t, s, "alice", p, "search.search", args, true)
	refreshedHit := cacheStressCall(t, s, "alice", p, "search.search", args, false)
	if cacheStressTitle(t, refreshed) != "response-2" || cacheStressTitle(t, refreshedHit) != "response-2" || calls.Load() != 2 {
		t.Fatalf("force refresh result=%#v hit=%#v calls=%d", refreshed, refreshedHit, calls.Load())
	}

	beforePlayback := calls.Load()
	for i := 0; i < 2; i++ {
		if _, err := s.catalogCall(context.Background(), "alice", p, "media.resolvePlayback", obj{"mediaId": "media-fixture"}, false); err != nil {
			t.Fatalf("playback call: %v", err)
		}
	}
	if got := calls.Load(); got != beforePlayback+2 {
		t.Fatalf("playback was cached, calls=%d want %d", got, beforePlayback+2)
	}
}
