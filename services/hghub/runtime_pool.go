package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	runtimePoolMax     = 8
	runtimeIdleAfter   = 5 * time.Minute
	runtimeStopWait    = 250 * time.Millisecond
	runtimePoolTempTag = "mytv-hghub-private-"
)

var errRuntimePoolClosed = errors.New("HGhub runtime pool closed")

// runtimePool keeps one original dev_host stdio session per user, provider and
// provider generation. Ordinary users get stable directories below root so a
// new pool can reopen the same host state. Private identities contain a NUL
// and always use a temporary directory.
type runtimePool struct {
	binary string
	root   string

	mu        sync.Mutex
	closed    bool
	runs      map[string]*pooledRuntime
	starts    map[string]*runtimeStart
	dirGates  map[string]chan struct{}
	startWait sync.WaitGroup
	stop      chan struct{}
	done      chan struct{}
}

type runtimeStart struct {
	key      string
	user     string
	provider Provider
	revision string
	ctx      context.Context
	cancel   context.CancelFunc
	done     chan struct{}
	err      error
	run      *pooledRuntime
	canceled bool
	closed   bool
}

type pooledRuntime struct {
	key      string
	id       string
	user     string
	provider Provider
	root     string
	private  bool

	gate     chan struct{}
	seq      int
	activeN  atomic.Int64
	lastUsed atomic.Int64
	dead     atomic.Bool

	cmd      *exec.Cmd
	stdin    io.WriteCloser
	stdout   io.ReadCloser
	reader   *bufio.Reader
	waitDone chan struct{}
	killOnce sync.Once
	stopOnce sync.Once
	dirOnce  sync.Once
	dirGate  chan struct{}
	dirDone  func()
	stopped  chan struct{}
}

// newRuntimePool creates a pool. root is the persistent base directory for
// ordinary users. An empty root is made temporary and therefore has no
// cross-pool recovery property.
func newRuntimePool(binary, root string) *runtimePool {
	p := &runtimePool{
		binary: binary, root: root, runs: make(map[string]*pooledRuntime),
		starts: make(map[string]*runtimeStart), dirGates: make(map[string]chan struct{}),
		stop: make(chan struct{}), done: make(chan struct{}),
	}
	go p.reapIdle()
	return p
}

func (p *runtimePool) Call(ctx context.Context, user string, provider Provider, method string, args obj) (obj, error) {
	if ctx == nil || strings.TrimSpace(p.binary) == "" || user == "" {
		return nil, errors.New("HGhub runtime request invalid")
	}
	if len(provider.Code) == 0 || len(provider.Code) > hostMaxSource || provider.ID == "" || provider.Version == "" {
		return nil, errors.New("HGhub runtime request invalid")
	}
	if !allowedHostMethods[method] {
		return nil, errors.New("HGhub method not allowed")
	}
	emitUnknownEgress()

	callCtx, cancel := context.WithTimeout(ctx, hostTimeout)
	defer cancel()
	revision := providerGeneration(provider)
	key := runtimeKey(user, provider.ID, revision)
	run, err := p.acquire(callCtx, key, user, provider, revision)
	if err != nil {
		return nil, err
	}
	defer run.activeN.Add(-1)
	result, err := run.call(callCtx, method, args)
	if err != nil {
		p.removeIfSame(key, run)
		return nil, err
	}
	return result, nil
}

