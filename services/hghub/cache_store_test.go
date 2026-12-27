package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func cacheTestKey(label string) string {
	digest := sha256.Sum256([]byte(label))
	return hex.EncodeToString(digest[:])
}

func cacheTestDiskBytes(t *testing.T, dir string) int64 {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var total int64
	for _, entry := range entries {
		if filepath.Ext(entry.Name()) != ".cache" {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			t.Fatal(err)
		}
		total += info.Size()
	}
	return total
}

func writeCacheFixture(t *testing.T, dir, key string, lastAccess int64) {
	t.Helper()
	entry := cacheEntry{Key: key, Provider: "p", DataSize: 1, LastAccess: lastAccess}
	header, err := json.Marshal(entry)
	if err != nil {
		t.Fatal(err)
	}
	var prefix [cachePrefixSize]byte
	copy(prefix[:8], cacheFileMagic)
	binary.BigEndian.PutUint32(prefix[8:], uint32(len(header)))
	contents := append(prefix[:], header...)
	contents = append(contents, byte(lastAccess))
	if err := os.WriteFile(filepath.Join(dir, key+".cache"), contents, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestCacheStorePersistsEntriesWithPrivatePermissions(t *testing.T) {
	dir := t.TempDir()
	key := cacheTestKey("persistent-entry")
	value := []byte("cached response")
	store, err := openCacheStore(dir, 1024)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Put(key, "provider-a", value, 0); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	info, err := os.Stat(filepath.Join(dir, key+".cache"))
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != 0600 {
		t.Fatalf("cache file mode = %04o, want 0600", got)
	}
	if info, err := os.Stat(dir); err != nil {
		t.Fatal(err)
	} else if info.Mode().Perm() != 0700 {
		t.Fatalf("cache directory mode = %04o, want 0700", info.Mode().Perm())
	}

	reopened, err := openCacheStore(dir, 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	actual, ok := reopened.Get(key)
	if !ok || !bytes.Equal(actual, value) {
		t.Fatalf("Get() = %q, %v, want %q, true", actual, ok, value)
	}
	count, size := reopened.Stats()
	if count != 1 || size != cacheTestDiskBytes(t, dir) {
		t.Fatalf("Stats() = (%d, %d), want one entry and %d actual file bytes", count, size, cacheTestDiskBytes(t, dir))
	}
}

func TestCacheStoreEvictsLeastRecentlyUsedEntryAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	store, err := openCacheStore(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	keyA, keyB, keyC := cacheTestKey("lru-a"), cacheTestKey("lru-b"), cacheTestKey("lru-c")
	if err := store.Put(keyA, "p", []byte("aaa"), 0); err != nil {
		t.Fatal(err)
	}
	_, oneEntryBytes := store.Stats()
	limit := oneEntryBytes * 2
	if err := store.SetLimit(limit); err != nil {
		t.Fatal(err)
	}
	if err := store.Put(keyB, "p", []byte("bbb"), 0); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Get(keyA); !ok {
		t.Fatal("Get(A) unexpectedly missed")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = openCacheStore(dir, limit)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.Put(keyC, "p", []byte("ccc"), 0); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Get(keyA); !ok {
		t.Fatal("least-recently-used eviction removed A")
	}
	if _, ok := store.Get(keyB); ok {
		t.Fatal("least-recently-used B survived eviction")
	}
	if _, ok := store.Get(keyC); !ok {
		t.Fatal("new entry C is missing")
	}
}

func TestCacheStoreSetLimitEvictsImmediately(t *testing.T) {
	dir := t.TempDir()
	store, err := openCacheStore(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	keyA, keyB, keyC := cacheTestKey("limit-a"), cacheTestKey("limit-b"), cacheTestKey("limit-c")
	for _, item := range []struct{ key, value string }{{keyA, "aaaa"}, {keyB, "bbbb"}, {keyC, "cccc"}} {
		if err := store.Put(item.key, "p", []byte(item.value), 0); err != nil {
			t.Fatal(err)
		}
	}
	_, total := store.Stats()
	perEntry := total / 3
	if total != perEntry*3 {
		t.Fatalf("test entries unexpectedly have unequal file sizes: total=%d", total)
	}
	if _, ok := store.Get(keyA); !ok {
		t.Fatal("Get(A) unexpectedly missed")
	}
	if err := store.SetLimit(perEntry * 2); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Get(keyA); !ok {
		t.Fatal("SetLimit evicted recently used A")
	}
	if _, ok := store.Get(keyB); ok {
		t.Fatal("SetLimit did not evict least recently used B")
	}
	if _, ok := store.Get(keyC); !ok {
		t.Fatal("SetLimit evicted C unexpectedly")
	}
	if count, size := store.Stats(); count != 2 || size != perEntry*2 || size > perEntry*2 {
		t.Fatalf("Stats() after reducing limit = (%d, %d), want 2 entries within %d bytes", count, size, perEntry*2)
	}

	if err := store.SetLimit(0); err != nil {
		t.Fatal(err)
	}
	if count, size := store.Stats(); count != 0 || size != 0 {
		t.Fatalf("Stats() after zero limit = (%d, %d), want (0, 0)", count, size)
	}
	if err := store.Put(cacheTestKey("above-zero-limit"), "p", []byte("x"), 0); !errors.Is(err, errEntryTooBig) {
		t.Fatalf("Put() with zero limit error = %v, want %v", err, errEntryTooBig)
	}
	if err := store.SetLimit(perEntry * 2); err != nil {
		t.Fatal(err)
	}
	if err := store.Put(cacheTestKey("after-limit-increase"), "p", []byte("x"), 0); err != nil {
		t.Fatalf("Put() after increasing limit: %v", err)
	}
	if err := store.SetLimit(-1); err == nil {
		t.Fatal("SetLimit(-1) unexpectedly succeeded")
	}
}

func TestCacheStorePruneAndClearByProvider(t *testing.T) {
	store, err := openCacheStore(t.TempDir(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	keyExpired, keyA, keyB := cacheTestKey("expired"), cacheTestKey("provider-a"), cacheTestKey("provider-b")
	for _, item := range []struct {
		key, provider, value string
		expires              int64
	}{
		{keyExpired, "provider-a", "old", 100},
		{keyA, "provider-a", "one", 0},
		{keyB, "provider-b", "two", 0},
	} {
		if err := store.Put(item.key, item.provider, []byte(item.value), item.expires); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Prune(100); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Get(keyExpired); ok {
		t.Fatal("expired entry survived pruning")
	}
	if err := store.Clear("provider-a"); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Get(keyA); ok {
		t.Fatal("provider-a entry survived provider clear")
	}
	if _, ok := store.Get(keyB); !ok {
		t.Fatal("provider-b entry was removed by provider-a clear")
	}
	if err := store.Clear(""); err != nil {
		t.Fatal(err)
	}
	count, size := store.Stats()
	if count != 0 || size != 0 {
		t.Fatalf("Stats() after clearing all = (%d, %d), want (0, 0)", count, size)
	}
}

func TestCacheStoreRejectsInvalidAndOversizedEntries(t *testing.T) {
	dir := t.TempDir()
	store, err := openCacheStore(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.Put("../bad", "p", []byte("x"), 0); !errors.Is(err, errInvalidKey) {
		t.Fatalf("Put(invalid key) error = %v, want %v", err, errInvalidKey)
	}
	key := cacheTestKey("size-limit")
	if err := store.Put(key, "p", []byte("x"), 0); err != nil {
		t.Fatal(err)
	}
	_, actualFileSize := store.Stats()
	if err := store.SetLimit(actualFileSize - 1); err != nil {
		t.Fatal(err)
	}
	if err := store.Put(key, "p", []byte("x"), 0); !errors.Is(err, errEntryTooBig) {
		t.Fatalf("Put() above actual file size limit error = %v, want %v", err, errEntryTooBig)
	}
	if count, size := store.Stats(); count != 0 || size != 0 {
		t.Fatalf("Stats() = (%d, %d) after rejected write, want (0, 0)", count, size)
	}
}

func TestCacheStoreBoundsIndexEntries(t *testing.T) {
	dir := t.TempDir()
	for index := 0; index < maxCacheEntries+1; index++ {
		key := fmt.Sprintf("%064x", index+1)
		writeCacheFixture(t, dir, key, int64(index+1))
	}
	store, err := openCacheStore(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	count, size := store.Stats()
	if count != maxCacheEntries {
		t.Fatalf("indexed entries = %d, want cap %d", count, maxCacheEntries)
	}
	if size != cacheTestDiskBytes(t, dir) {
		t.Fatalf("indexed bytes = %d, want actual on-disk bytes %d", size, cacheTestDiskBytes(t, dir))
	}
	if _, ok := store.Get(fmt.Sprintf("%064x", 1)); ok {
		t.Fatal("least-recently-used entry survived index-cap eviction")
	}
	if _, ok := store.Get(fmt.Sprintf("%064x", maxCacheEntries+1)); !ok {
		t.Fatal("most-recently-used entry was evicted")
	}
}

func TestCacheStoreGetExpiresEntriesAndReturnsCopy(t *testing.T) {
	store, err := openCacheStore(t.TempDir(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	key := cacheTestKey("get-expiry")
	if err := store.Put(key, "p", []byte("copy"), time.Now().Add(-time.Second).Unix()); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Get(key); ok {
		t.Fatal("expired entry was returned by Get")
	}
	if err := store.Put(key, "p", []byte("copy"), 0); err != nil {
		t.Fatal(err)
	}
	first, ok := store.Get(key)
	if !ok {
		t.Fatal("Get() unexpectedly missed")
	}
	first[0] = 'X'
	second, ok := store.Get(key)
	if !ok || string(second) != "copy" {
		t.Fatalf("Get() after caller mutation = %q, %v, want copy, true", second, ok)
	}
}

func TestCacheStoreConcurrentAccess(t *testing.T) {
	store, err := openCacheStore(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	const workers = 12
	const operations = 30
	errCh := make(chan error, workers*operations)
	var wait sync.WaitGroup
	for worker := 0; worker < workers; worker++ {
		wait.Add(1)
		go func(worker int) {
			defer wait.Done()
			for operation := 0; operation < operations; operation++ {
				key := cacheTestKey(fmt.Sprintf("worker-%d-item-%d", worker, operation))
				value := []byte(fmt.Sprintf("%d:%d", worker, operation))
				if err := store.Put(key, fmt.Sprintf("provider-%d", worker%3), value, 0); err != nil {
					errCh <- err
					continue
				}
				if actual, ok := store.Get(key); !ok || !bytes.Equal(actual, value) {
					errCh <- fmt.Errorf("Get(%s) = %q, %v", key, actual, ok)
				}
			}
		}(worker)
	}
	wait.Wait()
	close(errCh)
	for err := range errCh {
		t.Error(err)
	}
	count, _ := store.Stats()
	if want := int64(workers * operations); count != want {
		t.Fatalf("Stats() count = %d, want %d", count, want)
	}
}

func TestCacheStoreRejectsWritesAfterClose(t *testing.T) {
	store, err := openCacheStore(t.TempDir(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if err := store.Put(cacheTestKey("closed"), "p", []byte("x"), 0); !errors.Is(err, errCacheClosed) {
		t.Fatalf("Put() after Close error = %v, want %v", err, errCacheClosed)
	}
}
