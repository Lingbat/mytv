package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	savedLibraryDirectory = "saved-library"
	savedLibraryFile      = "library.json"
	savedLibraryMaxBytes  = 4 << 20
	savedLibraryMaxItems  = 1000
	savedRecentMaxItems   = 2048
	savedDetailLifetime   = 2 * time.Hour
)

var savedLibraryKeyPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

type savedLibraryRecord struct {
	Key          string `json:"key"`
	Provider     string `json:"provider"`
	StableSource string `json:"stableSource"`
	Title        string `json:"title"`
	Tracking     bool   `json:"tracking"`
	UpdatedAt    int64  `json:"updatedAt"`
	EpisodeCount int    `json:"episodeCount"`
	NativeID     string `json:"nativeId"`
}

type savedDetailBinding struct {
	User         string
	Provider     string
	StableSource string
	Revision     string
	NativeID     string
	Title        string
	EpisodeCount int
	Until        int64
}

type savedLibraryDocument struct {
	Items []savedLibraryRecord `json:"items"`
}

type savedLibraryItem struct {
	Key          string `json:"key"`
	Provider     string `json:"provider"`
	Title        string `json:"title"`
	Tracking     bool   `json:"tracking"`
	UpdatedAt    int64  `json:"updatedAt"`
	Available    bool   `json:"available"`
	EpisodeCount int    `json:"episodeCount"`
}

func (s *service) libraryKey(user string, p Provider, nativeID string) string {
	stableSource := stableSourceID(p)
	if !userID.MatchString(user) || !ordinarySavedProvider(p) || stableSource == "" || nativeID == "" || len(nativeID) > 8192 {
		return ""
	}
	// A JSON tuple keeps the account/provider/item identity unambiguous without
	// relying on the rotating service bearer secret.
	identity, _ := json.Marshal([4]string{"mytv-saved-library-v1", user, stableSource, nativeID})
	digest := sha256.Sum256(identity)
	return hex.EncodeToString(digest[:])
}

func stableSourceID(p Provider) string {
	id := p.nativeID()
	if providerIDPattern.MatchString(id) {
		return id
	}
	return ""
}

func ordinarySavedProvider(p Provider) bool {
	return p.ID != "" && providerIDPattern.MatchString(p.ID) && !p.Private && !p.Unclassified
}

func (s *service) savedLibraryPath(user string, create bool) (string, error) {
	if s.manager == nil || strings.TrimSpace(s.manager.root) == "" || !userID.MatchString(user) {
		return "", errors.New("saved library unavailable")
	}
	root := s.manager.root
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("saved library root unavailable")
	}
	base := filepath.Join(root, savedLibraryDirectory)
	if err := ensureDirectory(base, create); err != nil {
		return "", err
	}
	userDigest := sha256.Sum256([]byte("mytv-saved-library-user-v1\x00" + user))
	userDir := filepath.Join(base, hex.EncodeToString(userDigest[:]))
	if err := ensureDirectory(userDir, create); err != nil {
		return "", err
	}
	return filepath.Join(userDir, savedLibraryFile), nil
}

func ensureDirectory(path string, create bool) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		if !create {
			return nil
		}
		if err := os.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		info, err = os.Lstat(path)
	}
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("saved library directory unavailable")
	}
	return nil
}

func readSavedLibrary(path string) (savedLibraryDocument, error) {
	doc := savedLibraryDocument{Items: []savedLibraryRecord{}}
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return doc, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() > savedLibraryMaxBytes {
		return doc, errors.New("saved library file unavailable")
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > savedLibraryMaxBytes {
		return doc, errors.New("saved library file unavailable")
	}
	if len(raw) == 0 || raw[0] != '{' {
		return savedLibraryDocument{}, errors.New("invalid saved library")
	}
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&doc) != nil || decoder.Decode(new(any)) != io.EOF || len(doc.Items) > savedLibraryMaxItems {
		return savedLibraryDocument{}, errors.New("invalid saved library")
	}
	if doc.Items == nil {
		doc.Items = []savedLibraryRecord{}
	}
	return doc, nil
}

func writeSavedLibrary(path string, doc savedLibraryDocument) error {
	raw, err := json.Marshal(doc)
	if err != nil || len(raw) > savedLibraryMaxBytes {
		return errors.New("saved library is too large")
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".library-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err = tmp.Chmod(0600); err == nil {
		_, err = tmp.Write(raw)
	}
	if err == nil {
		err = tmp.Sync()
	}
	closeErr := tmp.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	dirFile, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer dirFile.Close()
	return dirFile.Sync()
}

