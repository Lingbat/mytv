package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	cacheFileMagic    = "MYCACHE1"
	cachePrefixSize   = 12
	cacheMaxHeaderLen = 4 * 1024
	maxCacheEntries   = 4096
)

var (
	errCacheClosed = errors.New("cache store is closed")
	errInvalidKey  = errors.New("cache key must be 64 hexadecimal characters")
	errEntryTooBig = errors.New("cache entry exceeds maximum size")
)

// cacheEntry is the bounded in-memory index and the small on-disk record header.
// The response body remains in its cache file until Get reads that single entry.
type cacheEntry struct {
	Key        string `json:"key"`
	Provider   string `json:"provider"`
	DataSize   int64  `json:"data_size"`
	Expires    int64  `json:"expires"`
	LastAccess int64  `json:"last_access"`
	size       int64
	dirty      bool
}

type cacheStore struct {
	mu       sync.Mutex
	dir      string
	maxBytes int64
	bytes    int64
	tick     int64
	entries  map[string]cacheEntry
	closed   bool
}

func openCacheStore(dir string, maxBytes int64) (*cacheStore, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, errors.New("cache directory is required")
	}
	if maxBytes < 0 {
		return nil, errors.New("maximum cache size cannot be negative")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, fmt.Errorf("create cache directory: %w", err)
	}
	if err := os.Chmod(dir, 0700); err != nil {
		return nil, fmt.Errorf("secure cache directory: %w", err)
	}
	store := &cacheStore{
		dir:      dir,
		maxBytes: maxBytes,
		entries:  make(map[string]cacheEntry),
	}
	if err := store.load(); err != nil {
		return nil, err
	}
	return store, nil
}

func (s *cacheStore) Get(key string) ([]byte, bool) {
	key, ok := normalizeCacheKey(key)
	if !ok {
		return nil, false
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, false
	}
	entry, exists := s.entries[key]
	if !exists {
		return nil, false
	}
	if entry.Expires > 0 && entry.Expires <= time.Now().Unix() {
		_ = s.removeEntry(key)
		return nil, false
	}

	file, stored, fileSize, err := readCacheFile(s.pathFor(key))
	if err != nil {
		_ = s.removeEntry(key)
		return nil, false
	}
	defer file.Close()
	if stored.Key != key || stored.DataSize != entry.DataSize ||
		stored.Provider != entry.Provider || stored.Expires != entry.Expires || fileSize != entry.size {
		_ = s.removeEntry(key)
		return nil, false
	}
	if stored.DataSize > int64(maxInt()) {
		_ = s.removeEntry(key)
		return nil, false
	}
	data := make([]byte, int(stored.DataSize))
	if _, err := io.ReadFull(file, data); err != nil {
		_ = s.removeEntry(key)
		return nil, false
	}

	entry.LastAccess = s.nextTick()
	entry.dirty = true
	s.entries[key] = entry
	return data, true
}

func (s *cacheStore) Put(key, provider string, data []byte, expires int64) error {
	key, ok := normalizeCacheKey(key)
	if !ok {
		return errInvalidKey
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errCacheClosed
	}

	entry := cacheEntry{
		Key:        key,
		Provider:   provider,
		DataSize:   int64(len(data)),
		Expires:    expires,
		LastAccess: s.nextTick(),
	}
	header, err := json.Marshal(entry)
	if err != nil {
		return fmt.Errorf("encode cache entry header: %w", err)
	}
	if len(header) > cacheMaxHeaderLen || int64(len(data)) > math.MaxInt64-cachePrefixSize-int64(len(header)) {
		return errEntryTooBig
	}
	entrySize := int64(cachePrefixSize+len(header)) + int64(len(data))
	if entrySize > s.maxBytes {
		return errEntryTooBig
	}

	old, replacing := s.entries[key]
	futureBytes := s.bytes + entrySize
	futureCount := len(s.entries)
	if replacing {
		futureBytes -= old.size
	} else {
		futureCount++
	}
	victims := make([]string, 0)
	if futureBytes > s.maxBytes || futureCount > maxCacheEntries {
		candidates := s.lruEntries(key)
		for _, candidate := range candidates {
			victims = append(victims, candidate.Key)
			futureBytes -= candidate.size
			futureCount--
			if futureBytes <= s.maxBytes && futureCount <= maxCacheEntries {
				break
			}
		}
		if futureBytes > s.maxBytes || futureCount > maxCacheEntries {
			return errEntryTooBig
		}
	}

	tempPath, err := s.writeTempRecord(entry, header, data)
	if err != nil {
		return err
	}
	defer os.Remove(tempPath)
	for _, victim := range victims {
		if err := s.removeEntry(victim); err != nil {
			return err
		}
	}
	if err := os.Rename(tempPath, s.pathFor(key)); err != nil {
		return fmt.Errorf("replace cache entry: %w", err)
	}
	entry.size = entrySize
	s.entries[key] = entry
	s.bytes += entrySize
	if replacing {
		s.bytes -= old.size
	}
	if err := s.syncDir(); err != nil {
		return err
	}
	return nil
}

