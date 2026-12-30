package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"
)

type handle struct {
	user, provider, kind, id, parent string
	until                            time.Time
}
type approvalCandidate struct {
	user, provider, version, revision, kind, host string
	private                                       bool
	until                                         time.Time
}
type runner func(context.Context, string, []byte, string, string, map[string]any) (map[string]any, error)
type service struct {
	liveInstance       bool
	cache              *catalogCache
	segmentCandidates  map[string]map[string]bool
	candidates         map[string]map[string]bool
	approvalCandidates map[string]approvalCandidate
	manager            *pluginManager
	pool               *runtimePool
	lookupIP           ipLookup
	verifyApprovalHost func(context.Context, string) error
	live               atomic.Pointer[map[string]Provider]
	mutation           sync.Mutex
	savedMu            sync.Mutex
	savedRecent        map[string]savedDetailBinding
	binary, token      string
	providers          map[string]Provider
	slots              chan struct{}
	run                runner
	mu                 sync.Mutex
	handles            map[string]handle
	reverse            map[[5]string]string
	retired            map[string]time.Time
	order              [30000]string
	next               int
}

func newService(binary, token string, ps map[string]Provider) *service {
	s := &service{binary: binary, token: token, providers: ps, slots: make(chan struct{}, 2), lookupIP: net.DefaultResolver.LookupIPAddr, run: func(ctx context.Context, binary string, code []byte, id, method string, args obj) (obj, error) {
		return callRatedHost(ctx, binary, code, id, ps[id].Version, method, args, ps[id].Private)
	}, handles: make(map[string]handle), reverse: make(map[[5]string]string), retired: make(map[string]time.Time), approvalCandidates: make(map[string]approvalCandidate)}
	s.verifyApprovalHost = func(ctx context.Context, host string) error { return verifyApprovalHost(ctx, host, s.lookupIP) }
	return s
}
func (s *service) put(user, p, kind, id, parent string) string {
	if id == "" || len(id) > 8192 {
		return ""
	}
	var buf [18]byte
	rand.Read(buf[:])
	key := base64.RawURLEncoding.EncodeToString(buf[:])
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	// Reuse scoped display IDs across pages so a section preview can overlap page one.
	index := [5]string{user, p, kind, id, parent}
	if kind != "frame" {
		if k, ok := s.reverse[index]; ok && now.Before(s.handles[k].until) {
			return k
		}
	}
	// Bound memory and evict in insertion order even if all handles are still live.
	s.forgetLocked(s.order[s.next])
	if kind != "frame" {
		s.reverse[index] = key
	}
	s.order[s.next] = key
	s.next = (s.next + 1) % len(s.order)
	s.handles[key] = handle{user, p, kind, id, parent, now.Add(2 * time.Hour)}
	return key
}
func (s *service) get(key, user, p, kind, parent string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	h, ok := s.handles[key]
	if !ok || h.user != user || h.provider != p || h.kind != kind || h.parent != parent || !time.Now().Before(h.until) {
		return ""
	}
	return h.id
}

var grantBinding = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
var userID = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
var ops = map[string]string{"library": "", "reopen": "", "diagnose": "", "observe": "", "cover": "", "frame": "", "manage": "", "revoke": "", "section": "home.listSection", "providers": "", "health": "", "search": "search.search", "home": "home.getSections", "detail": "media.getDetail", "categories": "catalog.getCategories", "list": "catalog.list", "resolve": "media.resolvePlayback"}

type obj = map[string]any