func (s *service) rememberDetail(user string, p Provider, handleKey, nativeID string, result obj) {
	if !userID.MatchString(user) || !ordinarySavedProvider(p) || p.Revision == "" || nativeID == "" || len(nativeID) > 8192 || result == nil {
		return
	}
	title := display(result["title"], 160)
	if handleKey == "" || title == "" {
		return
	}
	active, ok := s.activeProviders()[p.ID]
	if !ok || active.Revision != p.Revision || !ordinarySavedProvider(active) {
		return
	}
	boundUser := savedHandleUser(user, p)
	s.mu.Lock()
	if !s.validSavedMediaHandleLocked(handleKey, boundUser, p.ID, p.Revision, nativeID) {
		s.mu.Unlock()
		return
	}
	episodeCount := s.savedEpisodeCountLocked(user, p, handleKey, result)
	s.mu.Unlock()
	if episodeCount > 6000 {
		return
	}
	s.savedMu.Lock()
	if s.savedRecent == nil {
		s.savedRecent = make(map[string]savedDetailBinding)
	}
	pruneSavedRecentMemory(s.savedRecent, time.Now())
	s.savedRecent[handleKey] = savedDetailBinding{
		User: user, Provider: p.ID, StableSource: stableSourceID(p), Revision: p.Revision, NativeID: nativeID,
		Title: title, EpisodeCount: episodeCount, Until: time.Now().Add(savedDetailLifetime).UnixMilli(),
	}
	trimSavedRecentMemory(s.savedRecent)
	s.savedMu.Unlock()
}

func pruneSavedRecentMemory(recent map[string]savedDetailBinding, now time.Time) {
	for key, binding := range recent {
		if !opaqueHandlePattern.MatchString(key) || binding.Until <= now.UnixMilli() {
			delete(recent, key)
		}
	}
}

func trimSavedRecentMemory(recent map[string]savedDetailBinding) {
	for len(recent) > savedRecentMaxItems {
		oldestKey := ""
		oldestUntil := int64(1<<63 - 1)
		for key, binding := range recent {
			if binding.Until < oldestUntil {
				oldestKey, oldestUntil = key, binding.Until
			}
		}
		delete(recent, oldestKey)
	}
}

func (s *service) savedEpisodeCountLocked(user string, p Provider, mediaHandle string, result obj) int {
	boundUser := savedHandleUser(user, p)
	seen := map[string]bool{}
	for _, value := range catalogArray(result["playlists"]) {
		playlist := as(value)
		playlistHandle := str(playlist["id"])
		parent, ok := s.handles[playlistHandle]
		if !ok || parent.user != boundUser || parent.provider != p.ID || parent.kind != "playlist" || parent.parent != mediaHandle || !time.Now().Before(parent.until) {
			continue
		}
		season := savedSeasonIdentity(str(playlist["label"]))
		for _, episodeValue := range catalogArray(playlist["episodes"]) {
			episodeRow := as(episodeValue)
			episodeHandle := str(episodeRow["id"])
			episode, ok := s.handles[episodeHandle]
			if ok && episode.user == boundUser && episode.provider == p.ID && episode.kind == "episode" && episode.parent == playlistHandle && episode.id != "" && time.Now().Before(episode.until) {
				identity := strings.ToLower(strings.Join(strings.Fields(display(episodeRow["label"], 160)), " "))
				if identity == "" {
					identity = "id:" + episode.id
				}
				seen[season+"\x00"+identity] = true
			}
		}
	}
	return len(seen)
}

func savedSeasonIdentity(playlistLabel string) string {
	match := savedSeasonPattern.FindString(playlistLabel)
	return strings.ToLower(strings.Join(strings.Fields(match), ""))
}

func savedHandleUser(user string, p Provider) string {
	if p.Revision == "" {
		return user
	}
	return user + "\x00" + p.Revision
}

func (s *service) validSavedMediaHandleLocked(key, user, provider, revision, nativeID string) bool {
	h, ok := s.handles[key]
	return ok && h.user == user && h.provider == provider && h.kind == "media" && h.parent == "" &&
		h.id == nativeID && time.Now().Before(h.until) && revision != ""
}

var opaqueHandlePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,96}$`)
var savedSeasonPattern = regexp.MustCompile(`(?i)(第\s*[0-9一二三四五六七八九十百零〇]+\s*季|season\s*\d+|s\s*\d+)`)

func (s *service) libraryHTTP(w http.ResponseWriter, r *http.Request, fail func(int, string)) {
	user := r.Header.Get("X-MyTV-User")
	if !userID.MatchString(user) || r.Header.Get("X-MyTV-Private-Binding") != "" {
		fail(401, "unauthorized")
		return
	}
	input, ok := decodeSavedLibraryRequest(w, r)
	if !ok {
		fail(400, "invalid_body")
		return
	}
	if s.manager == nil {
		fail(503, "library_unavailable")
		return
	}
	var doc savedLibraryDocument
	var path string
	var err error
	switch input.action {
	case "list":
		s.savedMu.Lock()
		doc, _, err = s.loadSavedLibraryLocked(user, false)
		s.savedMu.Unlock()
	case "save":
		p, valid := s.currentOrdinaryProvider(input.provider)
		if !valid {
			fail(400, "invalid_or_expired")
			return
		}
		s.savedMu.Lock()
		binding, exists := s.savedRecent[input.id]
		if !exists || binding.Until <= time.Now().UnixMilli() || binding.User != user || binding.Provider != p.ID ||
			binding.StableSource != stableSourceID(p) || binding.Revision != p.Revision {
			s.savedMu.Unlock()
			fail(400, "invalid_or_expired")
			return
		}
		boundUser := savedHandleUser(user, p)
		s.mu.Lock()
		validHandle := s.validSavedMediaHandleLocked(input.id, boundUser, p.ID, p.Revision, binding.NativeID)
		s.mu.Unlock()
		if !validHandle {
			s.savedMu.Unlock()
			fail(400, "invalid_or_expired")
			return
		}
		key := s.libraryKey(user, p, binding.NativeID)
		if key == "" {
			s.savedMu.Unlock()
			fail(400, "invalid_body")
			return
		}
		doc, path, err = s.loadSavedLibraryLocked(user, true)
		if err != nil {
			s.savedMu.Unlock()
			fail(503, "library_unavailable")
			return
		}
		index := savedRecordIndex(doc.Items, key)
		row := savedLibraryRecord{Key: key, Provider: p.ID, StableSource: stableSourceID(p), Title: binding.Title, Tracking: *input.tracking,
			UpdatedAt: time.Now().UnixMilli(), EpisodeCount: binding.EpisodeCount, NativeID: binding.NativeID}
		if index < 0 {
			if len(doc.Items) >= savedLibraryMaxItems {
				s.savedMu.Unlock()
				fail(409, "library_full")
				return
			}
			doc.Items = append(doc.Items, row)
		} else {
			doc.Items[index] = row
		}
		if err = writeSavedLibrary(path, doc); err != nil {
			s.savedMu.Unlock()
			fail(503, "library_unavailable")
			return
		}
		s.savedMu.Unlock()
	case "remove":
		s.savedMu.Lock()
		doc, path, loadErr := s.loadSavedLibraryLocked(user, false)
		err = loadErr
		if err == nil {
			index := savedRecordIndex(doc.Items, input.key)
			if index >= 0 {
				doc.Items = append(doc.Items[:index], doc.Items[index+1:]...)
				err = writeSavedLibrary(path, doc)
			}
		}
		s.savedMu.Unlock()
	case "track":
		s.savedMu.Lock()
		doc, path, err = s.loadSavedLibraryLocked(user, false)
		if err != nil {
			s.savedMu.Unlock()
			fail(503, "library_unavailable")
			return
		}
		index := savedRecordIndex(doc.Items, input.key)
		if index < 0 {
			s.savedMu.Unlock()
			fail(404, "library_item_unavailable")
			return
		}
		doc.Items[index].Tracking = *input.tracking
		doc.Items[index].UpdatedAt = time.Now().UnixMilli()
		err = writeSavedLibrary(path, doc)
		s.savedMu.Unlock()
	default:
		fail(400, "invalid_body")
		return
	}
	if err != nil {
		fail(503, "library_unavailable")
		return
	}
	s.writeSavedLibraryItems(w, doc)
}

func decodeSavedLibraryRequest(w http.ResponseWriter, r *http.Request) (savedLibraryRequest, bool) {
	var raw map[string]json.RawMessage
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	if decoder.Decode(&raw) != nil || raw == nil || decoder.Decode(new(any)) != io.EOF {
		return savedLibraryRequest{}, false
	}
	var input savedLibraryRequest
	if json.Unmarshal(raw["action"], &input.action) != nil {
		return savedLibraryRequest{}, false
	}
	allowed := map[string][]string{
		"list":   {"action"},
		"save":   {"action", "provider", "id", "tracking"},
		"remove": {"action", "key"},
		"track":  {"action", "key", "tracking"},
	}[input.action]
	if len(allowed) == 0 || !exactJSONKeys(raw, allowed) {
		return savedLibraryRequest{}, false
	}
	readString := func(name string) (string, bool) {
		var value string
		err := json.Unmarshal(raw[name], &value)
		return value, err == nil && value != ""
	}
	readTracking := func() (*bool, bool) {
		var value bool
		err := json.Unmarshal(raw["tracking"], &value)
		if err != nil || string(raw["tracking"]) == "null" || len(raw["tracking"]) == 0 {
			return nil, false
		}
		return &value, true
	}
	switch input.action {
	case "save":
		var ok bool
		if input.provider, ok = readString("provider"); !ok || !providerIDPattern.MatchString(input.provider) {
			return savedLibraryRequest{}, false
		}
		if input.id, ok = readString("id"); !ok || !opaqueHandlePattern.MatchString(input.id) {
			return savedLibraryRequest{}, false
		}
		if input.tracking, ok = readTracking(); !ok {
			return savedLibraryRequest{}, false
		}
	case "remove", "track":
		var ok bool
		if input.key, ok = readString("key"); !ok || !savedLibraryKeyPattern.MatchString(input.key) {
			return savedLibraryRequest{}, false
		}
		if input.action == "track" {
			if input.tracking, ok = readTracking(); !ok {
				return savedLibraryRequest{}, false
			}
		}
	}
	return input, true
}

type savedLibraryRequest struct {
	action   string
	provider string
	id       string
	key      string
	tracking *bool
}

func exactJSONKeys(raw map[string]json.RawMessage, expected []string) bool {
	if len(raw) != len(expected) {
		return false
	}
	for _, key := range expected {
		if _, ok := raw[key]; !ok {
			return false
		}
	}
	return true
}

func (s *service) currentOrdinaryProvider(id string) (Provider, bool) {
	p, ok := s.activeProviders()[id]
	if !ok || !ordinarySavedProvider(p) || p.Revision == "" {
		return Provider{}, false
	}
	return p, true
}

func (s *service) loadSavedLibraryLocked(user string, create bool) (savedLibraryDocument, string, error) {
	path, err := s.savedLibraryPath(user, create)
	if err != nil {
		return savedLibraryDocument{}, "", err
	}
	doc, err := readSavedLibrary(path)
	if err != nil {
		return savedLibraryDocument{}, "", err
	}
	if err := validateSavedLibraryDocument(user, &doc); err != nil {
		return savedLibraryDocument{}, "", err
	}
	return doc, path, nil
}

func validateSavedLibraryDocument(user string, doc *savedLibraryDocument) error {
	seen := map[string]bool{}
	for _, row := range doc.Items {
		if !savedLibraryKeyPattern.MatchString(row.Key) || !providerIDPattern.MatchString(row.Provider) || !providerIDPattern.MatchString(row.StableSource) || row.NativeID == "" || len(row.NativeID) > 8192 ||
			row.Title == "" || display(row.Title, 160) != row.Title || row.EpisodeCount < 0 || row.EpisodeCount > 6000 || row.UpdatedAt <= 0 || seen[row.Key] {
			return errors.New("invalid saved library row")
		}
		p := Provider{ID: row.StableSource}
		if stableLibraryKey(user, p, row.NativeID) != row.Key {
			return errors.New("invalid saved library key")
		}
		seen[row.Key] = true
	}
	return nil
}

func stableLibraryKey(user string, p Provider, nativeID string) string {
	if !userID.MatchString(user) || p.ID == "" || !providerIDPattern.MatchString(p.ID) || nativeID == "" || len(nativeID) > 8192 {
		return ""
	}
	identity, _ := json.Marshal([4]string{"mytv-saved-library-v1", user, p.ID, nativeID})
	digest := sha256.Sum256(identity)
	return hex.EncodeToString(digest[:])
}

func savedRecordIndex(rows []savedLibraryRecord, key string) int {
	for i := range rows {
		if rows[i].Key == key {
			return i
		}
	}
	return -1
}

func (s *service) writeSavedLibraryItems(w http.ResponseWriter, doc savedLibraryDocument) {
	items := make([]savedLibraryItem, 0, len(doc.Items))
	for _, row := range doc.Items {
		if s.hasPrivateProviderForStableSource(row.StableSource) {
			continue
		}
		p, ok := s.currentOrdinaryProviderByStableSource(row.StableSource)
		available := ok && p.Revision != ""
		providerID := row.Provider
		if ok {
			providerID = p.ID
		}
		items = append(items, savedLibraryItem{Key: row.Key, Provider: providerID, Title: row.Title,
			Tracking: row.Tracking, UpdatedAt: row.UpdatedAt, Available: available, EpisodeCount: row.EpisodeCount})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].UpdatedAt != items[j].UpdatedAt {
			return items[i].UpdatedAt > items[j].UpdatedAt
		}
		return items[i].Key < items[j].Key
	})
	_ = json.NewEncoder(w).Encode(obj{"items": items})
}

func (s *service) currentOrdinaryProviderByStableSource(stableSource string) (Provider, bool) {
	if s.hasPrivateProviderForStableSource(stableSource) {
		return Provider{}, false
	}
	providers := s.activeProviders()
	ids := make([]string, 0, len(providers))
	for id := range providers {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		p := providers[id]
		if p.ID == "" {
			p.ID = id
		}
		if stableSourceID(p) != stableSource {
			continue
		}
		if !ordinarySavedProvider(p) {
			return Provider{}, false
		}
		if p.Revision != "" {
			return p, true
		}
	}
	return Provider{}, false
}

func (s *service) hasPrivateProviderForStableSource(stableSource string) bool {
	for id, p := range s.activeProviders() {
		if p.ID == "" {
			p.ID = id
		}
		if stableSourceID(p) == stableSource && (p.Private || p.Unclassified) {
			return true
		}
	}
	return false
}

func (s *service) reopenHTTP(w http.ResponseWriter, r *http.Request, fail func(int, string)) {
	user := r.Header.Get("X-MyTV-User")
	if !userID.MatchString(user) || r.Header.Get("X-MyTV-Private-Binding") != "" {
		fail(401, "unauthorized")
		return
	}
	var body struct {
		Key string `json:"key"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&body) != nil || decoder.Decode(new(any)) != io.EOF || !savedLibraryKeyPattern.MatchString(body.Key) {
		fail(400, "invalid_body")
		return
	}
	if s.manager == nil {
		fail(503, "library_unavailable")
		return
	}
	s.savedMu.Lock()
	doc, _, err := s.loadSavedLibraryLocked(user, false)
	var row savedLibraryRecord
	if err == nil {
		index := savedRecordIndex(doc.Items, body.Key)
		if index >= 0 {
			row = doc.Items[index]
		}
	}
	s.savedMu.Unlock()
	if err != nil || row.Key == "" {
		fail(404, "library_item_unavailable")
		return
	}
	p, ok := s.currentOrdinaryProviderByStableSource(row.StableSource)
	if !ok {
		fail(404, "library_item_unavailable")
		return
	}
	if s.slots == nil {
		fail(503, "library_unavailable")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 16*time.Second)
	defer cancel()
	raw, err := s.readCatalog(ctx, user, p, "media.getDetail", obj{"id": row.NativeID}, r.Header.Get("X-MyTV-Refresh") == "1", true)
	if errors.Is(err, errCatalogBusy) {
		fail(429, "busy")
		return
	}

	if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
		fail(504, "source_timeout")
		return
	}
	if err != nil || raw == nil {
		fail(502, "source_failed")
		return
	}
	active, exists := s.activeProviders()[p.ID]
	if !exists || active.Revision != p.Revision || active.Private || active.Unclassified {
		fail(409, "source_changed")
		return
	}
	boundUser := savedHandleUser(user, p)
	id, err := s.putFreshMedia(boundUser, p.ID, row.NativeID)
	if err != nil {
		fail(503, "library_unavailable")
		return
	}
	result := s.normalizeProvider(boundUser, p, "detail", map[string]string{"id": id}, raw)
	if result == nil {
		fail(422, "unsupported")
		return
	}
	result["provider"] = p.ID
	result["libraryKey"] = row.Key
	s.rememberDetail(user, p, id, row.NativeID, result)
	response, err := json.Marshal(result)
	if err != nil || len(response) > 256*1024 {
		fail(502, "invalid_result")
		return
	}
	if _, err := w.Write(response); err != nil {
		return
	}
}

func (s *service) putFreshMedia(user, provider, nativeID string) (string, error) {
	if nativeID == "" || len(nativeID) > 8192 {
		return "", errors.New("invalid media id")
	}
	var token [18]byte
	if _, err := rand.Read(token[:]); err != nil {
		return "", err
	}
	key := base64.RawURLEncoding.EncodeToString(token[:])
	s.mu.Lock()
	defer s.mu.Unlock()
	s.forgetLocked(s.order[s.next])
	index := [5]string{user, provider, "media", nativeID, ""}
	s.reverse[index] = key
	s.order[s.next] = key
	s.next = (s.next + 1) % len(s.order)
	s.handles[key] = handle{user: user, provider: provider, kind: "media", id: nativeID, until: time.Now().Add(2 * time.Hour)}
	return key, nil
}