func (s *cacheStore) SetLimit(maxBytes int64) error {
	if maxBytes < 0 {
		return errors.New("maximum cache size cannot be negative")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errCacheClosed
	}
	s.maxBytes = maxBytes
	if err := s.evictToLimits(""); err != nil {
		return err
	}
	return s.syncDir()
}

func (s *cacheStore) Clear(provider string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errCacheClosed
	}
	for key, entry := range s.entries {
		if provider == "" || entry.Provider == provider {
			if err := s.removeEntry(key); err != nil {
				return err
			}
		}
	}
	return s.syncDir()
}

func (s *cacheStore) Prune(now int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errCacheClosed
	}
	for key, entry := range s.entries {
		if entry.Expires > 0 && entry.Expires <= now {
			if err := s.removeEntry(key); err != nil {
				return err
			}
		}
	}
	return s.syncDir()
}

func (s *cacheStore) Stats() (int64, int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return int64(len(s.entries)), s.bytes
}

func (s *cacheStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	for key, entry := range s.entries {
		if !entry.dirty {
			continue
		}
		newSize, err := s.rewriteEntryHeader(s.pathFor(key), entry)
		if newSize > 0 {
			s.bytes += newSize - entry.size
			entry.size = newSize
			entry.dirty = false
			s.entries[key] = entry
		}
		if err != nil {
			return err
		}
	}
	if err := s.evictToLimits(""); err != nil {
		return err
	}
	return s.syncDir()
}

func (s *cacheStore) load() error {
	directory, err := os.Open(s.dir)
	if err != nil {
		return fmt.Errorf("read cache directory: %w", err)
	}
	defer directory.Close()

	for {
		files, readErr := directory.ReadDir(128)
		for _, file := range files {
			name := file.Name()
			path := filepath.Join(s.dir, name)
			if strings.HasPrefix(name, ".cache-tmp-") {
				_ = os.Remove(path)
				continue
			}
			if !strings.HasSuffix(name, ".cache") {
				continue
			}
			info, err := file.Info()
			if err != nil || !info.Mode().IsRegular() {
				_ = os.Remove(path)
				continue
			}
			key, ok := normalizeCacheKey(strings.TrimSuffix(name, ".cache"))
			if !ok || name != key+".cache" {
				_ = os.Remove(path)
				continue
			}
			if err := os.Chmod(path, 0600); err != nil {
				return fmt.Errorf("secure cache entry %s: %w", key, err)
			}
			cacheFile, entry, size, err := readCacheFile(path)
			if err != nil {
				_ = os.Remove(path)
				continue
			}
			_ = cacheFile.Close()
			if entry.Key != key || (entry.Expires > 0 && entry.Expires <= time.Now().Unix()) || size > s.maxBytes {
				_ = os.Remove(path)
				continue
			}
			entry.size = size
			s.entries[key] = entry
			s.bytes += size
			if entry.LastAccess > s.tick {
				s.tick = entry.LastAccess
			}
			if err := s.evictToLimits(""); err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return fmt.Errorf("read cache directory entries: %w", readErr)
		}
	}
	return s.syncDir()
}

