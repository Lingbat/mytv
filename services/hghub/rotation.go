package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// An offline, operator-reviewed permission. Never infer a suffix from a single URL.
func directChild(host, parent string) bool {
	if parent == "" || !isSafePublicHostSyntax(host) {
		return false
	}
	first, rest, found := strings.Cut(host, ".")
	return found && first != "" && rest == parent
}

func (g managerGeneration) validRotation() bool {
	parent := g.RotatingParent
	if !g.Managed || g.Private || g.grade() != "normal" || g.Pending ||
		len(g.SegmentHosts) > 0 || len(g.MediaHosts) < 2 || strings.Count(parent, ".") != 1 ||
		!isSafePublicHostSyntax(parent) || parent != strings.ToLower(parent) {
		return false
	}
	// This mode is only for same-host playlists and segments. Separate
	// segment domains require the normal exact-origin policy.
	for _, root := range g.MediaHosts {
		if !directChild(root, parent) {
			return false
		}
	}
	return true
}

func stageRotation(root, id, digest, parent string) error {
	if _, err := os.Stat(filepath.Join(root, managerStateName)); err != nil {
		return err
	}
	m, err := openManager(root, "offline", nil)
	if err != nil {
		return err
	}
	rows := m.state.Generations[id]
	i := effectiveGeneration(rows)
	if i < 0 || !rows[i].Enabled || rows[i].SHA256 != digest {
		return errors.New("source build changed")
	}
	r := &rows[i]
	r.RotatingParent = parent
	if !r.validRotation() {
		return errors.New("ineligible source or host family")
	}
	r.Revision, err = newManagerRevision()
	if err != nil {
		return err
	}
	return m.persistLocked()
}
