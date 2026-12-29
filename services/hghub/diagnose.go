package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

const diagnoseBudget = 12 * time.Second

var diagnoseSlot = make(chan struct{}, 1)

type diagnoseStep struct {
	Stage string `json:"stage"`
	MS    int64  `json:"ms"`
}

type diagnoseReply struct {
	Stage      string         `json:"stage"`
	Code       string         `json:"code"`
	ElapsedMS  int64          `json:"elapsedMs"`
	Items      int            `json:"items"`
	Playlists  int            `json:"playlists"`
	Steps      []diagnoseStep `json:"steps"`
	Candidates []string       `json:"candidates"`
}

func (s *service) diagnoseHTTP(w http.ResponseWriter, r *http.Request, fail func(int, string)) {
	if r.Header.Get("X-MyTV-Admin") != "1" {
		fail(http.StatusForbidden, "admin_required")
		return
	}
	var q obj
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	if d.Decode(&q) != nil || q == nil || d.Decode(new(any)) != io.EOF {
		fail(http.StatusBadRequest, "invalid_body")
		return
	}
	for key := range q {
		if key != "id" && key != "revision" && key != "space" {
			fail(http.StatusBadRequest, "invalid_body")
			return
		}
	}
	id, revision := str(q["id"]), str(q["revision"])
	if !providerIDPattern.MatchString(id) {
		fail(http.StatusBadRequest, "invalid_body")
		return
	}
	value, ok := q["revision"].(string)
	if !ok || value != revision || len(revision) > 128 {
		fail(http.StatusBadRequest, "invalid_body")
		return
	}
	space, scoped := q["space"]
	binding := r.Header.Get("X-MyTV-Private-Binding")
	if scoped {
		if space != "private" || !grantBinding.MatchString(binding) || binding == "" {
			fail(http.StatusForbidden, "private_unavailable")
			return
		}
	} else if binding != "" {
		fail(http.StatusForbidden, "private_unavailable")
		return
	}

	providers := s.activeProviders()
	p, ok := providers[id]
	if !ok || p.Private != scoped {
		fail(http.StatusNotFound, "source_unavailable")
		return
	}
	user := r.Header.Get("X-MyTV-User")
	runtimeUser := user
	if scoped {
		runtimeUser += "\x00" + binding
	}
	diagnoseUser := runtimeUser + "\x00diag"
	if s.isRetired(runtimeUser) {
		fail(http.StatusForbidden, "private_unavailable")
		return
	}
	if p.Revision != revision {
		diagnoseWrite(w, diagnoseReply{Stage: "home", Code: "stale", Steps: []diagnoseStep{}, Candidates: s.candidateHosts(p.Revision)})
		return
	}

	select {
	case diagnoseSlot <- struct{}{}:
		defer func() { <-diagnoseSlot }()
	default:
		diagnoseWrite(w, diagnoseReply{Stage: "home", Code: "busy", Steps: []diagnoseStep{}, Candidates: s.candidateHosts(p.Revision)})
		return
	}

	if s.pool != nil {
		defer s.pool.Revoke(diagnoseUser)
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(r.Context(), diagnoseBudget)
	defer cancel()
	reply := diagnoseReply{Stage: "home", Code: "source_failed", Steps: []diagnoseStep{}, Candidates: []string{}}
	addStep := func(stage string, since time.Time) {
		reply.Steps = append(reply.Steps, diagnoseStep{Stage: stage, MS: time.Since(since).Milliseconds()})
		reply.Stage = stage
	}
	finish := func(code string) {
		reply.Code = code
		reply.ElapsedMS = time.Since(started).Milliseconds()
		reply.Candidates = s.candidateHosts(p.Revision)
		diagnoseWrite(w, reply)
	}
	stale := func() bool {
		active, exists := s.activeProviders()[p.ID]
		return !exists || active.Revision != p.Revision || scoped && s.isRetired(runtimeUser)
	}
	call := func(method string, args obj) (obj, error) {
		if s.pool != nil {
			return s.pool.Call(ctx, diagnoseUser, p, method, args)
		}
		return s.run(ctx, s.binary, p.Code, p.ID, method, args)
	}

	legacyMethods := len(p.Methods) == 0
	hasHome := legacyMethods || diagnoseHasMethod(p, "home.getSections")
	hasCategories := legacyMethods || diagnoseHasMethod(p, "catalog.getCategories")
	hasList := legacyMethods || diagnoseHasMethod(p, "catalog.list")
	mediaID := ""
	stepStart := time.Now()
	if hasHome {
		stepStart = time.Now()
		home, homeErr := call("home.getSections", obj{"limit": 12})
		addStep("home", stepStart)
		if stale() {
			finish("stale")
			return
		}
		if homeErr == nil {
			mediaID, reply.Items = diagnoseHomeItems(home, scoped)
		} else if diagnoseErrorCode(ctx, homeErr, "source_failed") == "timeout" || !hasCategories || !hasList {
			finish(diagnoseErrorCode(ctx, homeErr, "source_failed"))
			return
		}
	} else if !hasCategories || !hasList {
		finish("no_home")
		return
	}
	if mediaID == "" {
		if !hasCategories || !hasList {
			finish("no_home")
			return
		}
		stepStart = time.Now()
		categories, categoryErr := call("catalog.getCategories", obj{})
		addStep("categories", stepStart)
		if stale() {
			finish("stale")
			return
		}
		if categoryErr != nil {
			finish(diagnoseErrorCode(ctx, categoryErr, "source_failed"))
			return
		}
		categoryID := diagnoseFirstID(categories, scoped)
		if categoryID == "" {
			finish("no_home")
			return
		}
		stepStart = time.Now()
		list, listErr := call("catalog.list", obj{"categoryId": categoryID, "limit": 30})
		addStep("list", stepStart)
		if stale() {
			finish("stale")
			return
		}
		if listErr != nil {
			finish(diagnoseErrorCode(ctx, listErr, "source_failed"))
			return
		}
		mediaID, reply.Items = diagnoseCatalogItems(list, scoped)
		if mediaID == "" {
			finish("empty")
			return
		}
	}

	stepStart = time.Now()
	detail, err := call("media.getDetail", obj{"id": mediaID})
	addStep("detail", stepStart)
	if stale() {
		finish("stale")
		return
	}
	if err != nil {
		finish(diagnoseErrorCode(ctx, err, "source_failed"))
		return
	}
	playlistID, episodeID, playlists := diagnoseFirstEpisode(detail, scoped)
	reply.Playlists = playlists
	if playlistID == "" || episodeID == "" {
		finish("empty")
		return
	}

	stepStart = time.Now()
	resolved, err := call("media.resolvePlayback", obj{"mediaId": mediaID, "playlistId": playlistID, "episodeId": episodeID, "reason": "play"})
	addStep("resolve", stepStart)
	if stale() {
		finish("stale")
		return
	}
	if err != nil {
		finish(diagnoseErrorCode(ctx, err, "source_failed"))
		return
	}
	parent := ""
	if r.Header.Get("X-MyTV-Catalog") == "2" && p.Managed && !p.Private {
		parent = p.RotatingParent
	}
	if _, err = selectDirect(ctx, diagnosePlayableStreams(resolved, scoped), p.MediaHosts, parent, net.DefaultResolver.LookupIPAddr); err != nil {
		code, host := mediaFailure(err)
		if code == "host_not_allowed" && host != "" {
			s.noteCandidate(p, host)
		}
		finish(code)
		return
	}
	if stale() {
		finish("stale")
		return
	}
	reply.Stage, reply.Code = "ready", "ok"
	reply.ElapsedMS = time.Since(started).Milliseconds()
	reply.Candidates = s.candidateHosts(p.Revision)
	diagnoseWrite(w, reply)
}

func diagnoseWrite(w http.ResponseWriter, reply diagnoseReply) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(reply)
}