func (s *cacheStore) evictToLimits(protectedKey string) error {
	if s.bytes <= s.maxBytes && len(s.entries) <= maxCacheEntries {
		return nil
	}
	for _, entry := range s.lruEntries(protectedKey) {
		if s.bytes <= s.maxBytes && len(s.entries) <= maxCacheEntries {
			break
		}
		if err := s.removeEntry(entry.Key); err != nil {
			return err
		}
	}
	if s.bytes > s.maxBytes || len(s.entries) > maxCacheEntries {
		return errEntryTooBig
	}
	return nil
}

func (s *cacheStore) lruEntries(exceptKey string) []cacheEntry {
	entries := make([]cacheEntry, 0, len(s.entries))
	for key, entry := range s.entries {
		if key != exceptKey {
			entries = append(entries, entry)
		}
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].LastAccess == entries[j].LastAccess {
			return entries[i].Key < entries[j].Key
		}
		return entries[i].LastAccess < entries[j].LastAccess
	})
	return entries
}

func (s *cacheStore) removeEntry(key string) error {
	if err := os.Remove(s.pathFor(key)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove cache entry %s: %w", key, err)
	}
	if entry, ok := s.entries[key]; ok {
		delete(s.entries, key)
		s.bytes -= entry.size
	}
	return nil
}

func (s *cacheStore) nextTick() int64 {
	now := time.Now().UnixNano()
	if now <= s.tick {
		now = s.tick + 1
	}
	s.tick = now
	return now
}

func (s *cacheStore) pathFor(key string) string {
	return filepath.Join(s.dir, key+".cache")
}

func (s *cacheStore) writeTempRecord(entry cacheEntry, header, data []byte) (string, error) {
	file, err := os.CreateTemp(s.dir, ".cache-tmp-*")
	if err != nil {
		return "", fmt.Errorf("create temporary cache entry: %w", err)
	}
	path := file.Name()
	failed := func(cause error) (string, error) {
		_ = file.Close()
		_ = os.Remove(path)
		return "", cause
	}
	if err := file.Chmod(0600); err != nil {
		return failed(fmt.Errorf("secure temporary cache entry: %w", err))
	}
	if err := writeRecordPrefix(file, header); err != nil {
		return failed(err)
	}
	if int64(len(data)) != entry.DataSize {
		return failed(errors.New("cache entry body size mismatch"))
	}
	if err := writeAll(file, data); err != nil {
		return failed(fmt.Errorf("write cache entry body: %w", err))
	}
	if err := file.Sync(); err != nil {
		return failed(fmt.Errorf("sync temporary cache entry: %w", err))
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(path)
		return "", fmt.Errorf("close temporary cache entry: %w", err)
	}
	return path, nil
}

func (s *cacheStore) rewriteEntryHeader(path string, entry cacheEntry) (int64, error) {
	source, stored, _, err := readCacheFile(path)
	if err != nil {
		return 0, err
	}
	defer source.Close()
	if stored.Key != entry.Key || stored.DataSize != entry.DataSize {
		return 0, errors.New("cache entry changed while persisting access time")
	}
	header, err := json.Marshal(entry)
	if err != nil {
		return 0, fmt.Errorf("encode cache entry header: %w", err)
	}
	if len(header) > cacheMaxHeaderLen {
		return 0, errEntryTooBig
	}
	temp, err := os.CreateTemp(s.dir, ".cache-tmp-*")
	if err != nil {
		return 0, fmt.Errorf("create temporary cache entry: %w", err)
	}
	tempPath := temp.Name()
	defer os.Remove(tempPath)
	if err := temp.Chmod(0600); err != nil {
		_ = temp.Close()
		return 0, fmt.Errorf("secure temporary cache entry: %w", err)
	}
	if err := writeRecordPrefix(temp, header); err != nil {
		_ = temp.Close()
		return 0, err
	}
	if _, err := io.CopyN(temp, source, entry.DataSize); err != nil {
		_ = temp.Close()
		return 0, fmt.Errorf("copy cache entry body: %w", err)
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return 0, fmt.Errorf("sync temporary cache entry: %w", err)
	}
	if err := temp.Close(); err != nil {
		return 0, fmt.Errorf("close temporary cache entry: %w", err)
	}
	if err := os.Rename(tempPath, path); err != nil {
		return 0, fmt.Errorf("replace cache entry header: %w", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		return 0, fmt.Errorf("stat updated cache entry: %w", err)
	}
	if err := s.syncDir(); err != nil {
		return info.Size(), err
	}
	return info.Size(), nil
}

func (s *cacheStore) syncDir() error {
	directory, err := os.Open(s.dir)
	if err != nil {
		return fmt.Errorf("open cache directory for sync: %w", err)
	}
	defer directory.Close()
	if err := directory.Sync(); err != nil {
		return fmt.Errorf("sync cache directory: %w", err)
	}
	return nil
}

func readCacheFile(path string) (*os.File, cacheEntry, int64, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, cacheEntry{}, 0, err
	}
	entry, size, err := readCacheHeader(file)
	if err != nil {
		_ = file.Close()
		return nil, cacheEntry{}, 0, err
	}
	return file, entry, size, nil
}

