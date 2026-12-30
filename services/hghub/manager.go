package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

const managerStateName = "plugins.json"

const (
	managerMaxGenerations  = 2
	managerMaxProviders    = 256
	managerMaxCodeBytes    = 32 << 20
	managerMaxScopedGrants = 4096
)

type pluginManager struct {
	mu     sync.RWMutex
	root   string
	binary string
	state  managerState
}

type managerState struct {
	Generations map[string][]managerGeneration `json:"generations"`
}

type managerGeneration struct {
	RotatingParent string            `json:"rotatingParent,omitempty"`
	SourceID       string            `json:"sourceId,omitempty"`
	Grade          string            `json:"grade,omitempty"`
	Repositories   []string          `json:"repositories,omitempty"`
	Capabilities   []string          `json:"capabilities,omitempty"`
	Pending        bool              `json:"pending,omitempty"`
	Origin         string            `json:"origin,omitempty"`
	Managed        bool              `json:"managed"`
	SegmentHosts   []string          `json:"segmentHosts,omitempty"`
	ID             string            `json:"id"`
	Name           string            `json:"name"`
	Version        string            `json:"version"`
	Revision       string            `json:"revision"`
	Methods        []string          `json:"methods"`
	Code           []byte            `json:"code"`
	SHA256         string            `json:"sha256"`
	MediaHosts     []string          `json:"mediaHosts"`
	ScopedHosts    []scopedHostGrant `json:"scopedHosts,omitempty"`
	Private        bool              `json:"private"`
	AuthorMature   bool              `json:"authorMature"`
	Enabled        bool              `json:"enabled"`
}

type scopedHostGrant struct {
	User      string `json:"user"`
	Kind      string `json:"kind"`
	Host      string `json:"host"`
	GrantHash string `json:"grantHash,omitempty"`
	Private   bool   `json:"private"`
}

// openManager opens the local generation store. A missing store is migrated
// from the currently active seed providers exactly once.
func openManager(root, binary string, seed map[string]Provider) (*pluginManager, error) {
	if strings.TrimSpace(root) == "" || strings.TrimSpace(binary) == "" {
		return nil, errors.New("plugin manager configuration is invalid")
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, fmt.Errorf("create manager root: %w", err)
	}
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() {
		return nil, errors.New("manager root is not a directory")
	}
	m := &pluginManager{root: root, binary: binary, state: managerState{Generations: map[string][]managerGeneration{}}}
	path := filepath.Join(root, managerStateName)
	if file, e := os.Lstat(path); e == nil && (!file.Mode().IsRegular() || file.Size() > 64<<20) {
		return nil, errors.New("invalid catalog file")
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		for id, provider := range seed {
			if provider.ID == "" {
				provider.ID = id
			}
			if provider.ID != id || provider.Version == "" || len(provider.Code) == 0 {
				return nil, fmt.Errorf("invalid seed provider %q", id)
			}
			digest := sha256.Sum256(provider.Code)
			revision, err := newManagerRevision()
			if err != nil {
				return nil, err
			}
			methods := cloneStrings(provider.Methods)
			m.state.Generations[id] = []managerGeneration{{
				ID: id, Name: provider.Name, Version: provider.Version, Revision: revision,
				Methods: methods, Code: cloneBytes(provider.Code), SHA256: hex.EncodeToString(digest[:]),
				MediaHosts: cloneStrings(provider.MediaHosts), Private: provider.Private,
				AuthorMature: provider.Private, Enabled: true,
			}}
		}
		if err := m.persistLocked(); err != nil {
			return nil, err
		}
		return m, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read manager state: %w", err)
	}
	var state managerState
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&state); err != nil {
		return nil, fmt.Errorf("decode manager state: %w", err)
	}
	if dec.Decode(new(any)) != io.EOF {
		return nil, errors.New("invalid catalog trailer")
	}
	if state.Generations == nil {
		state.Generations = map[string][]managerGeneration{}
	}
	if err := validateManagerState(state); err != nil {
		return nil, err
	}
	m.state = state
	return m, nil
}