func diagnoseErrorCode(ctx context.Context, err error, fallback string) string {
	if ctx.Err() != nil {
		return "timeout"
	}
	message := strings.ToLower(err.Error())
	if strings.Contains(message, "busy") {
		return "busy"
	}
	if strings.Contains(message, "method not allowed") || strings.Contains(message, "not supported") || strings.Contains(message, "not eligible") {
		return "unsupported"
	}
	return fallback
}

func diagnoseHasMethod(p Provider, method string) bool {
	for _, available := range p.Methods {
		if available == method {
			return true
		}
	}
	return false
}

func diagnoseUsableItem(value any, private bool) (string, bool) {
	item := as(value)
	if item == nil || item["locked"] == true || !private && item["mature"] == true {
		return "", false
	}
	id := str(item["id"])
	return id, id != ""
}

func diagnoseItems(values []any, private bool) (string, int) {
	first, count := "", 0
	for _, value := range values {
		if id, ok := diagnoseUsableItem(value, private); ok {
			if first == "" {
				first = id
			}
			count++
		}
	}
	return first, count
}

func diagnoseFirstID(raw obj, private bool) string {
	first, _ := diagnoseItems(catalogArray(raw["items"]), private)
	return first
}

func diagnoseCatalogItems(raw obj, private bool) (string, int) {
	return diagnoseItems(catalogArray(raw["items"]), private)
}

