//go:build !linux

package main

import (
	"strings"
	"testing"
)

func TestProtectProcessReportsUnsupportedPlatform(t *testing.T) {
	err := protectProcess()
	if err == nil || !strings.Contains(err.Error(), "only supported on Linux") {
		t.Fatalf("protectProcess error = %v, want Linux unsupported error", err)
	}
}
