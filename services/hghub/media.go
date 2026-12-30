package main

import (
	"context"
	"errors"
	"net"
	"net/url"
	"strings"
)

var errNoSafeDirectStream = errors.New("no safe direct stream")

type mediaStreamFailure struct {
	code  string
	host  string
	cause error
}

func (e *mediaStreamFailure) Error() string { return errNoSafeDirectStream.Error() }

func (e *mediaStreamFailure) Unwrap() []error {
	if e.cause != nil {
		return []error{errNoSafeDirectStream, e.cause}
	}
	return []error{errNoSafeDirectStream}
}

// mediaFailure returns a small, safe diagnostic classification. The host is
// populated only for a structurally safe, unregistered public DNS name.
func mediaFailure(err error) (code, host string) {
	var failure *mediaStreamFailure
	if errors.As(err, &failure) {
		return failure.code, failure.host
	}
	return "unsupported", ""
}

// directStream extracts one safe direct stream from an HPP resolvePlayback
// response. It deliberately makes no HTTP requests and never returns headers.
func directStream(ctx context.Context, raw map[string]any, mediaHosts []string) (map[string]any, error) {
	return directStreamWithLookup(ctx, raw, mediaHosts, net.DefaultResolver.LookupIPAddr)
}

type ipLookup func(context.Context, string) ([]net.IPAddr, error)

func directStreamWithLookup(ctx context.Context, raw map[string]any, mediaHosts []string, lookup ipLookup) (map[string]any, error) {
	return selectDirect(ctx, raw, mediaHosts, "", lookup)
}
func selectDirect(ctx context.Context, raw obj, mediaHosts []string, parent string, lookup ipLookup) (obj, error) {
	if ctx == nil || lookup == nil {
		return nil, newMediaStreamFailure("unsupported", "", nil)
	}
	if err := ctx.Err(); err != nil {
		return nil, newMediaStreamFailure("dns_failed", "", err)
	}
	allowed := make(map[string]struct{}, len(mediaHosts))
	for _, host := range mediaHosts {
		if h, ok := normalizeMediaHost(host); ok {
			allowed[h] = struct{}{}
		}
	}
	streams, ok := raw["streams"].([]any)
	if !ok {
		return nil, newMediaStreamFailure("unsupported", "", nil)
	}
	var best *mediaStreamFailure
	remember := func(failure *mediaStreamFailure) {
		if best == nil || mediaFailurePriority(failure.code) > mediaFailurePriority(best.code) {
			best = failure
		}
	}
	for _, item := range streams {
		stream, ok := item.(map[string]any)
		if !ok {
			remember(newMediaStreamFailure("unsupported", "", nil))
			continue
		}
		if kind, exists := stream["kind"]; exists {
			k, ok := kind.(string)
			if !ok || (k != "" && k != "media") {
				remember(newMediaStreamFailure("unsupported", "", nil))
				continue
			}
		}
		// Any transforms field is outside the direct-only contract, even if empty.
		if _, hasTransforms := stream["transforms"]; hasTransforms {
			remember(newMediaStreamFailure("unsupported", "", nil))
			continue
		}
		if !safeHintHeaders(stream) {
			remember(newMediaStreamFailure("unsupported", "", nil))
			continue
		}
		format, ok := stream["format"].(string)
		if !ok || (format != "hls" && format != "progressive") {
			remember(newMediaStreamFailure("unsupported", "", nil))
			continue
		}
		rawURL, ok := stream["url"].(string)
		if !ok {
			remember(newMediaStreamFailure("unsupported", "", nil))
			continue
		}
		u, host, ok := parseSafeMediaURL(rawURL)
		if !ok {
			remember(newMediaStreamFailure("unsupported", "", nil))
			continue
		}
		if _, ok := allowed[host]; !ok && !directChild(host, parent) {
			if isSafePublicHostSyntax(host) {
				remember(newMediaStreamFailure("host_not_allowed", host, nil))
			} else {
				remember(newMediaStreamFailure("unsupported", "", nil))
			}
			continue
		}
		emitUnknownEgress()
		ips, err := lookup(ctx, host)
		if err != nil || len(ips) == 0 {
			remember(newMediaStreamFailure("dns_failed", "", err))
			continue
		}
		allPublic := true
		for _, addr := range ips {
			if addr.Zone != "" || !isPublicMediaIP(addr.IP) {
				allPublic = false
				break
			}
		}
		if !allPublic {
			remember(newMediaStreamFailure("unsafe_address", "", nil))
			continue
		}
		return map[string]any{"mode": "direct", "url": u.String(), "format": format}, nil
	}
	if best == nil {
		best = newMediaStreamFailure("unsupported", "", nil)
	}
	return nil, best
}