func readCacheHeader(file *os.File) (cacheEntry, int64, error) {
	info, err := file.Stat()
	if err != nil {
		return cacheEntry{}, 0, err
	}
	if info.Size() < cachePrefixSize {
		return cacheEntry{}, 0, errors.New("cache entry header is truncated")
	}
	prefix := make([]byte, cachePrefixSize)
	if _, err := io.ReadFull(file, prefix); err != nil {
		return cacheEntry{}, 0, err
	}
	if string(prefix[:8]) != cacheFileMagic {
		return cacheEntry{}, 0, errors.New("cache entry has an invalid signature")
	}
	headerLen := binary.BigEndian.Uint32(prefix[8:])
	if headerLen == 0 || headerLen > cacheMaxHeaderLen {
		return cacheEntry{}, 0, errors.New("cache entry header length is invalid")
	}
	header := make([]byte, int(headerLen))
	if _, err := io.ReadFull(file, header); err != nil {
		return cacheEntry{}, 0, err
	}
	var entry cacheEntry
	if err := json.Unmarshal(header, &entry); err != nil {
		return cacheEntry{}, 0, err
	}
	key, ok := normalizeCacheKey(entry.Key)
	if !ok || key != entry.Key || entry.DataSize < 0 || entry.DataSize > math.MaxInt64-cachePrefixSize-int64(headerLen) {
		return cacheEntry{}, 0, errors.New("cache entry metadata is invalid")
	}
	expectedSize := int64(cachePrefixSize) + int64(headerLen) + entry.DataSize
	if expectedSize != info.Size() {
		return cacheEntry{}, 0, errors.New("cache entry size does not match its header")
	}
	entry.size = info.Size()
	return entry, info.Size(), nil
}

func writeRecordPrefix(writer io.Writer, header []byte) error {
	if len(header) == 0 || len(header) > cacheMaxHeaderLen {
		return errors.New("cache entry header length is invalid")
	}
	var prefix [cachePrefixSize]byte
	copy(prefix[:8], cacheFileMagic)
	binary.BigEndian.PutUint32(prefix[8:], uint32(len(header)))
	if err := writeAll(writer, prefix[:]); err != nil {
		return fmt.Errorf("write cache entry prefix: %w", err)
	}
	if err := writeAll(writer, header); err != nil {
		return fmt.Errorf("write cache entry header: %w", err)
	}
	return nil
}

func writeAll(writer io.Writer, data []byte) error {
	for len(data) > 0 {
		written, err := writer.Write(data)
		if err != nil {
			return err
		}
		if written == 0 {
			return io.ErrShortWrite
		}
		data = data[written:]
	}
	return nil
}

func normalizeCacheKey(key string) (string, bool) {
	if len(key) != 64 {
		return "", false
	}
	for _, char := range key {
		if !(char >= '0' && char <= '9') && !(char >= 'a' && char <= 'f') && !(char >= 'A' && char <= 'F') {
			return "", false
		}
	}
	return strings.ToLower(key), true
}

func maxInt() int {
	return int(^uint(0) >> 1)
}
