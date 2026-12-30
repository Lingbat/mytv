package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"slices"
	"strings"
	"time"
)

const (
	approvalCandidateTTL  = 2 * time.Minute
	maxApprovalCandidates = 2048
)

func (s *service) addApprovalCandidate(user string, p Provider, host, kind string) string {
	if s.manager == nil || p.Revision == "" || (kind != "entry" && kind != "segment") || !pendingHost(p, host) {
		return ""
	}
	if slices.Contains(p.MediaHosts, host) || slices.Contains(p.SegmentHosts, host) {
		return ""
	}
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return ""
	}
	ticket := base64.RawURLEncoding.EncodeToString(raw[:])
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, candidate := range s.approvalCandidates {
		if !now.Before(candidate.until) {
			delete(s.approvalCandidates, key)
		}
	}
	if len(s.approvalCandidates) >= maxApprovalCandidates {
		return ""
	}
	s.approvalCandidates[ticket] = approvalCandidate{
		user: user, provider: p.ID, version: p.Version, revision: p.Revision,
		kind: kind, host: host, private: p.Private, until: now.Add(approvalCandidateTTL),
	}
	return ticket
}

func (s *service) approveCandidateHTTP(w http.ResponseWriter, r *http.Request, q obj, private bool, binding string, fail func(int, string)) {
	allowed := map[string]bool{"action": true, "candidateTicket": true, "kind": true}
	if private {
		allowed["space"] = true
	}
	for key := range q {
		if !allowed[key] {
			fail(400, "invalid_body")
			return
		}
	}
	ticket, kind := str(q["candidateTicket"]), str(q["kind"])
	if len(ticket) != 32 || (kind != "entry" && kind != "segment") || s.manager == nil {
		fail(400, "invalid_candidate")
		return
	}
	if !s.mutation.TryLock() {
		fail(429, "busy")
		return
	}
	defer s.mutation.Unlock()
	requestUser := r.Header.Get("X-MyTV-User")
	if private {
		requestUser += "\x00" + binding
	}
	s.mu.Lock()
	candidate, exists := s.approvalCandidates[ticket]
	s.mu.Unlock()
	if !exists || candidate.kind != kind || candidate.private != private || candidate.user != requestUser || !time.Now().Before(candidate.until) {
		fail(409, "candidate_unavailable")
		return
	}
	active, ok := s.activeProviders()[candidate.provider]
	if !ok || active.Revision != candidate.revision || active.Version != candidate.version || active.Private != candidate.private {
		fail(409, "candidate_stale")
		return
	}
	if private && s.isRetired(requestUser) {
		fail(403, "private_unavailable")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	if err := s.verifyApprovalHost(ctx, candidate.host); err != nil {
		fail(422, "candidate_host_rejected")
		return
	}

	// Keep revocation and candidate expiry from racing the persistent permission
	// update. The manager rechecks version, revision and privacy under its lock.
	s.mu.Lock()
	defer s.mu.Unlock()
	current, exists := s.approvalCandidates[ticket]
	if !exists || current != candidate || !time.Now().Before(current.until) || private && time.Now().Before(s.retired[requestUser]) {
		fail(409, "candidate_unavailable")
		return
	}
	principal, _, _ := strings.Cut(requestUser, "\x00")
	grantHash := approvalGrantHash(requestUser, candidate.private)
	if err := s.manager.ApproveUserHost(principal, candidate.provider, candidate.version, candidate.revision, candidate.kind, candidate.host, candidate.private, grantHash); err != nil {
		fail(409, "candidate_stale")
		return
	}
	providers := s.manager.Snapshot()
	s.live.Store(&providers)
	jsonResponse := map[string]any{"ok": true, "kind": candidate.kind, "host": candidate.host}
	if err := writeJSON(w, jsonResponse); err != nil {
		fail(500, "approval_failed")
	}
}

func (s *service) userApprovedHosts(user string, p Provider) ([]string, []string) {
	if s.manager == nil {
		return nil, nil
	}
	principal, _, _ := strings.Cut(user, "\x00")
	grantHash := approvalGrantHash(user, p.Private)
	if p.Private && grantHash == "" {
		return nil, nil
	}
	media, segments, err := s.manager.UserHosts(principal, p.ID, p.Version, p.Revision, p.Private, grantHash)
	if err != nil {
		return nil, nil
	}
	return media, segments
}

func approvalGrantHash(user string, private bool) string {
	if !private {
		return ""
	}
	_, binding, ok := strings.Cut(user, "\x00")
	if !ok || !grantBinding.MatchString(binding) {
		return ""
	}
	sum := sha256.Sum256([]byte(binding))
	return hex.EncodeToString(sum[:])
}

func verifyApprovalHost(ctx context.Context, host string, lookup ipLookup) error {
	return verifyApprovalHostWithProbe(ctx, host, lookup, probeApprovalHTTPS)
}

type approvalTLSProbe func(context.Context, string, net.IP) error

func verifyApprovalHostWithProbe(ctx context.Context, host string, lookup ipLookup, probe approvalTLSProbe) error {
	if ctx == nil || lookup == nil || probe == nil || !pendingHost(Provider{}, host) {
		return errors.New("invalid candidate")
	}
	emitUnknownEgress()
	ips, err := lookup(ctx, host)
	if err != nil || len(ips) == 0 {
		return errors.New("candidate DNS check failed")
	}
	for _, addr := range ips {
		if addr.Zone != "" || !isPublicMediaIP(addr.IP) {
			return errors.New("candidate address is not public")
		}
	}
	for _, addr := range ips {
		emitUnknownEgress()
		if probeErr := probe(ctx, host, addr.IP); probeErr == nil {
			return nil
		} else if ctx.Err() != nil {
			return ctx.Err()
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return errors.New("candidate HTTPS check failed")
}

func probeApprovalHTTPS(ctx context.Context, host string, ip net.IP) error {
	remote := net.JoinHostPort(ip.String(), "443")
	dialer := &tls.Dialer{
		NetDialer: &net.Dialer{Timeout: 3 * time.Second},
		Config:    &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12},
	}
	conn, err := dialer.DialContext(ctx, "tcp", remote)
	if err != nil {
		return err
	}
	return conn.Close()
}

func writeJSON(w http.ResponseWriter, value any) error {
	return json.NewEncoder(w).Encode(value)
}
