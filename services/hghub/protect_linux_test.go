//go:build linux

package main

import (
	"os"
	"os/exec"
	"syscall"
	"testing"
)

const protectProcessChildEnv = "MYTV_PROTECT_PROCESS_CHILD"

func TestProtectProcessDisablesDumpabilityInChildOnly(t *testing.T) {
	before := getDumpable(t)
	cmd := exec.Command(os.Args[0], "-test.run=^TestProtectProcessChild$", "-test.v")
	cmd.Env = append(os.Environ(), protectProcessChildEnv+"=1")
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("protectProcess child failed: %v\n%s", err, output)
	}
	if after := getDumpable(t); after != before {
		t.Fatalf("parent dumpable state changed from %d to %d", before, after)
	}
}

func TestProtectProcessChild(t *testing.T) {
	if os.Getenv(protectProcessChildEnv) != "1" {
		t.Skip("subprocess-only verification")
	}
	if err := protectProcess(); err != nil {
		t.Fatalf("protectProcess: %v", err)
	}
	if got := getDumpable(t); got != 0 {
		t.Fatalf("PR_GET_DUMPABLE = %d, want 0", got)
	}
}

func getDumpable(t *testing.T) uintptr {
	t.Helper()
	got, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, uintptr(3), 0, 0, 0, 0, 0)
	if errno != 0 {
		t.Fatalf("PR_GET_DUMPABLE: %v", errno)
	}
	return got
}