func diagnoseHomeItems(raw obj, private bool) (string, int) {
	if sections := catalogArray(raw["sections"]); len(sections) > 0 {
		first, count := "", 0
		for _, value := range sections {
			section := as(value)
			if section == nil || section["locked"] == true || !private && section["mature"] == true {
				continue
			}
			id, n := diagnoseItems(catalogArray(section["items"]), private)
			if first == "" {
				first = id
			}
			count += n
		}
		return first, count
	}
	values := catalogArray(raw["items"])
	if len(values) == 0 {
		return "", 0
	}
	if first := as(values[0]); first != nil && len(catalogArray(first["items"])) > 0 {
		result, count := "", 0
		for _, value := range values {
			section := as(value)
			if section == nil || section["locked"] == true || !private && section["mature"] == true {
				continue
			}
			id, n := diagnoseItems(catalogArray(section["items"]), private)
			if result == "" {
				result = id
			}
			count += n
		}
		return result, count
	}
	return diagnoseItems(values, private)
}

func diagnoseFirstEpisode(raw obj, private bool) (string, string, int) {
	playlists := catalogArray(raw["playlists"])
	count := 0
	firstPlaylist, firstEpisode := "", ""
	for _, value := range playlists {
		playlist := as(value)
		if playlist == nil || playlist["locked"] == true || !private && playlist["mature"] == true {
			continue
		}
		playlistID := str(playlist["id"])
		if playlistID == "" {
			continue
		}
		firstForPlaylist := ""
		for _, episodeValue := range catalogArray(playlist["episodes"]) {
			episode := as(episodeValue)
			if episode == nil || episode["locked"] == true || !private && episode["mature"] == true || str(episode["id"]) == "" {
				continue
			}
			if firstForPlaylist == "" {
				firstForPlaylist = str(episode["id"])
			}
		}
		if firstForPlaylist == "" {
			continue
		}
		count++
		if firstPlaylist == "" {
			firstPlaylist, firstEpisode = playlistID, firstForPlaylist
		}
	}
	return firstPlaylist, firstEpisode, count
}

func diagnosePlayableStreams(raw obj, private bool) obj {
	streams := []any{}
	for _, value := range arr(raw["streams"]) {
		stream := as(value)
		if stream == nil || stream["locked"] == true || !private && stream["mature"] == true {
			continue
		}
		streams = append(streams, stream)
	}
	return obj{"streams": streams}
}
