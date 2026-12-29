package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const (
	maxRegistrySize = 1 << 20
	maxProviderCode = 2 << 20
	maxProviders    = 500
)

// Explicitly reviewed private builds only. A rating change must never make
// these IDs visible through the ordinary catalog.
var privateBuilds = map[string]string{
	"iqiyizy.source": "302b71a6ba7ad931a224ccc327ab4fc745db014837d508ee85ac997cf3d6218f",
	"zuida.source":   "907fd405119e2f292d4deeee14e4eb17ff70be2c0b85864747284cafae4c0398",
}

type Provider struct {
	RotatingParent string
	SourceID       string
	Unclassified   bool
	Managed        bool
	SegmentHosts   []string
	Revision       string
	Methods        []string
	Private        bool
	ID             string
	Name           string
	Version        string
	Code           []byte
	MediaHosts     []string
}

type registryDocument struct {
	Providers []registryEntry `json:"providers"`
}

type registryEntry struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Version    string   `json:"version"`
	File       string   `json:"file"`
	SHA256     string   `json:"sha256"`
	Enabled    bool     `json:"enabled"`
	Rating     string   `json:"rating"`
	MediaHosts []string `json:"mediaHosts"`
}

var (
	providerIDPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	versionPattern    = regexp.MustCompile(`^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$`)
)

// loadRegistry reads provider metadata and code from a local registry. When an
// ID has multiple versions, the highest enabled eligible version is selected;
// disabled and unreviewed entries therefore allow a lower version to be used.
func loadRegistry(path string) (map[string]Provider, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, fmt.Errorf("registry: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, errors.New("registry must be a regular non-symlink file")
	}
	if info.Size() > maxRegistrySize {
		return nil, fmt.Errorf("registry exceeds %d bytes", maxRegistrySize)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("open registry: %w", err)
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxRegistrySize+1))
	if err != nil {
		return nil, fmt.Errorf("read registry: %w", err)
	}
	if len(raw) > maxRegistrySize {
		return nil, fmt.Errorf("registry exceeds %d bytes", maxRegistrySize)
	}

	var doc registryDocument
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&doc); err != nil {
		return nil, fmt.Errorf("decode registry: %w", err)
	}
	if err := dec.Decode(new(any)); err != io.EOF {
		return nil, errors.New("registry contains trailing JSON")
	}
	if len(doc.Providers) > maxProviders {
		return nil, fmt.Errorf("registry has more than %d providers", maxProviders)
	}

	root, err := filepath.Abs(filepath.Dir(path))
	if err != nil {
		return nil, fmt.Errorf("resolve registry directory: %w", err)
	}
	rootInfo, err := os.Lstat(root)
	if err != nil || rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return nil, errors.New("registry directory must be a non-symlink directory")
	}

	seen := make(map[string]bool, len(doc.Providers))
	byID := make(map[string][]Provider)
	totalBytes := 0
	for i, entry := range doc.Providers {
		if !providerIDPattern.MatchString(entry.ID) {
			return nil, fmt.Errorf("provider %d has invalid id", i)
		}
		version, err := parseVersion(entry.Version)
		if err != nil {
			return nil, fmt.Errorf("provider %q: %w", entry.ID, err)
		}
		key := entry.ID + "\x00" + entry.Version
		if seen[key] {
			return nil, fmt.Errorf("duplicate provider version %q %q", entry.ID, entry.Version)
		}
		seen[key] = true
		if !entry.Enabled {
			continue
		}
		pinned, private := privateBuilds[entry.ID]
		if private && (entry.Rating != "adult" || pinned != entry.SHA256) {
			return nil, fmt.Errorf("private provider %q requires approved rating and build", entry.ID)
		}
		if !private && entry.Rating != "normal" {
			continue
		}
		if len(entry.Name) > 120 || len(entry.Version) > 40 || strings.TrimSpace(entry.Name) == "" || strings.IndexFunc(entry.Name, func(r rune) bool {
			return r < 0x20 || r == 0x7f
		}) >= 0 {
			return nil, fmt.Errorf("provider %q has invalid name", entry.ID)
		}
		if !validSHA256(entry.SHA256) {
			return nil, fmt.Errorf("provider %q has invalid sha256", entry.ID)
		}
		hosts, err := validateMediaHosts(entry.MediaHosts)
		if err != nil {
			return nil, fmt.Errorf("provider %q: %w", entry.ID, err)
		}

		codePath, err := resolveProviderPath(root, entry.File)
		if err != nil {
			return nil, fmt.Errorf("provider %q: %w", entry.ID, err)
		}
		code, err := readProviderCode(codePath)
		if err != nil {
			return nil, fmt.Errorf("provider %q: %w", entry.ID, err)
		}
		totalBytes += len(code)
		if totalBytes > 32<<20 || len(byID) >= 40 && len(byID[entry.ID]) == 0 {
			return nil, errors.New("active registry exceeds 40 providers or 32 MiB")
		}
		digest := sha256.Sum256(code)
		if !strings.EqualFold(hex.EncodeToString(digest[:]), entry.SHA256) {
			return nil, fmt.Errorf("provider %q version %q sha256 mismatch", entry.ID, entry.Version)
		}
		byID[entry.ID] = append(byID[entry.ID], Provider{
			ID: entry.ID, Name: entry.Name, Version: version.raw,
			Code: code, MediaHosts: hosts, Private: private,
		})
	}

	result := make(map[string]Provider, len(byID))
	for id, versions := range byID {
		sort.Slice(versions, func(i, j int) bool {
			return compareVersions(versions[i].Version, versions[j].Version) > 0
		})
		result[id] = versions[0]
	}
	return result, nil
}

