package main

import (
	"encoding/json"
	"os"
	"regexp"
	"sync"
)

const (
	egressSchema      = "mytv.egress.v1"
	egressLayerHGHub  = "hghub"
	egressKindControl = "control"
	egressKindUnknown = "unknown"
)

var (
	egressWindowPattern = regexp.MustCompile(`^w-[0-9a-f]{12}$`)
	egressWriteMu       sync.Mutex
)

// egressEvent is the fixed, sanitized event shape shared by all observation
// layers. Every field is always emitted; bytes is null when unobservable.
type egressEvent struct {
	Schema   string `json:"schema"`
	Window   string `json:"window"`
	Layer    string `json:"layer"`
	Kind     string `json:"kind"`
	Requests int64  `json:"requests"`
	Bytes    *int64 `json:"bytes"`
	Blocked  int64  `json:"blocked"`
}

func activeEgressWindow() (string, bool) {
	window := os.Getenv("MYTV_EGRESS_WINDOW")
	if !egressWindowPattern.MatchString(window) {
		return "", false
	}
	return window, true
}

func emitEgressEvent(kind string, requests int64, bytes *int64, blocked int64) {
	window, ok := activeEgressWindow()
	if !ok {
		return
	}
	event := egressEvent{
		Schema:   egressSchema,
		Window:   window,
		Layer:    egressLayerHGHub,
		Kind:     kind,
		Requests: requests,
		Bytes:    bytes,
		Blocked:  blocked,
	}
	line, err := json.Marshal(event)
	if err != nil {
		return
	}
	line = append(line, '\n')
	egressWriteMu.Lock()
	defer egressWriteMu.Unlock()
	_, _ = os.Stderr.Write(line)
}

// emitUnknownEgress records one opaque egress-bearing Go boundary. DNS
// lookups, TLS probes and plugin host calls cannot distinguish media from
// control traffic or measure transferred bytes here, so they are always
// reported as unknown with null bytes. A non-zero request count avoids
// presenting an unobservable boundary as verified zero traffic.
func emitUnknownEgress() {
	emitEgressEvent(egressKindUnknown, 1, nil, 0)
}

// emitControlEgress records one fully written control-plane self-check
// response. It is only called after the HTTP handler has written every byte
// of the original health response, so the byte count reflects actual
// ResponseWriter output rather than an estimate. Failed or partial writes must
// not call this function.
func emitControlEgress(written int64) {
	if written <= 0 {
		return
	}
	emitEgressEvent(egressKindControl, 1, &written, 0)
}
