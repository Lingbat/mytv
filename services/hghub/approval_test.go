package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func approvalFixture(t *testing.T, private bool) (*service, Provider) {
	t.Helper()
	id, version, revision := "managed.approval", "1.2.3", "revision-approval"
	code := []byte("fixture plugin bytes")
	digest := sha256.Sum256(code)
	grade := "normal"
	if private {
		grade = "adult"
	}
	generation := managerGeneration{
		Grade: grade, Managed: false, ID: id, Name: "Approval fixture", Version: version,
		Revision: revision, Code: code, SHA256: hex.EncodeToString(digest[:]),
		MediaHosts: []string{"media.example.org"}, Private: private, AuthorMature: private, Enabled: true,
	}
	m := &pluginManager{root: t.TempDir(), binary: "unused", state: managerState{Generations: map[string][]managerGeneration{id: {generation}}}}
	if err := m.persistLocked(); err != nil {
		t.Fatal(err)
	}
	s := newService("unused", testToken, nil)
	s.manager = m
	providers := m.Snapshot()
	s.live.Store(&providers)
	s.lookupIP = func(context.Context, string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP("93.184.216.34")}}, nil
	}
	s.verifyApprovalHost = func(ctx context.Context, host string) error {
		if host != "stream.example.org" && host != "segments.example.org" || ctx.Err() != nil {
			return context.DeadlineExceeded
		}
		return nil
	}
	s.run = func(context.Context, string, []byte, string, string, obj) (obj, error) {
		return obj{"streams": []any{obj{"kind": "media", "format": "hls", "url": "https://stream.example.org/master.m3u8"}}}, nil
	}
	return s, providers[id]
}

