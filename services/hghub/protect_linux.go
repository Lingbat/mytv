//go:build linux

package main

import "syscall"

const prSetDumpable = 4

// protectProcess marks only the calling process non-dumpable. It does not
// change any system-wide setting and is intentionally not called from init.
func protectProcess() error {
	_, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, uintptr(prSetDumpable), 0, 0, 0, 0, 0)
	if errno != 0 {
		return errno
	}
	return nil
}