func as(v any) obj     { x, _ := v.(obj); return x }
func arr(v any) []any  { x, _ := v.([]any); return x }
func str(v any) string { x, _ := v.(string); return x }
func display(v any, limit int) string {
	t := strings.Join(strings.Fields(str(v)), " ")
	if strings.Contains(t, "://") {
		return ""
	}
	if utf8.RuneCountInString(t) > limit {
		return string([]rune(t)[:limit])
	}
	return t
}
func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	failWith := func(status int, code string, fields obj) {
		w.WriteHeader(status)
		body := obj{"error": obj{"code": code, "message": "来源暂不可用"}}
		for key, value := range fields {
			body[key] = value
		}
		json.NewEncoder(w).Encode(body)
	}
	fail := func(status int, code string) { failWith(status, code, nil) }
	u := r.Header.Get("X-MyTV-User")
	if len(s.token) < 32 || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+s.token)) != 1 || !userID.MatchString(u) {
		fail(401, "unauthorized")
		return
	}
	op, found := strings.CutPrefix(r.URL.Path, "/v1/")
	method, ok := ops[op]
	if !ok || !found || r.Method != "POST" || r.URL.RawQuery != "" {
		fail(404, "not_found")
		return
	}
	if op == "diagnose" {
		s.diagnoseHTTP(w, r, fail)
		return
	}
	if op == "library" {
		s.libraryHTTP(w, r, fail)
		return
	}
	if op == "reopen" {
		s.reopenHTTP(w, r, fail)
		return
	}
	if op == "manage" {
		s.manageHTTP(w, r, fail)
		return
	}
	providers := s.activeProviders()
	v2 := r.Header.Get("X-MyTV-Catalog") == "2"
	var q map[string]string
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	if d.Decode(&q) != nil || q == nil || d.Decode(new(any)) != io.EOF {
		fail(400, "invalid_body")
		return
	}
	space, scoped := q["space"]
	binding := r.Header.Get("X-MyTV-Private-Binding")
	if scoped {
		if space != "private" || !grantBinding.MatchString(binding) || op == "health" {
			fail(403, "private_unavailable")
			return
		}
		delete(q, "space")
		u += "\x00" + binding
	} else if binding != "" {
		fail(400, "invalid_body")
		return
	}
	if scoped && op != "revoke" && s.isRetired(u) {
		fail(403, "private_unavailable")
		return
	}
	if op == "cover" {
		url := s.lookupCover(u, q["ticket"], scoped)
		if len(q) != 1 || url == "" {
			fail(404, "not_found")
			return
		}
		json.NewEncoder(w).Encode(s.coverReply(u, q["ticket"], url, scoped))
		return
	}
	if op == "observe" {
		if r.Header.Get("X-MyTV-Admin") != "1" {
			fail(403, "admin_required")
			return
		}
		if len(q) != 2 {
			fail(400, "invalid_observation")
			return
		}
		candidateTicket, accepted := s.recordSegmentCandidateForApproval(u, q["ticket"], q["host"], scoped, r.Header.Get("X-MyTV-Observe") == "1")
		if !accepted {
			fail(400, "invalid_observation")
			return
		}
		if candidateTicket != "" {
			json.NewEncoder(w).Encode(obj{"ok": true, "candidateTicket": candidateTicket, "host": q["host"], "kind": "segment"})
		} else {
			json.NewEncoder(w).Encode(obj{"ok": true})
		}
		return
	}
	if op == "frame" {
		if len(q) != 1 {
			fail(400, "invalid_body")
			return
		}
		hosts := s.frameHosts(u, q["ticket"], scoped)
		if len(hosts) == 0 {
			fail(400, "invalid_or_expired")
			return
		}
		json.NewEncoder(w).Encode(obj{"hosts": hosts})
		return
	}
	if method == "" {
		if len(q) != 0 {
			fail(400, "invalid_body")
			return
		}
		if op == "revoke" {
			if !scoped {
				fail(403, "private_unavailable")
				return
			}
			s.mutation.Lock()
			defer s.mutation.Unlock()
			s.retire(u)
			var revokeErr error
			if s.manager != nil {
				principal, _, _ := strings.Cut(u, "\x00")
				revokeErr = s.manager.RevokeUserHostGrants(principal, true, approvalGrantHash(u, true))
				if revokeErr == nil {
					providers := s.manager.Snapshot()
					s.live.Store(&providers)
				}
			}
			if s.pool != nil {
				s.pool.Revoke(u)
			}
			if revokeErr != nil {
				fail(500, "private_unavailable")
				return
			}
			json.NewEncoder(w).Encode(obj{"ok": true})
			return
		}
		if op == "health" {
			var body bytes.Buffer
			if err := json.NewEncoder(&body).Encode(obj{"ok": true, "version": "0.11.0"}); err == nil {
				if written, err := w.Write(body.Bytes()); err == nil && written == body.Len() {
					emitControlEgress(int64(written))
				}
			}
			return
		}
		list := []obj{}
		for _, p := range providers {
			if p.Private != scoped {
				continue
			}
			item := obj{"id": p.ID, "name": p.Name, "version": p.Version}
			if v2 && p.Methods != nil {
				methods := []string{}
				for _, m := range p.Methods {
					if allowedHostMethods[m] {
						methods = append(methods, m)
					}
				}
				item["methods"] = methods
			}
			list = append(list, item)
		}
		sort.Slice(list, func(i, j int) bool { return str(list[i]["id"]) < str(list[j]["id"]) })
		json.NewEncoder(w).Encode(obj{"providers": list})
		return
	}
	p, ok := providers[q["provider"]]
	if !ok || p.Private != scoped {
		fail(404, "source_unavailable")
		return
	}
	runtimeUser := u
	if p.Revision != "" {
		u += "\x00" + p.Revision
	}
	args := obj{}
	get := func(key, kind, parent string) string { return s.get(q[key], u, p.ID, kind, parent) }
	valid := len(q) == 1
	switch op {
	case "home", "categories", "search", "list", "section":
		args, valid = s.catalogArgs(u, p, op, q)
	case "detail":
		id := get("id", "media", "")
		valid = len(q) == 2 && id != ""
		args = obj{"id": id}
	case "resolve":
		mid := get("mediaId", "media", "")
		pl := get("playlistId", "playlist", q["mediaId"])
		ep := get("episodeId", "episode", q["playlistId"])
		reason, exists := q["reason"]
		if !exists {
			reason = "play"
		}
		valid = mid != "" && pl != "" && ep != "" && (reason == "play" || reason == "refresh") && ((len(q) == 4 && !exists) || (len(q) == 5 && exists))
		args = obj{"mediaId": mid, "playlistId": pl, "episodeId": ep, "reason": reason}
	}
	if !valid {
		fail(400, "invalid_or_expired")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 16*time.Second)
	defer cancel()
	raw, err := s.catalogCall(ctx, runtimeUser, p, method, args, r.Header.Get("X-MyTV-Refresh") == "1")
	if errors.Is(err, errCatalogBusy) {
		fail(429, "busy")
		return
	}

	if active, ok := s.activeProviders()[p.ID]; !ok || active.Revision != p.Revision || (scoped && s.isRetired(runtimeUser)) {
		fail(400, "invalid_or_expired")
		return
	}
	if err != nil {
		if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
			fail(504, "source_timeout")
			return
		}
		fail(502, "source_failed")
		return
	}
	var result obj
	if op == "resolve" {
		parent := ""
		if v2 && p.Managed && !p.Private {
			parent = p.RotatingParent
		}
		mediaHosts := cloneStrings(p.MediaHosts)
		userMedia, _ := s.userApprovedHosts(runtimeUser, p)
		mediaHosts = append(mediaHosts, userMedia...)
		result, err = selectDirect(ctx, raw, mediaHosts, parent, s.lookupIP)
	} else {
		if (v2 || op == "section") && op != "detail" {
			result = s.normalizeCatalog(u, p, op, q, raw)
		} else {
			result = s.normalizeProvider(u, p, op, q, raw)
		}
	}
	if err != nil || result == nil {
		code := "unsupported"
		if op == "resolve" {
			var host string
			code, host = mediaFailure(err)
			var candidateTicket string
			if code == "host_not_allowed" && pendingHost(p, host) {
				s.noteCandidate(p, host)
				if r.Header.Get("X-MyTV-Admin") == "1" && (r.Header.Get("X-MyTV-Observe") == "1" || p.Managed) {
					candidateTicket = s.addApprovalCandidate(runtimeUser, p, host, "entry")
				}
			}
			if !p.Private && code == "host_not_allowed" && pendingHost(p, host) {
				log.Printf("mytv_candidate %s %s %s", p.ID, p.Version, host)
			}
			if candidateTicket != "" {
				failWith(422, code, obj{"candidateTicket": candidateTicket, "host": host, "kind": "entry"})
				return
			}
		}
		fail(422, code)
		return
	}
	if active, ok := s.activeProviders()[p.ID]; !ok || active.Revision != p.Revision || (scoped && s.isRetired(runtimeUser)) {
		fail(400, "invalid_or_expired")
		return
	}
	if v2 && op == "detail" && !scoped && s.manager != nil {
		s.rememberDetail(runtimeUser, p, q["id"], str(args["id"]), result)
		result["libraryKey"] = s.libraryKey(runtimeUser, p, str(args["id"]))
	}
	if v2 && op == "resolve" {
		_, host, ok := parseSafeMediaURL(str(result["url"]))
		if !ok {
			fail(422, "unsupported")
			return
		}
		userMedia, userSegments := s.userApprovedHosts(runtimeUser, p)
		if p.Managed || (s.liveInstance && s.manager != nil) || len(userMedia) > 0 || len(userSegments) > 0 {
			result["frameTicket"] = s.issueFrameFor(runtimeUser, p, host)
		}
		if p.Revision != "" && r.Header.Get("X-MyTV-Observe") == "1" && p.RotatingParent == "" {
			result["observationTicket"] = s.put(runtimeUser, p.ID, "observe", p.Revision, host)
		}
	}
	data, err := json.Marshal(result)
	if err != nil || len(data) > 256*1024 {
		fail(502, "invalid_result")
		return
	}
	w.Write(data)
}
func main() {
	if len(os.Args) == 6 && os.Args[1] == "--stage-rotation" {
		if err := stageRotation(os.Args[2], os.Args[3], os.Args[4], os.Args[5]); err != nil {
			log.Fatal(err)
		}
		return
	}
	if len(os.Args) == 5 && os.Args[1] == "--stage-library" {
		if os.Geteuid() == 0 {
			log.Fatal("use an isolated non-root staging account")
		}
		if err := stageLibrary(os.Args[2], os.Args[3], os.Args[4]); err != nil {
			log.Fatal(err)
		}
		return
	}
	if len(os.Args) == 3 && (os.Args[1] == "--review" || os.Args[1] == "--check" || os.Args[1] == "--inventory") {
		ps, err := loadRegistry(os.Args[2])
		if err != nil {
			log.Fatal("registry rejected: ", err)
		}
		if os.Args[1] == "--review" {
			if err := reviewHosts(ps, os.Stdin, os.Stdout); err != nil {
				log.Fatal(err)
			}
			return
		}
		if os.Args[1] == "--inventory" {
			report, e := inventory(ps)
			if e != nil {
				log.Fatal(e)
			}
			fmt.Print(report)
			return
		}
		log.Printf("registry verified: %d active sources", len(ps))
		return
	}
	if len(os.Args) != 3 || len(os.Getenv("HGHUB_TOKEN")) < 32 || os.Geteuid() == 0 {
		log.Fatal("usage: non-root hghub HOST REGISTRY with HGHUB_TOKEN (>=32 bytes)")
	}
	root := os.Getenv("HGHUB_STATE_DIR")
	liveInstance := false
	addr := "127.0.0.1:17896"
	switch os.Getenv("HGHUB_INSTANCE") {
	case "", "beta":
	case "live":
		if root == "" || filepath.Base(root) != "mytv-hghub-live" {
			log.Fatal("live requires isolated state")
		}
		liveInstance = true
		addr = "127.0.0.1:17897"
	default:
		log.Fatal("invalid instance")
	}
	var ps map[string]Provider
	var err error
	if root != "" && !filepath.IsAbs(root) {
		log.Fatal("HGHUB_STATE_DIR must be absolute")
	}
	if _, statErr := os.Stat(filepath.Join(root, managerStateName)); root == "" || os.IsNotExist(statErr) {
		ps, err = loadRegistry(os.Args[2])
	} else if statErr != nil {
		log.Fatal("cannot inspect state")
	}
	if err != nil {
		log.Fatal("registry rejected: ", err)
	}
	if info, err := os.Stat(os.Args[1]); err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 || !strings.HasPrefix(os.Args[1], "/") {
		log.Fatal("host must be an executable absolute path")
	}
	if runtime.GOOS == "linux" {
		if err := protectProcess(); err != nil {
			log.Fatal("cannot restrict process dumps")
		}
	}
	s := newService(os.Args[1], os.Getenv("HGHUB_TOKEN"), ps)
	s.liveInstance = liveInstance
	os.Unsetenv("HGHUB_TOKEN")
	if root != "" {
		if err := s.startManaged(root); err != nil {
			log.Fatal("cannot start managed catalog: ", err)
		}
		defer s.pool.Close()
		s.cache, err = newCatalogCache(filepath.Join(root, "cache"))
		if err != nil {
			log.Print("cache unavailable; serving uncached")
		} else {
			defer s.cache.close()
		}
	}
	server := http.Server{Addr: addr, Handler: s, ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 6 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer cancel()
	go func() { <-ctx.Done(); server.Close() }()
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
