package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
)

func (p Provider) nativeID() string {
	if p.SourceID != "" {
		return p.SourceID
	}
	return p.ID
}
func (g managerGeneration) nativeID() string {
	if g.SourceID != "" {
		return g.SourceID
	}
	return g.ID
}
func (g managerGeneration) grade() string {
	if g.Grade != "" {
		return g.Grade
	}
	if g.Private {
		return "adult"
	}
	return "normal"
}
func (g managerGeneration) validGrade() bool {
	if g.Pending && g.Enabled || !providerIDPattern.MatchString(g.nativeID()) {
		return false
	}
	switch g.grade() {
	case "normal":
		return !g.Private && !g.AuthorMature
	case "adult":
		return g.Private && g.AuthorMature
	case "missing":
		return g.Private && !g.AuthorMature
	}
	return false
}

func (s *service) noteCandidate(p Provider, host string) {
	if p.Revision == "" || !isSafePublicHostSyntax(host) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.candidates == nil {
		s.candidates = make(map[string]map[string]bool)
	}
	if s.candidates[p.Revision] == nil {
		s.candidates[p.Revision] = map[string]bool{}
	}
	if len(s.candidates[p.Revision]) < 12 {
		s.candidates[p.Revision][host] = true
	}
}
func (s *service) candidateHosts(rev string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	hosts := []string{}
	for v := range s.candidates[rev] {
		hosts = append(hosts, v)
	}
	slices.Sort(hosts)
	return hosts
}
func (m *pluginManager) setPermissionsLocked(id string, q obj) error {
	roots, err := requestHosts(q["mediaHosts"])
	if err != nil {
		return err
	}
	var segments []string
	if v, ok := q["segmentHosts"]; ok {
		segments, err = requestHosts(v)
		if err != nil {
			return err
		}
	}
	if err = validateLibraryHosts(roots, segments); err != nil {
		return err
	}
	rows := m.state.Generations[id]
	row := &rows[effectiveGeneration(rows)]
	rev, err := newManagerRevision()
	if err != nil {
		return err
	}
	row.Revision = rev
	row.RotatingParent = "" // Explicit replacement returns to exact-host mode.
	row.MediaHosts = roots
	row.SegmentHosts = segments
	row.ScopedHosts = nil
	row.Managed = true
	return nil
}