func (p *runtimePool) acquire(ctx context.Context, key, user string, provider Provider, revision string) (*pooledRuntime, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, errRuntimePoolClosed
	}
	if run := p.runs[key]; run != nil && !run.dead.Load() {
		run.activeN.Add(1)
		p.mu.Unlock()
		return run, nil
	}
	if start := p.starts[key]; start != nil {
		done := start.done
		p.mu.Unlock()
		select {
		case <-done:
			p.mu.Lock()
			if start.err != nil {
				err := start.err
				p.mu.Unlock()
				return nil, err
			}
			if p.runs[key] != start.run || start.run == nil || start.run.dead.Load() {
				p.mu.Unlock()
				return nil, errors.New("HGhub runtime invalidated")
			}
			start.run.activeN.Add(1)
			run := start.run
			p.mu.Unlock()
			return run, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	var evicted []*pooledRuntime
	if old := p.runs[key]; old != nil {
		delete(p.runs, key)
		evicted = append(evicted, old)
	}
	if len(p.runs)+len(p.starts) >= runtimePoolMax {
		var oldestKey string
		var oldest *pooledRuntime
		for candidateKey, candidate := range p.runs {
			if candidate.active() == 0 && (oldest == nil || candidate.usedAt().Before(oldest.usedAt())) {
				oldestKey, oldest = candidateKey, candidate
			}
		}
		if oldest != nil {
			delete(p.runs, oldestKey)
			evicted = append(evicted, oldest)
		}
		if len(p.runs)+len(p.starts) >= runtimePoolMax {
			p.mu.Unlock()
			for _, old := range evicted {
				old.stop()
			}
			return nil, errors.New("HGhub runtime pool busy")
		}
	}
	startCtx, cancel := context.WithTimeout(context.Background(), hostTimeout)
	start := &runtimeStart{key: key, user: user, provider: provider, revision: revision, ctx: startCtx, cancel: cancel, done: make(chan struct{})}
	p.starts[key] = start
	gate := p.dirGateLocked(key)
	p.startWait.Add(1)
	p.mu.Unlock()
	for _, old := range evicted {
		old.stop()
	}
	go p.launch(start, gate)
	select {
	case <-start.done:
		p.mu.Lock()
		if start.err != nil {
			err := start.err
			p.mu.Unlock()
			return nil, err
		}
		if p.runs[key] != start.run || start.run == nil || start.run.dead.Load() {
			p.mu.Unlock()
			return nil, errors.New("HGhub runtime invalidated")
		}
		start.run.activeN.Add(1)
		run := start.run
		p.mu.Unlock()
		return run, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (p *runtimePool) dirGateLocked(key string) chan struct{} {
	gate := p.dirGates[key]
	if gate == nil {
		gate = make(chan struct{}, 1)
		p.dirGates[key] = gate
	}
	return gate
}

func (p *runtimePool) launch(start *runtimeStart, gate chan struct{}) {
	defer p.startWait.Done()
	defer start.cancel()
	var run *pooledRuntime
	var err error
	select {
	case gate <- struct{}{}:
		run, err = newPooledRuntime(start.ctx, p.binary, p.root, start.key, start.user, start.provider, start.revision)
		if run != nil {
			run.dirGate = gate
			run.dirDone = func() { p.releaseDir(start.key, gate) }
		} else {
			p.releaseDir(start.key, gate)
		}
	case <-start.ctx.Done():
		err = start.ctx.Err()
	}
	p.finishStart(start, run, err)
}

func (p *runtimePool) finishStart(start *runtimeStart, run *pooledRuntime, err error) {
	p.mu.Lock()
	valid := !p.closed && !start.canceled && p.starts[start.key] == start
	published := valid && err == nil && run != nil && !run.dead.Load()
	if published {
		p.runs[start.key] = run
		delete(p.starts, start.key)
		start.run = run
		start.err = nil
	} else {
		if p.starts[start.key] == start {
			delete(p.starts, start.key)
		}
		if err == nil {
			err = errors.New("HGhub runtime invalidated")
		}
		if start.err == nil {
			start.err = err
		}
	}
	if !start.closed {
		start.closed = true
		close(start.done)
	}
	p.mu.Unlock()
	if !published && run != nil {
		run.stop()
	}
}

func (p *runtimePool) cancelStartLocked(start *runtimeStart) {
	if start.canceled {
		return
	}
	start.canceled = true
	start.err = errors.New("HGhub runtime invalidated")
	start.cancel()
	if p.starts[start.key] == start {
		delete(p.starts, start.key)
	}
	if !start.closed {
		start.closed = true
		close(start.done)
	}
}

func (p *runtimePool) releaseDir(key string, gate chan struct{}) {
	<-gate
	p.mu.Lock()
	if p.dirGates[key] == gate && p.runs[key] == nil && p.starts[key] == nil {
		delete(p.dirGates, key)
	}
	p.mu.Unlock()
}

func (p *runtimePool) removeIfSame(key string, run *pooledRuntime) {
	p.mu.Lock()
	if p.runs[key] == run {
		delete(p.runs, key)
	}
	p.mu.Unlock()
	run.stop()
}

// Revoke removes all runtime generations belonging to user. Passing a base
// user also revokes its private NUL-scoped identities.
func (p *runtimePool) Revoke(user string) {
	p.mu.Lock()
	var removed []*pooledRuntime
	for key, run := range p.runs {
		if run.user == user || (strings.IndexByte(user, 0) < 0 && strings.HasPrefix(run.user, user+"\x00")) {
			delete(p.runs, key)
			removed = append(removed, run)
		}
	}
	for key, start := range p.starts {
		if start.user == user || (strings.IndexByte(user, 0) < 0 && strings.HasPrefix(start.user, user+"\x00")) {
			delete(p.starts, key)
			p.cancelStartLocked(start)
		}
	}
	p.mu.Unlock()
	for _, run := range removed {
		run.stop()
	}
}

// Drop accepts either the opaque runtime key or a provider ID. The latter is
// useful when the caller invalidates every user runtime for a retired source.
func (p *runtimePool) Drop(id string) {
	p.mu.Lock()
	var removed []*pooledRuntime
	for key, run := range p.runs {
		if key == id || run.id == id || run.provider.ID == id {
			delete(p.runs, key)
			removed = append(removed, run)
		}
	}
	for key, start := range p.starts {
		if key == id || start.provider.ID == id {
			delete(p.starts, key)
			p.cancelStartLocked(start)
		}
	}
	p.mu.Unlock()
	for _, run := range removed {
		run.stop()
	}
}

func (p *runtimePool) Close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	close(p.stop)
	for key, start := range p.starts {
		delete(p.starts, key)
		p.cancelStartLocked(start)
	}
	removed := make([]*pooledRuntime, 0, len(p.runs))
	for key, run := range p.runs {
		delete(p.runs, key)
		removed = append(removed, run)
	}
	p.mu.Unlock()
	<-p.done
	for _, run := range removed {
		run.stop()
	}
	p.startWait.Wait()
}

func (p *runtimePool) reapIdle() {
	defer close(p.done)
	ticker := time.NewTicker(runtimeIdleAfter / 2)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			p.reapIdleOnce()
		case <-p.stop:
			return
		}
	}
}

