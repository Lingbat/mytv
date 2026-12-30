package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"
)

const (
	hostTimeout   = 16 * time.Second
	hostMaxLine   = 2 << 20
	hostMaxSource = 2 << 20
)

var allowedHostMethods = map[string]bool{
	"home.listSection":      true,
	"home.getSections":      true,
	"search.search":         true,
	"catalog.getCategories": true,
	"catalog.list":          true,
	"media.getDetail":       true,
	"media.resolvePlayback": true,
}

// callHost imports a source in a fresh HGhub host, invokes one supported method,
// and tears down the host and its private state directory before returning.
func callHost(ctx context.Context, binary string, code []byte, id, version, method string, args map[string]any) (map[string]any, error) {
	return callRatedHost(ctx, binary, code, id, version, method, args, false)
}

func callRatedHost(ctx context.Context, binary string, code []byte, id, version, method string, args map[string]any, private bool) (map[string]any, error) {
	if strings.TrimSpace(binary) == "" || len(code) == 0 || len(code) > hostMaxSource || id == "" {
		return nil, errors.New("HGhub host request invalid")
	}
	if !allowedHostMethods[method] {
		return nil, errors.New("HGhub method not allowed")
	}
	if ctx == nil {
		return nil, errors.New("HGhub host request invalid")
	}
	emitUnknownEgress()

	callCtx, cancel := context.WithTimeout(ctx, hostTimeout)
	defer cancel()
	root, err := os.MkdirTemp("", "mytv-hghub-")
	if err != nil {
		return nil, errors.New("HGhub host unavailable")
	}
	defer os.RemoveAll(root)

	cmd := exec.CommandContext(callCtx, binary, root)
	cmd.Env = []string{"HOME=" + root, "PATH=/usr/bin:/bin", "TMPDIR=" + root}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, errors.New("HGhub host unavailable")
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, errors.New("HGhub host unavailable")
	}
	devNull, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		return nil, errors.New("HGhub host unavailable")
	}
	defer devNull.Close()
	cmd.Stderr = devNull
	if err := cmd.Start(); err != nil {
		return nil, errors.New("HGhub host unavailable")
	}
	finished := false
	defer func() {
		_ = stdin.Close()
		_ = stdout.Close()
		if !finished && cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	}()

	reader := bufio.NewReaderSize(stdout, 4096)
	ready, err := readHostJSON(callCtx, reader)
	if err != nil || ready["ready"] != true {
		return nil, errors.New("HGhub host protocol error")
	}

	importParams := map[string]any{"code": string(code), "installOnly": false, "requestId": "1"}
	if err := writeHostRequest(stdin, 1, "import", importParams); err != nil {
		return nil, errors.New("HGhub host protocol error")
	}
	importedValue, err := readHostResponse(callCtx, reader, 1)
	if err != nil {
		return nil, errors.New("HGhub import rejected")
	}
	imported, ok := importedValue.(map[string]any)
	if !ok {
		return nil, errors.New("HGhub import rejected")
	}
	meta, ok := imported["meta"].(map[string]any)
	if !ok || imported["status"] != "ready" || meta["id"] != id || meta["kind"] != "source" || meta["mature"] != private || version == "" || meta["version"] != version {
		return nil, errors.New("HGhub source is not eligible")
	}

	params := map[string]any{"id": id, "method": method, "args": args, "requestId": "2"}
	if err := writeHostRequest(stdin, 2, "call", params); err != nil {
		return nil, errors.New("HGhub host protocol error")
	}
	result, err := readHostResponse(callCtx, reader, 2)
	if err != nil {
		return nil, errors.New("HGhub call failed")
	}
	if method == "catalog.getCategories" {
		if items, isArray := result.([]any); isArray {
			return map[string]any{"items": items}, nil
		}
		value, ok := result.(map[string]any)
		if !ok {
			return nil, errors.New("HGhub response invalid")
		}
		if _, hasItems := value["items"]; !hasItems {
			return nil, errors.New("HGhub response invalid")
		}
		if _, isArray := value["items"].([]any); !isArray {
			return nil, errors.New("HGhub response invalid")
		}
		return value, nil
	}
	value, ok := result.(map[string]any)
	if !ok {
		return nil, errors.New("HGhub response invalid")
	}
	return value, nil
}

func writeHostRequest(w io.Writer, id int, action string, params map[string]any) error {
	b, err := json.Marshal(map[string]any{"id": id, "action": action, "params": params})
	if err != nil || len(b) > hostMaxLine {
		return errors.New("request encoding failed")
	}
	b = append(b, '\n')
	_, err = w.Write(b)
	return err
}

func readHostJSON(ctx context.Context, r *bufio.Reader) (map[string]any, error) {
	line, err := readHostLine(ctx, r)
	if err != nil {
		return nil, err
	}
	var result map[string]any
	if json.Unmarshal(line, &result) != nil || result == nil {
		return nil, errors.New("invalid json")
	}
	return result, nil
}

func readHostResponse(ctx context.Context, r *bufio.Reader, wantID int) (any, error) {
	response, err := readHostJSON(ctx, r)
	if err != nil || response["id"] != float64(wantID) || response["ok"] != true {
		return nil, errors.New("invalid response")
	}
	value, ok := response["value"]
	if !ok {
		return nil, errors.New("invalid value")
	}
	return value, nil
}

func readHostLine(ctx context.Context, r *bufio.Reader) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	type lineResult struct {
		line []byte
		err  error
	}
	done := make(chan lineResult, 1)
	go func() {
		line, err := readHostLineBlocking(r)
		done <- lineResult{line: line, err: err}
	}()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case result := <-done:
		return result.line, result.err
	}
}

func readHostLineBlocking(r *bufio.Reader) ([]byte, error) {
	line := make([]byte, 0, 4096)
	for {
		part, err := r.ReadSlice('\n')
		if len(line)+len(part) > hostMaxLine {
			return nil, errors.New("host output too large")
		}
		line = append(line, part...)
		if err == nil {
			return line[:len(line)-1], nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return nil, errors.New("host output unavailable")
		}
	}
}
