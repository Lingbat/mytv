package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestCacheStaleRefreshAndHotHitsWithoutHostSlot(t *testing.T) {
	p := cacheStressProvider("sample", "1", "r1", false)
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32
	s, c := cacheStressService(t, t.TempDir(), map[string]Provider{p.ID: p}, func(ctx context.Context, _ string, _ []byte, _ string, method string, _ obj) (obj, error) {
		n := calls.Add(1)
		if n == 2 {
			close(started)
			select {
			case <-release:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return cacheStressResult(method, "stable", fmt.Sprint(n)), nil
	})
	defer c.close()
	read := func() string {
		return cacheStressTitle(t, cacheStressCall(t, s, "a", p, "search.search", obj{"query": "test"}, false))
	}
	if read() != "1" {
		t.Fatal("initial")
	}
	for i := 0; i < cap(s.slots); i++ {
		s.slots <- struct{}{}
	}
	if read() != "1" {
		t.Fatal("warm hit failed while busy")
	}
	for len(s.slots) > 0 {
		<-s.slots
	}
	c.mu.Lock()
	h := c.lru.Front().Value.(hotItem)
	var rec cacheRecord
	if json.Unmarshal(h.data, &rec) != nil {
		t.Fatal("decode")
	}
	rec.Fresh = 1
	h.data, _ = json.Marshal(rec)
	c.add(h)
	c.mu.Unlock()
	if read() != "1" {
		t.Fatal("stale not served")
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("no refresh")
	}
	if read() != "1" {
		t.Fatal("stale lost")
	}
	close(release)
	for i := 0; i < 100; i++ {
		if read() == "2" && calls.Load() == 2 {
			return
		}
		time.Sleep(time.Millisecond * 5)
	}
	t.Fatal("refreshed value missing")
}
func TestCacheRejectsRestrictedNestedItems(t *testing.T) {
	for _, flag := range []string{"locked", "mature"} {
		item := obj{"id": "i", "title": "title", flag: true}
		section := obj{"id": "s", "title": "s", "items": []any{item}}
		if _, ok := cacheMetadata("home.getSections", obj{"items": []any{section}}); ok {
			t.Fatal(flag)
		}
		delete(item, flag)
		if _, ok := cacheMetadata("home.getSections", obj{"items": []any{section}}); !ok {
			t.Fatal("native sections skipped")
		}
	}
}
func TestCacheConfigRestartAndCoverEpoch(t *testing.T) {
	p := cacheStressProvider("sample", "1", "r1", false)
	dir := t.TempDir()
	s, c := cacheStressService(t, dir, map[string]Provider{p.ID: p}, nil)
	url := "https://images.example.org/art.jpg"
	ticket := s.put("a\x00r1", p.ID, "cover", url, "")
	key := func() string { return str(s.coverReply("a", ticket, url, false)["cacheKey"]) }
	first := key()
	if len(first) != 64 || s.coverReply("a", ticket, url, true)["cacheKey"] != nil || s.coverReply("b", ticket, url, false)["cacheKey"] != nil {
		t.Fatal("cover scope")
	}
	s.cacheAdmin(httptest.NewRecorder(), obj{"action": "cacheConfig", "enabled": true, "diskMB": 64, "memoryMB": 4, "coverHours": 24, "homeHours": 4, "detailMinutes": 45, "searchHours": 8}, func(int, string) { t.Fatal("admin") })
	if key() == first {
		t.Fatal("old cover key still in use")
	}
	c.close()
	reopened, e := newCatalogCache(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer reopened.close()
	if reopened.cfg.SearchHours != 8 || reopened.cfg.DetailMinutes != 45 || reopened.cfg.HomeHours != 4 || reopened.cfg.CoverHours != 24 {
		t.Fatal("settings not saved")
	}
}

func TestWarmMixedCatalogWorkload(t *testing.T) {
	providers := map[string]Provider{}
	for i := 0; i < 16; i++ {
		p := cacheStressProvider(fmt.Sprintf("source%d", i), "1", "r", false)
		providers[p.ID] = p
	}
	var upstream atomic.Int32
	s, c := cacheStressService(t, t.TempDir(), providers, func(_ context.Context, _ string, _ []byte, id, method string, args obj) (obj, error) {
		upstream.Add(1)
		return cacheStressResult(method, id, id+str(args["query"])), nil
	})
	defer c.close()
	for _, p := range providers {
		for j := 0; j < 8; j++ {
			cacheStressCall(t, s, "ordinary", p, "search.search", obj{"query": fmt.Sprint(j)}, false)
		}
	}
	if upstream.Load() != 128 {
		t.Fatal("warmup")
	}
	results := make(chan bool, 32)
	for w := 0; w < 32; w++ {
		go func(w int) {
			for j := 0; j < 64; j++ {
				id := fmt.Sprintf("source%d", (j+w)%16)
				q := fmt.Sprint((j/2 + w) % 8)
				v, e := s.catalogCall(context.Background(), "ordinary", providers[id], "search.search", obj{"query": q}, false)
				if e != nil || len(arr(v["items"])) != 1 || str(as(arr(v["items"])[0])["title"]) != id+q {
					results <- false
					return
				}
			}
			results <- true
		}(w)
	}
	for w := 0; w < 32; w++ {
		if !<-results {
			t.Error("cross-source or failed response")
		}
	}
	if upstream.Load() != 128 || c.hits != 2048 {
		t.Fatalf("upstream=%d hits=%d", upstream.Load(), c.hits)
	}
	t.Logf("16 providers, 32 clients, %d cold loads, %d warm hits", upstream.Load(), c.hits)
}