func (p *runtimePool) reapIdleOnce() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	var removed []*pooledRuntime
	for key, run := range p.runs {
		if run.active() == 0 && time.Since(run.usedAt()) >= runtimeIdleAfter {
			delete(p.runs, key)
			removed = append(removed, run)
		}
	}
	p.mu.Unlock()
	for _, run := range removed {
		run.stop()
	}
}

func newPooledRuntime(ctx context.Context, binary, baseRoot, key, user string, provider Provider, revision string) (*pooledRuntime, error) {
	private := strings.IndexByte(user, 0) >= 0
	root, err := runtimeRoot(baseRoot, key, private)
	if err != nil {
		return nil, errors.New("HGhub runtime unavailable")
	}
	cmd := exec.Command(binary, root)
	cmd.Env = []string{"HOME=" + root, "PATH=/usr/bin:/bin", "TMPDIR=" + root}
	cmd.Stderr = io.Discard
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cleanupRuntimeRoot(root, private)
		return nil, errors.New("HGhub runtime unavailable")
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cleanupRuntimeRoot(root, private)
		return nil, errors.New("HGhub runtime unavailable")
	}
	if err := cmd.Start(); err != nil {
		cleanupRuntimeRoot(root, private)
		return nil, errors.New("HGhub runtime unavailable")
	}
	run := &pooledRuntime{
		key: key, id: key, user: user, provider: provider, root: root, private: private,
		gate: make(chan struct{}, 1), cmd: cmd, stdin: stdin, stdout: stdout,
		reader: bufio.NewReaderSize(stdout, 4096), waitDone: make(chan struct{}), stopped: make(chan struct{}),
	}
	run.lastUsed.Store(time.Now().UnixNano())
	go func() {
		_ = cmd.Wait()
		run.dead.Store(true)
		close(run.waitDone)
	}()
	if err := run.withCancellation(ctx, func() error {
		ready, err := readHostJSON(ctx, run.reader)
		if err != nil || ready["ready"] != true {
			return errors.New("HGhub host protocol error")
		}
		if err := writeHostRequest(run.stdin, 1, "import", map[string]any{"code": string(provider.Code), "installOnly": false, "requestId": "1"}); err != nil {
			return errors.New("HGhub host protocol error")
		}
		value, err := readHostResponse(ctx, run.reader, 1)
		if err != nil {
			return errors.New("HGhub import rejected")
		}
		imported, ok := value.(map[string]any)
		meta, metaOK := imported["meta"].(map[string]any)
		if !ok || !metaOK || imported["status"] != "ready" || meta["id"] != provider.nativeID() || meta["kind"] != "source" || meta["mature"] != (provider.Private && !provider.Unclassified) || meta["version"] != provider.Version || revision == "" {
			return errors.New("HGhub source is not eligible")
		}
		return nil
	}); err != nil {
		run.stop()
		return nil, err
	}
	return run, nil
}