func approvalRequest(s *service, path, user, binding string, admin bool, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+testToken)
	r.Header.Set("X-MyTV-User", user)
	if binding != "" {
		r.Header.Set("X-MyTV-Private-Binding", binding)
	}
	if admin {
		r.Header.Set("X-MyTV-Admin", "1")
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func observedResolveRequest(s *service, user, body string, admin, observe bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/v1/resolve", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+testToken)
	r.Header.Set("X-MyTV-User", user)
	if admin {
		r.Header.Set("X-MyTV-Admin", "1")
	}
	if observe {
		r.Header.Set("X-MyTV-Observe", "1")
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func TestApproveCandidateAllowsImmediateResolveRetry(t *testing.T) {
	s, p := approvalFixture(t, false)
	userWithRevision := "alice\x00" + p.Revision
	media := s.put(userWithRevision, p.ID, "media", "media-id", "")
	playlist := s.put(userWithRevision, p.ID, "playlist", "playlist-id", media)
	episode := s.put(userWithRevision, p.ID, "episode", "episode-id", playlist)
	body := `{"provider":"` + p.ID + `","mediaId":"` + media + `","playlistId":"` + playlist + `","episodeId":"` + episode + `"}`
	failed := observedResolveRequest(s, "alice", body, true, true)
	if failed.Code != 422 || !strings.Contains(failed.Body.String(), `"code":"host_not_allowed"`) {
		t.Fatalf("initial resolve = %d %s", failed.Code, failed.Body.String())
	}
	ticket := str(decodeResponse(t, failed)["candidateTicket"])
	failedBody := decodeResponse(t, failed)
	if len(ticket) != 32 || str(failedBody["host"]) != "stream.example.org" || str(failedBody["kind"]) != "entry" || strings.Contains(failed.Body.String(), "https://") || strings.Contains(failed.Body.String(), "master.m3u8") {
		t.Fatalf("failure did not expose only the approved host candidate: %s", failed.Body.String())
	}
	approved := approvalRequest(s, "/v1/manage", "alice", "", true,
		`{"action":"approveCandidate","candidateTicket":"`+ticket+`","kind":"entry"}`)
	if approved.Code != 200 || !strings.Contains(approved.Body.String(), `"host":"stream.example.org"`) {
		t.Fatalf("approval = %d %s", approved.Code, approved.Body.String())
	}
	active := s.activeProviders()[p.ID]
	userHosts, _, err := s.manager.UserHosts("alice", p.ID, p.Version, p.Revision, false, "")
	if err != nil || active.Revision != p.Revision || !slicesContains(userHosts, "stream.example.org") || slicesContains(active.MediaHosts, "stream.example.org") {
		t.Fatalf("approval changed generation or escaped user scope: %#v, %v, %v", active, userHosts, err)
	}
	retried := requestService(s, "POST", "/v1/resolve", "alice", body)
	if retried.Code != 200 || !strings.Contains(retried.Body.String(), `"url":"https://stream.example.org/master.m3u8"`) {
		t.Fatalf("retry with original handles = %d %s", retried.Code, retried.Body.String())
	}
	if s.get(media, userWithRevision, p.ID, "media", "") != "media-id" {
		t.Fatal("approval invalidated the current playback handle")
	}
	v2Request := httptest.NewRequest("POST", "/v1/resolve", strings.NewReader(body))
	v2Request.Header.Set("Authorization", "Bearer "+testToken)
	v2Request.Header.Set("X-MyTV-User", "alice")
	v2Request.Header.Set("X-MyTV-Catalog", "2")
	v2Response := httptest.NewRecorder()
	s.ServeHTTP(v2Response, v2Request)
	frameTicket := str(decodeResponse(t, v2Response)["frameTicket"])
	if v2Response.Code != 200 || frameTicket == "" {
		t.Fatalf("unmanaged seed did not get frame ticket after personal approval: %d %s", v2Response.Code, v2Response.Body.String())
	}
	frame := requestService(s, "POST", "/v1/frame", "alice", `{"ticket":"`+frameTicket+`"}`)
	frameHosts := arr(decodeResponse(t, frame)["hosts"])
	if frame.Code != 200 || len(frameHosts) != 2 || frameHosts[0] != "media.example.org" || frameHosts[1] != "stream.example.org" {
		t.Fatalf("legacy seed frame policy is not exact or the ticket was rejected: %d %s", frame.Code, frame.Body.String())
	}
	reopened, err := openManager(s.manager.root, "unused", nil)
	if err != nil {
		t.Fatal(err)
	}
	reopenedHosts, _, err := reopened.UserHosts("alice", p.ID, p.Version, p.Revision, false, "")
	if err != nil || !slicesContains(reopenedHosts, "stream.example.org") {
		t.Fatalf("scoped approval was not persisted: %v %v", reopenedHosts, err)
	}
	otherUserHosts, _, err := s.manager.UserHosts("bob", p.ID, p.Version, p.Revision, false, "")
	if err != nil || slicesContains(otherUserHosts, "stream.example.org") {
		t.Fatalf("approval leaked to another user: %v, %v", otherUserHosts, err)
	}
}

func TestResolveCandidateHostRequiresObserveOrManagedSource(t *testing.T) {
	s, p := approvalFixture(t, false)
	userWithRevision := "alice\x00" + p.Revision
	media := s.put(userWithRevision, p.ID, "media", "media-id", "")
	playlist := s.put(userWithRevision, p.ID, "playlist", "playlist-id", media)
	episode := s.put(userWithRevision, p.ID, "episode", "episode-id", playlist)
	body := `{"provider":"` + p.ID + `","mediaId":"` + media + `","playlistId":"` + playlist + `","episodeId":"` + episode + `"}`
	ordinary := requestService(s, "POST", "/v1/resolve", "alice", body)
	ordinaryBody := decodeResponse(t, ordinary)
	if ordinary.Code != 422 || ordinaryBody["candidateTicket"] != nil || ordinaryBody["host"] != nil {
		t.Fatalf("ordinary failure exposed candidate details: %d %s", ordinary.Code, ordinary.Body.String())
	}
	unmanagedObserve := observedResolveRequest(s, "alice", body, false, true)
	unmanagedObserveBody := decodeResponse(t, unmanagedObserve)
	if unmanagedObserve.Code != 422 || unmanagedObserveBody["candidateTicket"] != nil || unmanagedObserveBody["host"] != nil {
		t.Fatalf("non-admin observe exposed candidate details: %d %s", unmanagedObserve.Code, unmanagedObserve.Body.String())
	}
	managed := s.activeProviders()[p.ID]
	managed.Managed = true
	providers := map[string]Provider{p.ID: managed}
	s.live.Store(&providers)
	managedNonAdmin := requestService(s, "POST", "/v1/resolve", "alice", body)
	managedNonAdminBody := decodeResponse(t, managedNonAdmin)
	if managedNonAdmin.Code != 422 || managedNonAdminBody["candidateTicket"] != nil || managedNonAdminBody["host"] != nil {
		t.Fatalf("managed source exposed candidate to non-admin: %d %s", managedNonAdmin.Code, managedNonAdmin.Body.String())
	}
	managedFailure := observedResolveRequest(s, "alice", body, true, false)
	managedBody := decodeResponse(t, managedFailure)
	if managedFailure.Code != 422 || len(str(managedBody["candidateTicket"])) != 32 || str(managedBody["host"]) != "stream.example.org" || str(managedBody["kind"]) != "entry" || strings.Contains(managedFailure.Body.String(), "https://") {
		t.Fatalf("managed candidate disclosure incorrect: %d %s", managedFailure.Code, managedFailure.Body.String())
	}
}

func TestApproveSegmentCandidateUsesScopedSegmentPermission(t *testing.T) {
	s, p := approvalFixture(t, false)
	observe := s.put("alice", p.ID, "observe", p.Revision, "media.example.org")
	unexposed := approvalRequest(s, "/v1/observe", "alice", "", true,
		`{"ticket":"`+observe+`","host":"segments.example.org"}`)
	if unexposed.Code != 200 || strings.Contains(unexposed.Body.String(), "candidateTicket") || strings.Contains(unexposed.Body.String(), "segments.example.org") {
		t.Fatalf("unobserved segment host was exposed: %d %s", unexposed.Code, unexposed.Body.String())
	}
	observeRequest := httptest.NewRequest("POST", "/v1/observe", strings.NewReader(`{"ticket":"`+observe+`","host":"segments.example.org"}`))
	observeRequest.Header.Set("Authorization", "Bearer "+testToken)
	observeRequest.Header.Set("X-MyTV-User", "alice")
	observeRequest.Header.Set("X-MyTV-Admin", "1")
	observeRequest.Header.Set("X-MyTV-Observe", "1")
	observed := httptest.NewRecorder()
	s.ServeHTTP(observed, observeRequest)
	if observed.Code != 200 {
		t.Fatalf("observation = %d %s", observed.Code, observed.Body.String())
	}
	response := decodeResponse(t, observed)
	ticket := str(response["candidateTicket"])
	if str(response["kind"]) != "segment" || str(response["host"]) != "segments.example.org" || len(ticket) != 32 || strings.Contains(observed.Body.String(), "https://") {
		t.Fatalf("missing segment ticket: %s", observed.Body.String())
	}
	approved := approvalRequest(s, "/v1/manage", "alice", "", true,
		`{"action":"approveCandidate","candidateTicket":"`+ticket+`","kind":"segment"}`)
	if approved.Code != 200 {
		t.Fatalf("segment approval = %d %s", approved.Code, approved.Body.String())
	}
	media, segments, err := s.manager.UserHosts("alice", p.ID, p.Version, p.Revision, false, "")
	if err != nil || slicesContains(media, "segments.example.org") || !slicesContains(segments, "segments.example.org") {
		t.Fatalf("segment permission has wrong category: %v %v %v", media, segments, err)
	}
	if _, otherSegments, err := s.manager.UserHosts("bob", p.ID, p.Version, p.Revision, false, ""); err != nil || slicesContains(otherSegments, "segments.example.org") {
		t.Fatalf("segment permission leaked to another user: %v %v", otherSegments, err)
	}
	userWithRevision := "alice\x00" + p.Revision
	mediaID := s.put(userWithRevision, p.ID, "media", "media-id", "")
	playlistID := s.put(userWithRevision, p.ID, "playlist", "playlist-id", mediaID)
	episodeID := s.put(userWithRevision, p.ID, "episode", "episode-id", playlistID)
	s.run = func(context.Context, string, []byte, string, string, obj) (obj, error) {
		return obj{"streams": []any{obj{"kind": "media", "format": "hls", "url": "https://media.example.org/master.m3u8"}}}, nil
	}
	req := httptest.NewRequest("POST", "/v1/resolve", strings.NewReader(`{"provider":"`+p.ID+`","mediaId":"`+mediaID+`","playlistId":"`+playlistID+`","episodeId":"`+episodeID+`"}`))
	req.Header.Set("Authorization", "Bearer "+testToken)
	req.Header.Set("X-MyTV-User", "alice")
	req.Header.Set("X-MyTV-Catalog", "2")
	req.Header.Set("X-MyTV-Observe", "1")
	resolved := httptest.NewRecorder()
	s.ServeHTTP(resolved, req)
	if resolved.Code != 200 {
		t.Fatalf("resolve after segment approval = %d %s", resolved.Code, resolved.Body.String())
	}
	frameTicket := str(decodeResponse(t, resolved)["frameTicket"])
	frame := requestService(s, "POST", "/v1/frame", "alice", `{"ticket":"`+frameTicket+`"}`)
	if frame.Code != 200 || !strings.Contains(frame.Body.String(), "segments.example.org") {
		t.Fatalf("user frame policy missing segment grant: %d %s", frame.Code, frame.Body.String())
	}
}

func TestApproveCandidateEnforcesScopeKindExpiryAndAdmin(t *testing.T) {
	t.Run("cross user and binding", func(t *testing.T) {
		s, p := approvalFixture(t, true)
		user := "alice\x00" + strings.Repeat("g", 43)
		ticket := s.addApprovalCandidate(user, p, "stream.example.org", "entry")
		body := `{"action":"approveCandidate","space":"private","candidateTicket":"` + ticket + `","kind":"entry"}`
		for _, tc := range []struct{ user, binding string }{{"bob", strings.Repeat("g", 43)}, {"alice", strings.Repeat("h", 43)}} {
			w := approvalRequest(s, "/v1/manage", tc.user, tc.binding, true, body)
			if w.Code != 409 {
				t.Fatalf("cross-scope status = %d, body=%s", w.Code, w.Body.String())
			}
		}
	})
	t.Run("kind and arbitrary host", func(t *testing.T) {
		s, p := approvalFixture(t, false)
		ticket := s.addApprovalCandidate("alice", p, "stream.example.org", "entry")
		wrongKind := approvalRequest(s, "/v1/manage", "alice", "", true,
			`{"action":"approveCandidate","candidateTicket":"`+ticket+`","kind":"segment"}`)
		if wrongKind.Code != 409 {
			t.Fatalf("wrong kind status = %d", wrongKind.Code)
		}
		withHost := approvalRequest(s, "/v1/manage", "alice", "", true,
			`{"action":"approveCandidate","candidateTicket":"`+ticket+`","kind":"entry","host":"attacker.example"}`)
		if withHost.Code != 400 || slicesContains(s.activeProviders()[p.ID].MediaHosts, "attacker.example") {
			t.Fatalf("raw host accepted: %d %s", withHost.Code, withHost.Body.String())
		}
		noAdmin := approvalRequest(s, "/v1/manage", "alice", "", false,
			`{"action":"approveCandidate","candidateTicket":"`+ticket+`","kind":"entry"}`)
		if noAdmin.Code != 403 {
			t.Fatalf("non-admin status = %d", noAdmin.Code)
		}
	})
	t.Run("expired", func(t *testing.T) {
		s, p := approvalFixture(t, false)
		ticket := s.addApprovalCandidate("alice", p, "stream.example.org", "entry")
		s.mu.Lock()
		candidate := s.approvalCandidates[ticket]
		candidate.until = time.Now().Add(-time.Second)
		s.approvalCandidates[ticket] = candidate
		s.mu.Unlock()
		w := approvalRequest(s, "/v1/manage", "alice", "", true,
			`{"action":"approveCandidate","candidateTicket":"`+ticket+`","kind":"entry"}`)
		if w.Code != 409 {
			t.Fatalf("expired candidate status = %d", w.Code)
		}
	})
	t.Run("provider revision changed", func(t *testing.T) {
		s, p := approvalFixture(t, false)
		ticket := s.addApprovalCandidate("alice", p, "stream.example.org", "entry")
		updated := s.activeProviders()[p.ID]
		updated.Revision = "new-revision"
		providers := map[string]Provider{p.ID: updated}
		s.live.Store(&providers)
		w := approvalRequest(s, "/v1/manage", "alice", "", true,
			`{"action":"approveCandidate","candidateTicket":"`+ticket+`","kind":"entry"}`)
		if w.Code != 409 {
			t.Fatalf("stale revision status = %d", w.Code)
		}
	})
	t.Run("PIN revoked", func(t *testing.T) {
		s, p := approvalFixture(t, true)
		binding := strings.Repeat("g", 43)
		user := "alice\x00" + binding
		ticket := s.addApprovalCandidate(user, p, "stream.example.org", "entry")
		revoked := approvalRequest(s, "/v1/revoke", "alice", binding, false, `{"space":"private"}`)
		if revoked.Code != 200 {
			t.Fatalf("revoke status = %d %s", revoked.Code, revoked.Body.String())
		}
		w := approvalRequest(s, "/v1/manage", "alice", binding, true,
			`{"action":"approveCandidate","space":"private","candidateTicket":"`+ticket+`","kind":"entry"}`)
		if w.Code != 409 || slicesContains(s.activeProviders()[p.ID].MediaHosts, "stream.example.org") {
			t.Fatalf("revoked PIN candidate accepted: %d %s", w.Code, w.Body.String())
		}
	})
}

func TestApproveCandidateRejectsNonPublicDNS(t *testing.T) {
	s, p := approvalFixture(t, false)
	ticket := s.addApprovalCandidate("alice", p, "stream.example.org", "entry")
	s.verifyApprovalHost = func(ctx context.Context, host string) error {
		return verifyApprovalHost(ctx, host, func(context.Context, string) ([]net.IPAddr, error) {
			return []net.IPAddr{{IP: net.ParseIP("192.168.1.10")}}, nil
		})
	}
	w := approvalRequest(s, "/v1/manage", "alice", "", true,
		`{"action":"approveCandidate","candidateTicket":"`+ticket+`","kind":"entry"}`)
	userHosts, _, err := s.manager.UserHosts("alice", p.ID, p.Version, p.Revision, false, "")
	if w.Code != 422 || err != nil || slicesContains(userHosts, "stream.example.org") {
		t.Fatalf("private DNS accepted: %d %s", w.Code, w.Body.String())
	}
}

func TestPrivateApprovalStoresOnlyGrantHashAndRevocationRemovesIt(t *testing.T) {
	s, p := approvalFixture(t, true)
	binding := strings.Repeat("g", 43)
	scopedUser := "alice\x00" + binding
	ticket := s.addApprovalCandidate(scopedUser, p, "stream.example.org", "entry")
	body := `{"action":"approveCandidate","space":"private","candidateTicket":"` + ticket + `","kind":"entry"}`
	approved := approvalRequest(s, "/v1/manage", "alice", binding, true, body)
	if approved.Code != 200 {
		t.Fatalf("private approval = %d %s", approved.Code, approved.Body.String())
	}
	grantHash := approvalGrantHash(scopedUser, true)
	approvedHosts, _, err := s.manager.UserHosts("alice", p.ID, p.Version, p.Revision, true, grantHash)
	if err != nil || !slicesContains(approvedHosts, "stream.example.org") {
		t.Fatalf("current private grant missing approval: %v %v", approvedHosts, err)
	}
	newGrantHash := approvalGrantHash("alice\x00"+strings.Repeat("h", 43), true)
	newGrantHosts, _, err := s.manager.UserHosts("alice", p.ID, p.Version, p.Revision, true, newGrantHash)
	if err != nil || slicesContains(newGrantHosts, "stream.example.org") {
		t.Fatalf("changed PIN grant reused approval: %v %v", newGrantHosts, err)
	}
	stored, err := os.ReadFile(s.manager.root + "/plugins.json")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(stored), binding) || strings.Contains(string(stored), "PIN") {
		t.Fatal("private storage contains the raw grant or PIN")
	}
	revoked := approvalRequest(s, "/v1/revoke", "alice", binding, false, `{"space":"private"}`)
	if revoked.Code != 200 {
		t.Fatalf("private revoke = %d %s", revoked.Code, revoked.Body.String())
	}
	remaining, _, err := s.manager.UserHosts("alice", p.ID, p.Version, p.Revision, true, grantHash)
	if err != nil || slicesContains(remaining, "stream.example.org") {
		t.Fatalf("revoke left a personal approval: %v %v", remaining, err)
	}
	reused := approvalRequest(s, "/v1/manage", "alice", binding, true, body)
	if reused.Code != 409 {
		t.Fatalf("revoked candidate ticket reused: %d %s", reused.Code, reused.Body.String())
	}
}

func TestManualPermissionReplacementClearsPersonalApproval(t *testing.T) {
	s, p := approvalFixture(t, false)
	if err := s.manager.ApproveUserHost("alice", p.ID, p.Version, p.Revision, "entry", "stream.example.org", false, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := s.manager.Manage(context.Background(), obj{"action": "permissions", "id": p.ID, "mediaHosts": []string{"media.example.org"}}); err != nil {
		t.Fatal(err)
	}
	updated := s.manager.Snapshot()[p.ID]
	if updated.Revision == p.Revision || len(s.manager.state.Generations[p.ID][0].ScopedHosts) != 0 {
		t.Fatal("manual permission replacement restored or retained a personal approval")
	}
	if _, _, err := s.manager.UserHosts("alice", p.ID, p.Version, p.Revision, false, ""); err == nil {
		t.Fatal("old revision remained eligible after manual replacement")
	}
}

func TestVerifyApprovalHostChecksEveryDNSAnswerBeforeTLS(t *testing.T) {
	public := []net.IPAddr{
		{IP: net.ParseIP("93.184.216.34")},
		{IP: net.ParseIP("1.1.1.1")},
	}
	probes := 0
	err := verifyApprovalHostWithProbe(context.Background(), "stream.example.org",
		func(context.Context, string) ([]net.IPAddr, error) { return public, nil },
		func(_ context.Context, host string, ip net.IP) error {
			probes++
			if host != "stream.example.org" || !slicesContainsIP(public, ip) {
				t.Fatalf("TLS probe target = %q %v", host, ip)
			}
			return nil
		})
	if err != nil || probes != 1 {
		t.Fatalf("public DNS/TLS validation = %v, probes=%d", err, probes)
	}
	probes = 0
	mixed := append(public, net.IPAddr{IP: net.ParseIP("10.0.0.5")})
	err = verifyApprovalHostWithProbe(context.Background(), "stream.example.org",
		func(context.Context, string) ([]net.IPAddr, error) { return mixed, nil },
		func(context.Context, string, net.IP) error { probes++; return nil })
	if err == nil || probes != 0 {
		t.Fatalf("mixed public/private DNS was probed: err=%v probes=%d", err, probes)
	}
	if err := verifyApprovalHostWithProbe(context.Background(), "stream.example.org", func(context.Context, string) ([]net.IPAddr, error) { return public, nil }, func(context.Context, string, net.IP) error { return errors.New("TLS rejected") }); err == nil {
		t.Fatal("failed TLS verification accepted")
	}
}

func slicesContainsIP(values []net.IPAddr, want net.IP) bool {
	for _, value := range values {
		if value.IP.Equal(want) {
			return true
		}
	}
	return false
}

func slicesContains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