// ApproveUserHost appends one exact host to one user's scope without changing
// the provider revision, so that user's current playback handles remain valid.
func (m *pluginManager) ApproveUserHost(user, id, version, revision, kind, host string, private bool, grantHash string) error {
	if !userID.MatchString(user) || kind != "entry" && kind != "segment" || !pendingHost(Provider{}, host) ||
		(private && !validSHA256(grantHash)) || (!private && grantHash != "") {
		return errors.New("invalid playback candidate")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	rows := m.state.Generations[id]
	index := effectiveGeneration(rows)
	if index < 0 {
		return errors.New("provider unavailable")
	}
	row := &rows[index]
	if !row.Enabled || row.Version != version || row.Revision != revision || row.Private != private {
		return errors.New("provider changed")
	}
	for _, grant := range row.ScopedHosts {
		if grant.User == user && grant.Private == private && grant.GrantHash == grantHash && grant.Kind == kind && grant.Host == host {
			return nil
		}
	}
	count := 0
	for _, grant := range row.ScopedHosts {
		if grant.User == user {
			count++
		}
	}
	total := 0
	for _, generations := range m.state.Generations {
		for _, generation := range generations {
			total += len(generation.ScopedHosts)
		}
	}
	if count >= 32 || total >= managerMaxScopedGrants {
		return errors.New("too many scoped playback grants")
	}
	previous := append([]scopedHostGrant(nil), row.ScopedHosts...)
	row.ScopedHosts = append(row.ScopedHosts, scopedHostGrant{User: user, Private: private, GrantHash: grantHash, Kind: kind, Host: host})
	if err := m.persistLocked(); err != nil {
		row.ScopedHosts = previous
		return err
	}
	m.state.Generations[id] = rows
	return nil
}

func (m *pluginManager) UserHosts(user, id, version, revision string, private bool, grantHash string) ([]string, []string, error) {
	if !userID.MatchString(user) || (private && !validSHA256(grantHash)) || (!private && grantHash != "") {
		return nil, nil, errors.New("invalid user")
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	rows := m.state.Generations[id]
	index := effectiveGeneration(rows)
	if index < 0 {
		return nil, nil, errors.New("provider unavailable")
	}
	row := rows[index]
	if !row.Enabled || row.Version != version || row.Revision != revision || row.Private != private {
		return nil, nil, errors.New("provider changed")
	}
	media, segments := []string{}, []string{}
	for _, grant := range row.ScopedHosts {
		if grant.User != user || grant.Private != private || grant.GrantHash != grantHash {
			continue
		}
		if grant.Kind == "entry" {
			media = append(media, grant.Host)
		} else if grant.Kind == "segment" {
			segments = append(segments, grant.Host)
		}
	}
	return media, segments, nil
}

func (m *pluginManager) RevokeUserHostGrants(user string, private bool, grantHash string) error {
	if !userID.MatchString(user) || !private || !validSHA256(grantHash) {
		return errors.New("invalid private grant")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	previous := m.state
	updated := cloneManagerState(previous)
	changed := false
	for id, generations := range updated.Generations {
		for i := range generations {
			kept := generations[i].ScopedHosts[:0]
			for _, grant := range generations[i].ScopedHosts {
				if grant.User == user && grant.Private == private && grant.GrantHash == grantHash {
					changed = true
					continue
				}
				kept = append(kept, grant)
			}
			generations[i].ScopedHosts = kept
		}
		updated.Generations[id] = generations
	}
	if !changed {
		return nil
	}
	m.state = updated
	if err := m.persistLocked(); err != nil {
		m.state = previous
		return err
	}
	return nil
}
func validateLibraryHosts(roots, segments []string) error {
	if len(roots)+len(segments) > 32 || len(roots) == 0 && len(segments) > 0 {
		return errors.New("invalid playback policy")
	}
	seen := map[string]bool{}
	for _, h := range append(slices.Clone(roots), segments...) {
		if seen[h] || !isSafePublicHostSyntax(h) {
			return errors.New("invalid media hostname")
		}
		seen[h] = true
	}
	return nil
}

type libraryEntry struct {
	Code         string   `json:"code"`
	SHA256       string   `json:"sha256"`
	ID           string   `json:"id"`
	Version      string   `json:"version"`
	Grade        string   `json:"grade"`
	Repositories []string `json:"repositories"`
	Capabilities []string `json:"capabilities"`
}
type libraryPolicy struct {
	Roots    []string `json:"roots"`
	Segments []string `json:"segments"`
}
type libraryBundle struct {
	Entries  []libraryEntry           `json:"entries"`
	Approved map[string]libraryPolicy `json:"approved"`
}

func stageLibrary(binary, root, bundle string) error {
	if !filepath.IsAbs(binary) || !filepath.IsAbs(root) {
		return errors.New("use absolute paths")
	}
	if _, err := os.Stat(filepath.Join(root, managerStateName)); err != nil {
		return errors.New("staging requires an existing copied catalog")
	}
	f, err := os.Open(bundle)
	if err != nil {
		return err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, 48<<20))
	if err != nil || len(b) >= 48<<20 {
		return errors.New("bundle too large")
	}
	var input libraryBundle
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if d.Decode(&input) != nil || d.Decode(new(any)) != io.EOF || len(input.Entries) == 0 || len(input.Entries) > managerMaxProviders {
		return errors.New("invalid bundle")
	}
	m, err := openManager(root, binary, nil)
	if err != nil {
		return err
	}
	return m.mergeLibrary(input)
}

// Only operate on an offline copy. Publish one complete file, never mutate an active list.
func (m *pluginManager) mergeLibrary(input libraryBundle) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	staged := cloneManagerState(m.state)
	byHash := map[string]string{}
	for key, vs := range staged.Generations {
		byHash[vs[effectiveGeneration(vs)].SHA256] = key
	}
	added, skipped, activated := 0, 0, 0
	for i, e := range input.Entries {
		digest := sha256.Sum256([]byte(e.Code))
		if hex.EncodeToString(digest[:]) != e.SHA256 || !providerIDPattern.MatchString(e.ID) || len(e.Code) == 0 || len(e.Code) > hostMaxSource {
			return fmt.Errorf("entry %d integrity mismatch", i)
		}
		if key, ok := byHash[e.SHA256]; ok {
			vs := staged.Generations[key]
			row := &vs[effectiveGeneration(vs)]
			if row.nativeID() != e.ID || row.Version != e.Version || row.grade() != e.Grade {
				return fmt.Errorf("entry %d conflicts with installed metadata", i)
			}
			row.Repositories = slices.Clone(e.Repositories)
			row.Capabilities = slices.Clone(e.Capabilities)
			skipped++
			continue
		}
		policy, enabled := input.Approved[e.SHA256]
		if enabled && (e.Grade != "normal" || len(policy.Roots) == 0 || validateLibraryHosts(policy.Roots, policy.Segments) != nil) {
			return fmt.Errorf("entry %d invalid approval", i)
		}
		if len(e.Repositories) > 16 || len(e.Capabilities) > 32 {
			return fmt.Errorf("entry %d metadata too large", i)
		}
		for _, v := range append(slices.Clone(e.Repositories), e.Capabilities...) {
			if v == "" || len(v) > 128 || display(v, 128) != v {
				return fmt.Errorf("entry %d invalid metadata", i)
			}
		}
		// installOnly does not start the source. Initialize only explicitly reviewed ordinary builds.
		meta, err := m.verify(context.Background(), []byte(e.Code), !enabled, false)
		if err != nil {
			return fmt.Errorf("entry %d (%s) did not import: %w", i, e.SHA256[:8], err)
		}
		if meta.ID != e.ID || meta.Version != e.Version || meta.Mature != (e.Grade == "adult") {
			return fmt.Errorf("entry %d metadata mismatch", i)
		}
		id := e.ID
		name := meta.Name
		if _, exists := staged.Generations[id]; exists {
			id = e.ID[:min(len(e.ID), 51)] + "-" + e.SHA256[:12]
			if _, collision := staged.Generations[id]; collision {
				return fmt.Errorf("entry %d alias collision", i)
			}
			name = display(name, 95) + " · " + e.Version + " " + e.SHA256[:6]
		}
		rev, err := newManagerRevision()
		if err != nil {
			return err
		}
		row := managerGeneration{ID: id, SourceID: e.ID, Name: name, Grade: e.Grade, Private: e.Grade != "normal", AuthorMature: meta.Mature, Version: e.Version, Code: []byte(e.Code), SHA256: e.SHA256, Revision: rev, Repositories: e.Repositories, Capabilities: e.Capabilities, Methods: meta.Methods, Managed: true, Pending: !enabled, Enabled: enabled, MediaHosts: policy.Roots, SegmentHosts: policy.Segments}
		if !row.validGrade() {
			return fmt.Errorf("entry %d invalid grade", i)
		}
		staged.Generations[id] = []managerGeneration{row}
		byHash[e.SHA256] = id
		added++
		if enabled {
			activated++
		}
	}
	for h := range input.Approved {
		if _, ok := byHash[h]; !ok {
			return errors.New("unknown approved digest")
		}
	}
	old := m.state
	m.state = staged
	if err := m.persistLocked(); err != nil {
		m.state = old
		return err
	}
	fmt.Printf("added=%d unchanged=%d newly_enabled=%d total=%d\n", added, skipped, activated, len(staged.Generations))
	return nil
}