func (r *pooledRuntime) call(ctx context.Context, method string, args obj) (obj, error) {
	select {
	case r.gate <- struct{}{}:
		defer func() { <-r.gate }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	r.lastUsed.Store(time.Now().UnixNano())
	if r.dead.Load() {
		return nil, errors.New("HGhub runtime unavailable")
	}
	requestID := r.seq + 2
	r.seq++
	var value any
	err := r.withCancellation(ctx, func() error {
		if err := writeHostRequest(r.stdin, requestID, "call", map[string]any{"id": r.provider.nativeID(), "method": method, "args": args, "requestId": stringID(requestID)}); err != nil {
			return errors.New("HGhub host protocol error")
		}
		var err error
		value, err = readHostResponse(ctx, r.reader, requestID)
		if err != nil {
			return errors.New("HGhub call failed")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if method == "catalog.getCategories" {
		if items, ok := value.([]any); ok {
			return obj{"items": items}, nil
		}
		result, ok := value.(map[string]any)
		if !ok || result["items"] == nil {
			return nil, errors.New("HGhub response invalid")
		}
		if _, ok := result["items"].([]any); !ok {
			return nil, errors.New("HGhub response invalid")
		}
		return result, nil
	}
	result, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("HGhub response invalid")
	}
	return result, nil
}

func (r *pooledRuntime) withCancellation(ctx context.Context, fn func() error) error {
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		select {
		case <-ctx.Done():
			r.stopProcess()
		case <-stop:
		}
	}()
	err := fn()
	close(stop)
	<-done
	if ctx.Err() != nil {
		r.dead.Store(true)
		return ctx.Err()
	}
	return err
}

func (r *pooledRuntime) stopProcess() {
	r.killOnce.Do(func() {
		r.dead.Store(true)
		_ = r.stdin.Close()
		_ = r.stdout.Close()
		if r.cmd.Process != nil {
			_ = r.cmd.Process.Kill()
		}
	})
}

func (r *pooledRuntime) stop() {
	r.stopOnce.Do(func() {
		r.stopProcess()
		go func() {
			<-r.waitDone
			cleanupRuntimeRoot(r.root, r.private)
			if r.dirDone != nil {
				r.dirOnce.Do(r.dirDone)
			}
			close(r.stopped)
		}()
	})
	select {
	case <-r.stopped:
	case <-time.After(runtimeStopWait):
	}
}

func (r *pooledRuntime) active() int {
	return int(r.activeN.Load())
}

func (r *pooledRuntime) usedAt() time.Time {
	return time.Unix(0, r.lastUsed.Load())
}

func runtimeRoot(baseRoot, key string, private bool) (string, error) {
	if private {
		return os.MkdirTemp("", runtimePoolTempTag)
	}
	if strings.TrimSpace(baseRoot) == "" {
		return os.MkdirTemp("", "mytv-hghub-runtime-")
	}
	if err := storageDirectory(baseRoot); err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(key))
	root := baseRoot + string(os.PathSeparator) + hex.EncodeToString(sum[:])
	if err := storageDirectory(root); err != nil {
		return "", err
	}
	return root, nil
}

func cleanupRuntimeRoot(root string, private bool) {
	if private && root != "" {
		_ = os.RemoveAll(root)
	}
}

func runtimeKey(user, providerID, revision string) string {
	return user + "\x00" + providerID + "\x00" + revision
}

func stringID(id int) string {
	return strconv.Itoa(id)
}

// providerGeneration uses the controller's generation when present. The
// version fallback keeps hand-built providers usable in local tests.
func providerGeneration(provider Provider) string {
	if provider.Revision != "" {
		return provider.Revision
	}
	return provider.Version
}

func storageDirectory(path string) error {
	if err := os.MkdirAll(path, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return errors.New("invalid runtime directory")
	}
	return nil
}