// Snapshot returns only enabled providers and deep-copies all mutable fields.
func (m *pluginManager) Snapshot() map[string]Provider {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.snapshotLocked(true)
}

// All returns the effective generation for every installed provider,
// including providers that are currently disabled.
func (m *pluginManager) All() map[string]Provider {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.snapshotLocked(false)
}

func (m *pluginManager) snapshotLocked(enabledOnly bool) map[string]Provider {
	out := make(map[string]Provider, len(m.state.Generations))
	for id, generations := range m.state.Generations {
		index := effectiveGeneration(generations)
		if index < 0 || (enabledOnly && !generations[index].Enabled) {
			continue
		}
		out[id] = generationProvider(generations[index])
	}
	return out
}

// Manage performs one plugin-management operation.
func (m *pluginManager) Manage(ctx context.Context, req obj) (obj, error) {
	if ctx == nil || req == nil {
		return nil, errors.New("invalid manager request")
	}
	action := str(req["action"])
	switch action {
	case "list":
		return m.list(), nil
	case "preview":
		code, ok := req["code"].(string)
		if !ok {
			return nil, errors.New("preview requires code")
		}
		meta, err := m.verify(ctx, []byte(code), true, false)
		if err != nil {
			return nil, err
		}
		if requestedID := str(req["id"]); requestedID != "" && requestedID != meta.ID {
			return nil, errors.New("provider id does not match plugin metadata")
		}
		return obj{"id": meta.ID, "name": meta.Name, "version": meta.Version, "mature": meta.Mature, "sha256": meta.SHA256}, nil
	case "install":
		return m.install(ctx, req)
	case "enable", "disable", "rollback", "remove", "permissions":
		id := str(req["id"])
		if !providerIDPattern.MatchString(id) {
			return nil, errors.New("invalid provider id")
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		if _, ok := m.state.Generations[id]; !ok {
			return nil, errors.New("provider not found")
		}
		previous := cloneManagerState(m.state)
		switch action {
		case "permissions":
			if err := m.setPermissionsLocked(id, req); err != nil {
				return nil, err
			}
		case "enable":
			versions := m.state.Generations[id]
			row := &versions[effectiveGeneration(versions)]
			if row.Pending {
				check, err := m.verify(ctx, row.Code, false, false)
				if err != nil || check.ID != row.nativeID() || check.Version != row.Version || check.Mature != row.AuthorMature {
					return nil, errors.New("plugin initialization failed")
				}
				row.Methods = check.Methods
				row.Pending = false
			}
			if err := m.setEnabledLocked(id, true); err != nil {
				return nil, err
			}
		case "disable":
			if err := m.setEnabledLocked(id, false); err != nil {
				return nil, err
			}
		case "rollback":
			if err := m.rollbackLocked(id); err != nil {
				return nil, err
			}
		case "remove":
			delete(m.state.Generations, id)
		}
		if err := m.persistLocked(); err != nil {
			m.state = previous
			return nil, err
		}
		return obj{"ok": true}, nil
	default:
		return nil, errors.New("unsupported manager action")
	}
}

type verifiedPlugin struct {
	ID, Name, Version, SHA256 string
	Mature                    bool
	Methods                   []string
}

func (m *pluginManager) install(ctx context.Context, req obj) (obj, error) {
	codeText, ok := req["code"].(string)
	if !ok || codeText == "" {
		return nil, errors.New("install requires code")
	}
	wantSHA, ok := req["sha256"].(string)
	if !ok || !validSHA256(wantSHA) {
		return nil, errors.New("install requires sha256")
	}
	digest := sha256.Sum256([]byte(codeText))
	gotSHA := hex.EncodeToString(digest[:])
	if !strings.EqualFold(wantSHA, gotSHA) {
		return nil, errors.New("code sha256 mismatch")
	}
	rating := str(req["rating"])
	if rating != "normal" && rating != "adult" {
		return nil, errors.New("rating must be normal or adult")
	}
	hosts, err := requestHosts(req["mediaHosts"])
	if err != nil {
		return nil, err
	}
	origin := str(req["origin"])
	if origin != "" {
		u, e := url.Parse(origin)
		if e != nil || len(origin) > 2048 || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Port() != "" {
			return nil, errors.New("invalid subscription address")
		}
	}
	var segments []string
	if values, exists := req["segmentHosts"]; exists && len(catalogArray(values)) > 0 {
		segments, err = requestHosts(values)
		if err != nil {
			return nil, err
		}
	}
	if len(hosts) == 0 && len(segments) > 0 || len(hosts)+len(segments) > 32 {
		return nil, errors.New("too many playback hosts")
	}
	for _, h := range segments {
		for _, root := range hosts {
			if h == root {
				return nil, errors.New("duplicate host")
			}
		}
	}
	meta, err := m.verify(ctx, []byte(codeText), false, true)
	if err != nil {
		return nil, err
	}
	if meta.Mature && rating == "normal" {
		return nil, errors.New("mature source cannot be rated normal")
	}
	if rating == "adult" && !meta.Mature {
		return nil, errors.New("adult rating requires mature source")
	}
	if requestedID := str(req["id"]); requestedID != "" && requestedID != meta.ID {
		return nil, errors.New("provider id does not match plugin metadata")
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	generations := m.state.Generations[meta.ID]
	wasEnabled := false
	for _, generation := range generations {
		if generation.Private != (rating == "adult") {
			return nil, errors.New("provider private rating cannot be changed")
		}
		wasEnabled = wasEnabled || generation.Enabled
	}
	revision, err := newManagerRevision()
	if err != nil {
		return nil, err
	}
	previous := cloneManagerState(m.state)
	for i := range generations {
		generations[i].Enabled = false
	}
	generation := managerGeneration{
		Origin: origin, Managed: true, SegmentHosts: segments, ID: meta.ID, Name: meta.Name, Version: meta.Version, Revision: revision,
		Methods: cloneStrings(meta.Methods), Code: cloneBytes([]byte(codeText)), SHA256: gotSHA,
		MediaHosts: cloneStrings(hosts), Private: rating == "adult", AuthorMature: meta.Mature,
		Enabled: wasEnabled,
	}
	m.state.Generations[meta.ID] = append(generations, generation)
	if len(m.state.Generations[meta.ID]) > managerMaxGenerations {
		generations = m.state.Generations[meta.ID]
		m.state.Generations[meta.ID] = generations[len(generations)-managerMaxGenerations:]
	}
	if err := m.persistLocked(); err != nil {
		m.state = previous
		return nil, err
	}
	return obj{"ok": true}, nil
}

func (m *pluginManager) verify(ctx context.Context, code []byte, installOnly, checkUpdate bool) (verifiedPlugin, error) {
	if len(code) == 0 || len(code) > hostMaxSource || strings.TrimSpace(m.binary) == "" {
		return verifiedPlugin{}, errors.New("invalid plugin code")
	}
	emitUnknownEgress()
	root, err := os.MkdirTemp(m.root, ".verify-")
	if err != nil {
		return verifiedPlugin{}, errors.New("host unavailable")
	}
	defer os.RemoveAll(root)
	callCtx, cancel := context.WithTimeout(ctx, hostTimeout)
	defer cancel()
	cmd := exec.CommandContext(callCtx, m.binary, root)
	cmd.Env = []string{"HOME=" + root, "PATH=/usr/bin:/bin", "TMPDIR=" + root}
	cmd.Stderr = io.Discard
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return verifiedPlugin{}, errors.New("host unavailable")
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return verifiedPlugin{}, errors.New("host unavailable")
	}
	if err := cmd.Start(); err != nil {
		return verifiedPlugin{}, errors.New("host unavailable")
	}
	defer func() {
		_ = stdin.Close()
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	}()
	reader := bufio.NewReaderSize(stdout, 4096)
	ready, err := readHostJSON(callCtx, reader)
	if err != nil || ready["ready"] != true {
		return verifiedPlugin{}, errors.New("host protocol error")
	}
	if err := writeHostRequest(stdin, 1, "import", map[string]any{"code": string(code), "installOnly": installOnly, "requestId": "1"}); err != nil {
		return verifiedPlugin{}, errors.New("host protocol error")
	}
	response, err := readHostJSON(callCtx, reader)
	if err != nil || response["id"] != float64(1) || response["ok"] != true {
		return verifiedPlugin{}, errors.New("plugin import rejected")
	}
	value, ok := response["value"]
	if !ok {
		return verifiedPlugin{}, errors.New("plugin import rejected")
	}
	imported, ok := value.(map[string]any)
	status := str(imported["status"])
	if !ok || (status != "ready" && !(installOnly && status == "disabled")) {
		return verifiedPlugin{}, errors.New("plugin import rejected")
	}
	meta, ok := imported["meta"].(map[string]any)
	if !ok || meta["kind"] != "source" {
		return verifiedPlugin{}, errors.New("plugin is not a source")
	}
	id, name, version := str(meta["id"]), str(meta["name"]), str(meta["version"])
	if !providerIDPattern.MatchString(id) || strings.TrimSpace(name) == "" || utf8.RuneCountInString(name) > 120 || display(name, 120) != name || len(version) > 40 {
		return verifiedPlugin{}, errors.New("plugin metadata is invalid")
	}
	if _, err := parseVersion(version); err != nil {
		return verifiedPlugin{}, err
	}
	mature, ok := meta["mature"].(bool)
	if !ok {
		return verifiedPlugin{}, errors.New("plugin mature metadata is missing")
	}
	methods := extractMethods(imported, meta)
	if !installOnly {
		usable := false
		for _, method := range methods {
			if method == "search.search" || method == "home.getSections" || method == "catalog.list" {
				usable = true
			}
		}
		if !usable || len(methods) > 64 {
			return verifiedPlugin{}, errors.New("plugin has no supported catalog entry")
		}
	}
	// An enabled update must pass a read in the candidate sandbox before publication.
	if checkUpdate {
		m.mu.RLock()
		versions := m.state.Generations[id]
		current := effectiveGeneration(versions)
		live := current >= 0 && versions[current].Enabled
		m.mu.RUnlock()
		if live {
			method := "search.search"
			args := obj{"query": "test", "limit": 1}
			for _, name := range methods {
				if name == "home.getSections" {
					method = name
					args = obj{"limit": 1}
					break
				}
				if name == "catalog.getCategories" {
					method = name
					args = obj{}
				}
			}
			if err := writeHostRequest(stdin, 2, "call", obj{"id": id, "method": method, "args": args, "requestId": "2"}); err != nil {
				return verifiedPlugin{}, errors.New("candidate check failed")
			}
			raw, err := readHostResponse(callCtx, reader, 2)
			if err != nil || raw == nil {
				return verifiedPlugin{}, errors.New("candidate check failed")
			}
		}
	}
	digest := sha256.Sum256(code)
	return verifiedPlugin{ID: id, Name: name, Version: version, SHA256: hex.EncodeToString(digest[:]), Mature: mature, Methods: methods}, nil
}

func extractMethods(imported, meta map[string]any) []string {
	for _, source := range []map[string]any{imported, meta} {
		if values, ok := source["methods"].([]any); ok {
			out := make([]string, 0, len(values))
			seen := map[string]bool{}
			for _, value := range values {
				method := str(value)
				if method != "" && !seen[method] {
					seen[method] = true
					out = append(out, method)
				}
			}
			return out
		}
	}
	return nil
}

func requestHosts(value any) ([]string, error) {
	switch values := value.(type) {
	case []string:
		if len(values) == 0 {
			return []string{}, nil
		}
		return validateMediaHosts(values)
	case []any:
		if len(values) == 0 {
			return []string{}, nil
		}
		hosts := make([]string, 0, len(values))
		for _, value := range values {
			host, ok := value.(string)
			if !ok {
				return nil, errors.New("mediaHosts must be strings")
			}
			hosts = append(hosts, host)
		}
		return validateMediaHosts(hosts)
	default:
		return nil, errors.New("mediaHosts must be an array")
	}
}

func (m *pluginManager) list() obj {
	m.mu.RLock()
	defer m.mu.RUnlock()
	ids := make([]string, 0, len(m.state.Generations))
	for id := range m.state.Generations {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	plugins := make([]obj, 0, len(ids))
	for _, id := range ids {
		generations := m.state.Generations[id]
		index := effectiveGeneration(generations)
		if index < 0 {
			continue
		}
		p := generations[index]
		plugins = append(plugins, obj{"id": p.ID, "sourceId": p.nativeID(), "grade": p.grade(), "digest": p.SHA256, "repositories": append([]string{}, p.Repositories...), "capabilities": append([]string{}, p.Capabilities...), "pending": p.Pending, "name": p.Name, "version": p.Version, "enabled": p.Enabled,
			"private": p.Private, "revision": p.Revision, "methods": cloneStrings(p.Methods),
			"origin": p.Origin, "segmentHosts": append([]string{}, p.SegmentHosts...), "mediaHosts": append([]string{}, p.MediaHosts...), "canRollback": len(generations) > 1})
		if p.RotatingParent != "" {
			plugins[len(plugins)-1]["rotatingParent"] = p.RotatingParent
		}
	}
	return obj{"plugins": plugins}
}

func (m *pluginManager) setEnabledLocked(id string, enabled bool) error {
	generations := m.state.Generations[id]
	revision, err := newManagerRevision()
	if err != nil {
		return err
	}
	if enabled {
		index := effectiveGeneration(generations)
		for i := range generations {
			generations[i].Enabled = i == index
			if i == index {
				generations[i].Revision = revision
				generations[i].ScopedHosts = nil
			}
		}
	} else {
		for i := range generations {
			generations[i].Enabled = false
		}
		index := effectiveGeneration(generations)
		if index >= 0 {
			generations[index].Revision = revision
			generations[index].ScopedHosts = nil
		}
	}
	m.state.Generations[id] = generations
	return nil
}

func (m *pluginManager) rollbackLocked(id string) error {
	generations := m.state.Generations[id]
	current := effectiveGeneration(generations)
	if current < 1 {
		return errors.New("no rollback generation")
	}
	revision, err := newManagerRevision()
	if err != nil {
		return err
	}
	oldCurrent := generations[current]
	newCurrent := generations[current-1]
	newCurrent.Enabled = oldCurrent.Enabled
	newCurrent.Revision = revision
	newCurrent.ScopedHosts = nil
	oldCurrent.Enabled = false
	m.state.Generations[id] = []managerGeneration{oldCurrent, newCurrent}
	return nil
}

func effectiveGeneration(generations []managerGeneration) int {
	for i := len(generations) - 1; i >= 0; i-- {
		if generations[i].Enabled {
			return i
		}
	}
	if len(generations) == 0 {
		return -1
	}
	return len(generations) - 1
}

func generationProvider(g managerGeneration) Provider {
	return Provider{RotatingParent: g.RotatingParent, SourceID: g.nativeID(), Unclassified: g.Grade == "missing", Managed: g.Managed, SegmentHosts: cloneStrings(g.SegmentHosts), Revision: g.Revision, Methods: cloneStrings(g.Methods), Private: g.Private,
		ID: g.ID, Name: g.Name, Version: g.Version, Code: cloneBytes(g.Code), MediaHosts: cloneStrings(g.MediaHosts)}
}

func validateManagerState(state managerState) error {
	if len(state.Generations) > managerMaxProviders {
		return errors.New("manager has too many providers")
	}
	totalBytes := 0
	totalScopedGrants := 0
	for id, generations := range state.Generations {
		if !providerIDPattern.MatchString(id) || len(generations) == 0 || len(generations) > managerMaxGenerations {
			return errors.New("invalid manager state")
		}
		enabled := 0
		for _, generation := range generations {
			if generation.RotatingParent != "" && !generation.validRotation() {
				return errors.New("invalid rotation approval")
			}
			if generation.Revision == "" || generation.Private != generations[0].Private || !generation.validGrade() || generation.ID != id || generation.Version == "" || len(generation.Code) == 0 || !validSHA256(generation.SHA256) {
				return errors.New("invalid manager generation")
			}
			if _, err := validateMediaHosts(generation.MediaHosts); len(generation.MediaHosts) > 0 && err != nil {
				return err
			}
			if len(generation.SegmentHosts) > 0 {
				if _, err := validateMediaHosts(generation.SegmentHosts); err != nil {
					return err
				}
			}
			if len(generation.ScopedHosts) > managerMaxScopedGrants {
				return errors.New("too many scoped playback grants")
			}
			totalScopedGrants += len(generation.ScopedHosts)
			if totalScopedGrants > managerMaxScopedGrants {
				return errors.New("too many scoped playback grants")
			}
			perUser := map[string]int{}
			seenScoped := map[string]bool{}
			for _, grant := range generation.ScopedHosts {
				key := grant.User + "\x00" + grant.GrantHash + "\x00" + grant.Kind + "\x00" + grant.Host
				if !userID.MatchString(grant.User) || grant.Private != generation.Private ||
					(grant.Private && !validSHA256(grant.GrantHash)) || (!grant.Private && grant.GrantHash != "") ||
					(grant.Kind != "entry" && grant.Kind != "segment") || !pendingHost(Provider{}, grant.Host) || seenScoped[key] {
					return errors.New("invalid scoped playback grant")
				}
				seenScoped[key] = true
				perUser[grant.User]++
				if perUser[grant.User] > 32 {
					return errors.New("too many scoped playback grants for user")
				}
			}
			digest := sha256.Sum256(generation.Code)
			totalBytes += len(generation.Code)
			if totalBytes > managerMaxCodeBytes {
				return errors.New("manager code exceeds limit")
			}
			if !strings.EqualFold(generation.SHA256, hex.EncodeToString(digest[:])) {
				return fmt.Errorf("manager digest mismatch for %q", id)
			}
			if generation.Enabled {
				enabled++
			}
			if _, err := parseVersion(generation.Version); err != nil {
				return err
			}
		}
		if enabled > 1 {
			return fmt.Errorf("multiple enabled generations for %q", id)
		}
	}
	return nil
}

func (m *pluginManager) persistLocked() error {
	if err := validateManagerState(m.state); err != nil {
		return err
	}
	data, err := json.MarshalIndent(m.state, "", "  ")
	if err != nil {
		return fmt.Errorf("encode manager state: %w", err)
	}
	tmp, err := os.CreateTemp(m.root, ".plugins-*.tmp")
	if err != nil {
		return fmt.Errorf("create manager state temp: %w", err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod manager state: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write manager state: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync manager state: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close manager state: %w", err)
	}
	if err := os.Rename(tmpName, filepath.Join(m.root, managerStateName)); err != nil {
		return fmt.Errorf("replace manager state: %w", err)
	}
	dir, err := os.Open(m.root)
	if err == nil {
		err = dir.Sync()
		_ = dir.Close()
	}
	if err != nil {
		// Rename already committed the state. Do not roll memory back to an older generation.
		log.Print("catalog directory sync failed after atomic replacement")
	}
	return nil
}

func cloneBytes(value []byte) []byte {
	return append([]byte(nil), value...)
}

func cloneStrings(value []string) []string {
	return append([]string(nil), value...)
}

func cloneManagerState(state managerState) managerState {
	clone := managerState{Generations: make(map[string][]managerGeneration, len(state.Generations))}
	for id, generations := range state.Generations {
		items := make([]managerGeneration, len(generations))
		for i, generation := range generations {
			generation.Methods = cloneStrings(generation.Methods)
			generation.Code = cloneBytes(generation.Code)
			generation.MediaHosts = cloneStrings(generation.MediaHosts)
			generation.ScopedHosts = append([]scopedHostGrant(nil), generation.ScopedHosts...)
			items[i] = generation
		}
		clone.Generations[id] = items
	}
	return clone
}

func newManagerRevision() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", errors.New("generate provider revision")
	}
	return hex.EncodeToString(raw[:]), nil
}
