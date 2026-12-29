package main

import (
	"slices"
	"time"
)

// An observation is an untrusted suggestion. It never changes the allowed origins.
// No query strings, titles or media URLs are accepted on this path.
func (s *service) recordSegmentCandidate(user, ticket, host string, private bool) bool {
	_, accepted := s.recordSegmentCandidateForApproval(user, ticket, host, private, false)
	return accepted
}

func (s *service) recordSegmentCandidateForApproval(user, ticket, host string, private, observe bool) (string, bool) {
	if !pendingHost(Provider{}, host) {
		return "", false
	}
	s.mu.Lock()
	h, ok := s.handles[ticket]
	if !ok || h.kind != "observe" || h.user != user || !time.Now().Before(h.until) {
		s.mu.Unlock()
		return "", false
	}
	p, ok := s.activeProviders()[h.provider]
	if !ok || p.Revision != h.id || p.Private != private || p.Revision == "" || p.RotatingParent != "" || host == h.parent || slices.Contains(p.SegmentHosts, host) || slices.Contains(p.MediaHosts, host) {
		s.mu.Unlock()
		return "", false
	}
	userMedia, userSegments := s.userApprovedHosts(user, p)
	if slices.Contains(userMedia, host) || slices.Contains(userSegments, host) {
		s.mu.Unlock()
		return "", false
	}
	if s.segmentCandidates == nil {
		s.segmentCandidates = map[string]map[string]bool{}
	}
	if s.segmentCandidates[p.Revision] == nil {
		s.segmentCandidates[p.Revision] = map[string]bool{}
	}
	rows := s.segmentCandidates[p.Revision]
	if len(rows) >= 12 && !rows[host] {
		s.mu.Unlock()
		return "", false
	}
	rows[host] = true
	s.mu.Unlock()
	if !observe && !p.Managed {
		return "", true
	}
	return s.addApprovalCandidate(user, p, host, "segment"), true
}
func (s *service) segmentHostsFor(revision string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []string{}
	for host := range s.segmentCandidates[revision] {
		out = append(out, host)
	}
	slices.Sort(out)
	return out
}
func (s *service) lookupCover(user, key string, private bool) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	h, ok := s.handles[key]
	if !ok || h.kind != "cover" || !time.Now().Before(h.until) {
		return ""
	}
	p, ok := s.activeProviders()[h.provider]
	if !ok || p.Private != private {
		return ""
	}
	if p.Revision != "" {
		user += "\x00" + p.Revision
	}
	if h.user != user {
		return ""
	}
	return metadataCoverURL(h.id)
}
