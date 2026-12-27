package main

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"time"
)

func (s *service) startManaged(root string) error {
	m, err := openManager(root, s.binary, s.providers)
	if err != nil {
		return err
	}
	s.manager = m
	s.pool = newRuntimePool(s.binary, filepath.Join(root, "runtime"))
	ps := m.Snapshot()
	s.live.Store(&ps)
	return nil
}
func (s *service) activeProviders() map[string]Provider {
	if ps := s.live.Load(); ps != nil {
		return *ps
	}
	return s.providers
}

func (s *service) manageHTTP(w http.ResponseWriter, r *http.Request, fail func(int, string)) {
	if s.manager == nil {
		fail(503, "management_disabled")
		return
	}
	if r.Header.Get("X-MyTV-Admin") != "1" {
		fail(403, "admin_required")
		return
	}
	var q obj
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 3<<20))
	if d.Decode(&q) != nil || q == nil || d.Decode(new(any)) != io.EOF {
		fail(400, "invalid_body")
		return
	}
	space, scoped := q["space"]
	binding := r.Header.Get("X-MyTV-Private-Binding")
	if scoped && (space != "private" || !grantBinding.MatchString(binding)) || !scoped && binding != "" {
		fail(403, "private_unavailable")
		return
	}
	action, id := str(q["action"]), str(q["id"])
	if action == "approveCandidate" {
		s.approveCandidateHTTP(w, r, q, scoped, binding, fail)
		return
	}
	if !s.mutation.TryLock() {
		fail(429, "busy")
		return
	}
	defer s.mutation.Unlock()
	if strings.HasPrefix(action, "cache") {
		if scoped {
			fail(403, "private_unavailable")
			return
		}
		s.cacheAdmin(w, q, fail)
		return
	}
	writing := action != "preview" && action != "list"
	if writing {
		if !providerIDPattern.MatchString(id) {
			fail(400, "invalid_body")
			return
		}
		old, exists := s.manager.All()[id]
		revision, ok := q["revision"].(string)
		if !ok || revision != old.Revision || exists && old.Private != scoped || !exists && action != "install" {
			fail(409, "stale_revision")
			return
		}
		if action == "install" && ((q["rating"] == "adult") != scoped) {
			fail(400, "rating_mismatch")
			return
		}
	}
	reply, err := s.manager.Manage(r.Context(), q)
	if err != nil {
		fail(400, "management_rejected")
		return
	}
	if action == "list" {
		filtered := []obj{}
		for _, row := range catalogArray(reply["plugins"]) {
			item := as(row)
			if item["private"] == scoped {
				if methods, _ := item["methods"].([]string); methods == nil {
					item["methods"] = []string{}
				}
				item["segmentCandidates"] = s.segmentHostsFor(str(item["revision"]))
				item["candidates"] = s.candidateHosts(str(item["revision"]))
				filtered = append(filtered, item)
			}
		}
		reply = obj{"plugins": filtered}
	}
	if writing {
		ps := s.manager.Snapshot()
		s.live.Store(&ps)
		s.pool.Drop(id)
		if c := s.cache; c != nil {
			c.mu.Lock()
			c.generation++
			c.clearHot(id, 0, "")
			_ = c.disk.Clear(id)
			c.mu.Unlock()
		}
		s.mu.Lock()
		delete(s.candidates, str(q["revision"]))
		delete(s.segmentCandidates, str(q["revision"]))
		s.mu.Unlock()
		log.Printf("catalog mutation action=%s private=%t", action, scoped)
	}
	json.NewEncoder(w).Encode(reply)
}

// The URL contains only a short-lived lookup key, never a private source ID
// or a signed media URL. The ticket can only retrieve the frame policy.
func (s *service) issueFrame(user string, p Provider) string {
	return s.issueFrameFor(user, p, "")
}
func (s *service) issueFrameFor(user string, p Provider, host string) string {
	key := s.put(user, p.ID, "frame", p.Revision, host)
	s.mu.Lock()
	defer s.mu.Unlock()
	if h, ok := s.handles[key]; ok {
		h.until = time.Now().Add(time.Minute)
		s.handles[key] = h
	}
	return key
}

func (s *service) frameHosts(user, key string, private bool) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	h, ok := s.handles[key]
	if !ok || h.kind != "frame" || h.user != user || !time.Now().Before(h.until) {
		return nil
	}
	p, ok := s.activeProviders()[h.provider]
	if !ok || (!p.Managed && s.manager == nil) || p.Private != private || p.Revision != h.id {
		return nil
	}
	if p.RotatingParent != "" {
		if !directChild(h.parent, p.RotatingParent) {
			return nil
		}
		return []string{h.parent}
	}
	media := cloneStrings(p.MediaHosts)
	segments := cloneStrings(p.SegmentHosts)
	userMedia, userSegments := s.userApprovedHosts(user, p)
	media = append(media, userMedia...)
	segments = append(segments, userSegments...)
	return append(media, segments...)
}

func (s *service) forgetLocked(key string) {
	if h, ok := s.handles[key]; ok {
		index := [5]string{h.user, h.provider, h.kind, h.id, h.parent}
		if s.reverse[index] == key {
			delete(s.reverse, index)
		}
		delete(s.handles, key)
	}
}

func (s *service) retire(user string) {
	if c := s.cache; c != nil {
		c.mu.Lock()
		defer c.mu.Unlock()
		c.clearHot("", 0, cacheDigest(user))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for key, until := range s.retired {
		if !now.Before(until) {
			delete(s.retired, key)
		}
	}
	// Pages rejects obsolete grants. Keep a tombstone for requests already in flight.
	s.retired[user] = now.Add(2 * time.Minute)
	for key, h := range s.handles {
		if h.user == user || strings.HasPrefix(h.user, user+"\x00") {
			s.forgetLocked(key)
		}
	}
	for key, candidate := range s.approvalCandidates {
		if candidate.user == user {
			delete(s.approvalCandidates, key)
		}
	}
}
func (s *service) isRetired(user string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return time.Now().Before(s.retired[user])
}