func newMediaStreamFailure(code, host string, cause error) *mediaStreamFailure {
	return &mediaStreamFailure{code: code, host: host, cause: cause}
}

func mediaFailurePriority(code string) int {
	switch code {
	case "unsafe_address":
		return 4
	case "dns_failed":
		return 3
	case "host_not_allowed":
		return 2
	default:
		return 1
	}
}

// safeHintHeaders accepts only harmless metadata that HPP may use as a clue.
// These values are never copied into the result or used for an HTTP request.
func safeHintHeaders(stream map[string]any) bool {
	value, exists := stream["headers"]
	if !exists {
		return true
	}
	var headers map[string]any
	switch h := value.(type) {
	case map[string]any:
		headers = h
	case map[string]string:
		headers = make(map[string]any, len(h))
		for key, v := range h {
			headers[key] = v
		}
	default:
		return false
	}
	for key, value := range headers {
		switch strings.ToLower(key) {
		case "referer", "origin", "user-agent":
		default:
			return false
		}
		text, ok := value.(string)
		if !ok || len(text) > 8192 {
			return false
		}
		for _, r := range text {
			if r < 0x20 || r == 0x7f {
				return false
			}
		}
	}
	return true
}

func safeMediaURL(raw string, allowed map[string]struct{}) (*url.URL, string, bool) {
	u, host, ok := parseSafeMediaURL(raw)
	if !ok {
		return nil, "", false
	}
	if _, ok := allowed[host]; !ok {
		return nil, "", false
	}
	return u, host, true
}

func parseSafeMediaURL(raw string) (*url.URL, string, bool) {
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.Scheme != "https" || u.Opaque != "" || u.User != nil || u.Fragment != "" {
		return nil, "", false
	}
	if u.RawQuery != "" && strings.ContainsAny(u.RawQuery, "\r\n") {
		return nil, "", false
	}
	if strings.ContainsAny(raw, "\\\r\n\t") {
		return nil, "", false
	}
	if port := u.Port(); port != "" && port != "443" {
		return nil, "", false
	}
	host, ok := normalizeMediaHost(u.Hostname())
	if !ok {
		return nil, "", false
	}
	if net.ParseIP(host) != nil {
		return nil, "", false
	}
	return u, host, true
}

func isSafePublicHostSyntax(host string) bool {
	if _, ok := normalizeMediaHost(host); !ok {
		return false
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return false
	}
	for _, suffix := range []string{"localhost", "local", "internal", "test", "invalid", "example", "home.arpa"} {
		if host == suffix || strings.HasSuffix(host, "."+suffix) {
			return false
		}
	}
	return true
}

func normalizeMediaHost(host string) (string, bool) {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if len(host) == 0 || len(host) > 253 || net.ParseIP(host) != nil {
		return "", false
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return "", false
		}
		for _, r := range label {
			if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') {
				return "", false
			}
		}
	}
	return host, true
}

func isPublicMediaIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
		if !ip.IsGlobalUnicast() {
			return false
		}
		for _, cidr := range []string{
			"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
			"169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
			"192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
			"203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
		} {
			if ipInCIDR(ip, cidr) {
				return false
			}
		}
		return true
	}
	if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	for _, cidr := range []string{
		"::/128", "::1/128", "::ffff:0:0/96", "64:ff9b:1::/48", "100::/64",
		"2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20", "fc00::/7",
		"fe80::/10", "ff00::/8",
	} {
		if ipInCIDR(ip, cidr) {
			return false
		}
	}
	return true
}

func ipInCIDR(ip net.IP, cidr string) bool {
	_, network, err := net.ParseCIDR(cidr)
	return err == nil && network.Contains(ip)
}
