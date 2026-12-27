package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func (s *service) coverReply(user, ticket, url string, private bool) obj {
	out := obj{"url": url}
	c := s.cache
	if private || c == nil {
		return out
	}
	s.mu.Lock()
	h, ok := s.handles[ticket]
	s.mu.Unlock()
	p, active := s.activeProviders()[h.provider]
	if !ok || !active || p.Private || p.Unclassified || p.Revision == "" || h.user != user+"\x00"+p.Revision || h.id != url {
		return out
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cfg.Enabled {
		out["cacheKey"] = cacheDigest("cover-v1", c.dir, c.cfg.Epoch, c.cfg.ProviderEpoch[p.ID], user, p.ID, p.Version, p.Revision, url)
		out["coverHours"] = c.cfg.CoverHours
	}
	return out
}

func (c *catalogCache) saveSettings(cfg cacheSettings, provider string) error {
	epoch := cacheDigest(time.Now().UnixNano(), c.cfg.Epoch)
	if provider == "" {
		cfg.Epoch = epoch
		cfg.ProviderEpoch = nil
	} else {
		m := make(map[string]string)
		for id, v := range cfg.ProviderEpoch {
			m[id] = v
		}
		m[provider] = epoch
		cfg.ProviderEpoch = m
	}
	b, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(c.dir, ".settings-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(f.Name(), filepath.Join(c.dir, "settings.json")); err != nil {
		return err
	}
	c.cfg = cfg
	return nil
}

func (s *service) cacheAdmin(w http.ResponseWriter, q obj, fail func(int, string)) {
	c := s.cache
	if c == nil {
		fail(503, "management_disabled")
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	bad := func() { fail(400, "invalid_body") }
	var err error
	switch str(q["action"]) {
	case "cacheStats":
		if len(q) != 1 {
			bad()
			return
		}
	case "cacheConfig":
		next := c.cfg
		for k := range q {
			switch k {
			case "action", "enabled", "diskMB", "memoryMB", "coverHours", "homeHours", "searchHours", "detailMinutes":
				if q[k] == nil {
					bad()
					return
				}
			default:
				bad()
				return
			}
		}
		b, _ := json.Marshal(q)
		if q["diskMB"] == nil || q["memoryMB"] == nil || q["coverHours"] == nil || q["enabled"] == nil || json.Unmarshal(b, &next) != nil || !next.valid() {
			bad()
			return
		}
		c.generation++
		if err = c.saveSettings(next, ""); err == nil {
			c.clearHot("", 0, "")
			err = c.disk.SetLimit(int64(next.DiskMB) << 20)
			if !next.Enabled && err == nil {
				err = c.disk.Clear("")
			}
		}
	case "cacheClear":
		id := str(q["id"])
		_, hasID := q["id"]
		_, expired := q["expired"]
		if len(q) != 1 && !(len(q) == 2 && ((expired && q["expired"] == true) || (hasID && providerIDPattern.MatchString(id)))) {
			bad()
			return
		}
		if hasID {
			p, ok := s.manager.All()[id]
			if !ok || p.Private || p.Unclassified {
				bad()
				return
			}
		}
		c.generation++
		if expired {
			now := time.Now().Unix()
			c.clearHot("", now, "")
			err = c.disk.Prune(now)
		} else {
			c.clearHot(id, 0, "")
			err = c.disk.Clear(id)
			if err == nil {
				err = c.saveSettings(c.cfg, id)
			}
		}
	default:
		bad()
		return
	}
	if err != nil {
		fail(503, "cache_unavailable")
		return
	}
	n, size := c.disk.Stats()
	json.NewEncoder(w).Encode(obj{"enabled": c.cfg.Enabled, "diskMB": c.cfg.DiskMB, "memoryMB": c.cfg.MemoryMB, "coverHours": c.cfg.CoverHours, "searchHours": c.cfg.SearchHours, "homeHours": c.cfg.HomeHours, "detailMinutes": c.cfg.DetailMinutes, "hits": c.hits, "misses": c.misses, "entries": n, "bytes": size, "memoryBytes": c.size - c.privateSize, "refreshes": c.refreshes, "coalesced": c.coalesced})
}