func validSHA256(s string) bool {
	if len(s) != sha256.Size*2 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func resolveProviderPath(root, name string) (string, error) {
	if name == "" || filepath.IsAbs(name) {
		return "", errors.New("provider file must be a relative path")
	}
	clean := filepath.Clean(name)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", errors.New("provider file escapes registry directory")
	}
	full := filepath.Join(root, clean)
	if rel, err := filepath.Rel(root, full); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", errors.New("provider file escapes registry directory")
	}
	current := root
	parts := strings.Split(clean, string(filepath.Separator))
	for i, part := range parts {
		current = filepath.Join(current, part)
		st, err := os.Lstat(current)
		if err != nil {
			return "", fmt.Errorf("inspect provider file: %w", err)
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("provider file path contains a symlink")
		}
		if i < len(parts)-1 && !st.IsDir() {
			return "", errors.New("provider file parent is not a directory")
		}
		if i == len(parts)-1 && !st.Mode().IsRegular() {
			return "", errors.New("provider file must be regular")
		}
	}
	return full, nil
}

func readProviderCode(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("open provider file: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat provider file: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() > maxProviderCode {
		return nil, fmt.Errorf("provider file must be regular and at most %d bytes", maxProviderCode)
	}
	code, err := io.ReadAll(io.LimitReader(f, maxProviderCode+1))
	if err != nil {
		return nil, fmt.Errorf("read provider file: %w", err)
	}
	if len(code) > maxProviderCode {
		return nil, fmt.Errorf("provider file exceeds %d bytes", maxProviderCode)
	}
	return code, nil
}

func validateMediaHosts(hosts []string) ([]string, error) {
	if len(hosts) == 0 || len(hosts) > 100 {
		return nil, errors.New("mediaHosts must contain 1..100 concrete hostnames")
	}
	seen := make(map[string]bool, len(hosts))
	out := make([]string, len(hosts))
	for i, host := range hosts {
		if host != strings.ToLower(host) || len(host) > 253 || strings.HasSuffix(host, ".") || strings.ContainsAny(host, ":/@*?[]\\%") {
			return nil, fmt.Errorf("invalid media host %q", host)
		}
		if net.ParseIP(host) != nil || strings.Contains(host, "..") {
			return nil, fmt.Errorf("media host %q must be a DNS hostname", host)
		}
		labels := strings.Split(host, ".")
		if len(labels) < 2 {
			return nil, fmt.Errorf("media host %q must be a fully qualified hostname", host)
		}
		for _, label := range labels {
			if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
				return nil, fmt.Errorf("invalid media host %q", host)
			}
			for _, c := range label {
				if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
					return nil, fmt.Errorf("invalid media host %q", host)
				}
			}
		}
		if host == "localhost.localdomain" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
			return nil, fmt.Errorf("media host %q is reserved for local use", host)
		}
		if seen[host] {
			return nil, fmt.Errorf("duplicate media host %q", host)
		}
		seen[host] = true
		out[i] = host
	}
	return out, nil
}

type parsedVersion struct {
	raw        string
	major      uint64
	minor      uint64
	patch      uint64
	prerelease string
}

func parseVersion(s string) (parsedVersion, error) {
	m := versionPattern.FindStringSubmatch(s)
	if m == nil {
		return parsedVersion{}, fmt.Errorf("invalid version %q", s)
	}
	var v parsedVersion
	var err error
	if v.major, err = parseUint(m[1]); err != nil {
		return parsedVersion{}, fmt.Errorf("invalid version %q", s)
	}
	if v.minor, err = parseUint(m[2]); err != nil {
		return parsedVersion{}, fmt.Errorf("invalid version %q", s)
	}
	if v.patch, err = parseUint(m[3]); err != nil {
		return parsedVersion{}, fmt.Errorf("invalid version %q", s)
	}
	v.raw, v.prerelease = s, m[4]
	return v, nil
}

func parseUint(s string) (uint64, error) {
	var n uint64
	for _, c := range s {
		if c < '0' || c > '9' || n > (^uint64(0)-uint64(c-'0'))/10 {
			return 0, errors.New("invalid numeric version component")
		}
		n = n*10 + uint64(c-'0')
	}
	return n, nil
}

func compareVersions(a, b string) int {
	x, _ := parseVersion(a)
	y, _ := parseVersion(b)
	if x.major != y.major {
		if x.major > y.major {
			return 1
		}
		return -1
	}
	if x.minor != y.minor {
		if x.minor > y.minor {
			return 1
		}
		return -1
	}
	if x.patch != y.patch {
		if x.patch > y.patch {
			return 1
		}
		return -1
	}
	if x.prerelease == y.prerelease {
		return 0
	}
	if x.prerelease == "" {
		return 1
	}
	if y.prerelease == "" {
		return -1
	}
	return comparePrerelease(x.prerelease, y.prerelease)
}

func comparePrerelease(a, b string) int {
	x, y := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(x) && i < len(y); i++ {
		xn, xe := parseUint(x[i])
		yn, ye := parseUint(y[i])
		switch {
		case xe == nil && ye == nil:
			if xn != yn {
				if xn > yn {
					return 1
				}
				return -1
			}
		case xe == nil:
			return -1
		case ye == nil:
			return 1
		case x[i] != y[i]:
			if x[i] > y[i] {
				return 1
			}
			return -1
		}
	}
	if len(x) > len(y) {
		return 1
	}
	if len(x) < len(y) {
		return -1
	}
	return 0
}
