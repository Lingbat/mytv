package main

import (
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

var errCatalogBusy = errors.New("catalog busy")

type cacheSettings struct {
	Enabled       bool              `json:"enabled"`
	DiskMB        int               `json:"diskMB"`
	MemoryMB      int               `json:"memoryMB"`
	CoverHours    int               `json:"coverHours"`
	SearchHours   int               `json:"searchHours"`
	HomeHours     int               `json:"homeHours"`
	DetailMinutes int               `json:"detailMinutes"`
	ProviderEpoch map[string]string `json:"providerEpoch,omitempty"`
	Epoch         string            `json:"epoch"`
}

func (v cacheSettings) valid() bool {
	return v.SearchHours >= 1 && v.SearchHours <= 24 && v.HomeHours >= 1 && v.HomeHours <= 24 && v.DetailMinutes >= 5 && v.DetailMinutes <= 1440 && v.DiskMB >= 32 && v.DiskMB <= 2048 && v.MemoryMB >= 1 && v.MemoryMB <= 64 && v.CoverHours >= 1 && v.CoverHours <= 168
}

type cacheRecord struct {
	Created int64
	Fresh   int64
	Until   int64
	Value   json.RawMessage
}
type hotItem struct {
	key, provider, grant string
	data                 []byte
}
type cacheFlight struct {
	done chan struct{}
	data []byte
	err  error
}
type catalogCache struct {
	mu                                 sync.Mutex
	dir                                string
	disk                               *cacheStore
	cfg                                cacheSettings
	hot                                map[string]*list.Element
	lru                                list.List
	size, privateSize                  int
	pending                            map[string]*cacheFlight
	generation                         uint64
	hits, misses, refreshes, coalesced int64
	stop                               chan struct{}
}

func cacheDigest(parts ...any) string {
	b, _ := json.Marshal(parts)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
func newCatalogCache(dir string) (*catalogCache, error) {
	cfg := cacheSettings{Enabled: true, DiskMB: 1024, MemoryMB: 32, CoverHours: 72, SearchHours: 6, HomeHours: 3, DetailMinutes: 30}
	if b, e := os.ReadFile(filepath.Join(dir, "settings.json")); e == nil {
		if json.Unmarshal(b, &cfg) != nil || !cfg.valid() {
			return nil, errors.New("invalid cache settings")
		}
	} else if !os.IsNotExist(e) {
		return nil, e
	}
	disk, e := openCacheStore(filepath.Join(dir, "ordinary"), int64(cfg.DiskMB)<<20)
	if e != nil {
		return nil, e
	}
	c := &catalogCache{dir: dir, disk: disk, cfg: cfg, hot: make(map[string]*list.Element), pending: make(map[string]*cacheFlight), stop: make(chan struct{})}
	go func() {
		tick := time.NewTicker(time.Minute)
		defer tick.Stop()
		n := 0
		for {
			select {
			case <-c.stop:
				return
			case now := <-tick.C:
				c.mu.Lock()
				c.clearHot("", now.Unix(), "")
				c.mu.Unlock()
				n++
				if n%360 == 0 {
					_ = disk.Prune(now.Unix())
				}
			}
		}
	}()
	return c, nil
}
func (c *catalogCache) close() { close(c.stop); _ = c.disk.Close() }
func (c *catalogCache) remove(el *list.Element) {
	h := el.Value.(hotItem)
	delete(c.hot, h.key)
	c.lru.Remove(el)
	c.size -= len(h.data)
	if h.grant != "" {
		c.privateSize -= len(h.data)
	}
}
func (c *catalogCache) add(h hotItem) {
	if old := c.hot[h.key]; old != nil {
		c.remove(old)
	}
	c.size += len(h.data)
	if h.grant != "" {
		c.privateSize += len(h.data)
	}
	c.hot[h.key] = c.lru.PushFront(h)
	for c.size > c.cfg.MemoryMB<<20 || len(c.hot) > 4096 {
		c.remove(c.lru.Back())
	}
}
func (c *catalogCache) clearHot(provider string, expired int64, grant string) {
	for _, el := range c.hot {
		h := el.Value.(hotItem)
		if provider != "" && provider != h.provider || grant != "" && grant != h.grant {
			continue
		}
		if expired != 0 {
			var v struct{ Until int64 }
			if json.Unmarshal(h.data, &v) == nil && v.Until > expired {
				continue
			}
		}
		c.remove(el)
	}
}
func (c *catalogCache) read(key, provider string, private, library bool, now int64) (obj, bool) {
	var b []byte
	if el := c.hot[key]; el != nil {
		c.lru.MoveToFront(el)
		b = el.Value.(hotItem).data
	} else if !private {
		b, _ = c.disk.Get(key)
	}
	var rec cacheRecord
	var value obj
	if len(b) == 0 || json.Unmarshal(b, &rec) != nil || rec.Until <= now || json.Unmarshal(rec.Value, &value) != nil {
		return nil, false
	}
	if c.hot[key] == nil {
		c.add(hotItem{key, provider, "", b})
	}
	return value, now >= rec.Fresh || (library && now-rec.Created >= 3600)
}
func (s *service) invoke(ctx context.Context, user string, p Provider, method string, args obj) (obj, error) {
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
		return nil, errCatalogBusy
	}
	if s.pool != nil {
		return s.pool.Call(ctx, user, p, method, args)
	}
	if s.run == nil {
		return nil, errors.New("host unavailable")
	}
	return s.run(ctx, s.binary, p.Code, p.ID, method, args)
}

// Cache only native metadata. Caller validates the active revision again and
// normalizes this result to request-scoped handles, even on a hit.
func (s *service) catalogCall(ctx context.Context, user string, p Provider, method string, args obj, force bool) (obj, error) {
	return s.readCatalog(ctx, user, p, method, args, force, false)
}
func (s *service) readCatalog(ctx context.Context, user string, p Provider, method string, args obj, force, library bool) (obj, error) {
	c := s.cache
	if c == nil || p.Revision == "" || p.Unclassified && !p.Private || method == "media.resolvePlayback" {
		return s.invoke(ctx, user, p, method, args)
	}
	grant := ""
	if p.Private {
		grant = cacheDigest(user)
	}
	c.mu.Lock()
	if !c.cfg.Enabled {
		c.mu.Unlock()
		return s.invoke(ctx, user, p, method, args)
	}
	gen := c.generation
	cfg := c.cfg
	key := cacheDigest("v2", c.dir, user, p.Private, p.ID, p.Version, p.Revision, method, args, cfg.HomeHours, cfg.SearchHours, cfg.DetailMinutes)
	pendingKey := cacheDigest(key, gen)
	var old obj
	var stale bool
	if !force {
		old, stale = c.read(key, p.ID, p.Private, library, time.Now().Unix())
	}
	if old != nil && !p.Private {
		c.hits++
	}
	if old != nil && !stale {
		c.mu.Unlock()
		return old, nil
	}
	if f := c.pending[pendingKey]; f != nil {
		if !p.Private {
			c.coalesced++
		}
		c.mu.Unlock()
		if old != nil {
			return old, nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-f.done:
		}
		if f.err != nil {
			return nil, f.err
		}
		var copy obj
		if json.Unmarshal(f.data, &copy) == nil && copy != nil {
			return copy, nil
		}
		return s.invoke(ctx, user, p, method, args)
	}
	if stale && len(s.slots) >= cap(s.slots) {
		c.mu.Unlock()
		return old, nil
	}
	if !p.Private {
		if stale || force {
			c.refreshes++
		} else {
			c.misses++
		}
	}
	f := &cacheFlight{done: make(chan struct{})}
	c.pending[pendingKey] = f
	c.mu.Unlock()
	fetch := func(callCtx context.Context) (obj, error) {
		defer func() { c.mu.Lock(); delete(c.pending, pendingKey); close(f.done); c.mu.Unlock() }()
		raw, err := s.invoke(callCtx, user, p, method, args)
		f.err = err
		if err != nil || callCtx.Err() != nil {
			return raw, err
		}
		clean, ok := cacheMetadata(method, raw)
		if !ok {
			return raw, nil
		}
		data, e := json.Marshal(clean)
		if e != nil || len(data) > 2<<20 {
			return raw, nil
		}
		f.data = data
		ttl := cacheLifetime(method, raw)
		switch method {
		case "search.search":
			ttl = time.Duration(cfg.SearchHours) * time.Hour
		case "home.getSections", "home.listSection":
			ttl = time.Duration(cfg.HomeHours) * time.Hour
		case "media.getDetail":
			if !cacheDetailFinished(raw) {
				ttl = time.Duration(cfg.DetailMinutes) * time.Minute
			}
		}
		grace := min(ttl, 6*time.Hour)
		if p.Private {
			ttl = 5 * time.Minute
			grace = 0
		}
		now := time.Now()
		until := now.Add(ttl + grace).Unix()
		b, _ := json.Marshal(cacheRecord{now.Unix(), now.Add(ttl).Unix(), until, data})
		c.mu.Lock()
		defer c.mu.Unlock()
		active, ok := s.activeProviders()[p.ID]
		if gen != c.generation || !ok || active.Revision != p.Revision || active.Private != p.Private || p.Private && s.isRetired(user) {
			return raw, nil
		}
		c.add(hotItem{key, p.ID, grant, b})
		if !p.Private {
			_ = c.disk.Put(key, p.ID, b, until)
		}
		return raw, nil
	}
	if stale {
		go func() {
			bg, cancel := context.WithTimeout(context.Background(), 16*time.Second)
			defer cancel()
			_, _ = fetch(bg)
		}()
		return old, nil
	}
	return fetch(ctx)
}
