//go:build !linux

package main

import "errors"

// protectProcess is unavailable outside Linux. This implementation has no
// side effects; callers should treat the returned error as an unsupported OS.
func protectProcess() error {
	return errors.New("protectProcess: PR_SET_DUMPABLE is only supported on Linux")
}
