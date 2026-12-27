package main

import (
	"regexp"
	"strings"
)

var metadataLinkPattern = regexp.MustCompile(`(?i)(?:https?://|www\.)[^\s<>"']+`)
var metadataYearPattern = regexp.MustCompile(`^[0-9]{4}$`)
var metadataSensitivePathPattern = regexp.MustCompile(`(?i)(?:^|[/_.-])(token|secret|password|passwd|apikey|api-key|access[-_]?key|signature|sig|session|cookie)(?:[/_.?=-]|$)`)

// metadataText keeps ordinary prose while removing URLs supplied by plugins.
// The result is display text only and never becomes a navigation target.
func metadataText(value any, limit int) string {
	text := strings.TrimSpace(str(value))
	if text == "" {
		return ""
	}
	text = metadataLinkPattern.ReplaceAllString(text, "")
	return display(text, limit)
}

func metadataDescription(raw obj) string {
	for _, key := range []string{"description", "summary", "overview"} {
		if text := metadataText(raw[key], 1500); text != "" {
			return text
		}
	}
	return ""
}

func metadataSummary(raw obj) string {
	for _, key := range []string{"summary", "description", "overview"} {
		if text := metadataText(raw[key], 120); text != "" {
			return text
		}
	}
	return ""
}

func metadataYear(value any) (any, bool) {
	switch value := value.(type) {
	case string:
		value = strings.TrimSpace(value)
		if metadataYearPattern.MatchString(value) {
			return value, true
		}
	case int:
		if value >= 1000 && value <= 9999 {
			return value, true
		}
	case int16:
		if value >= 1000 && value <= 9999 {
			return value, true
		}
	case int32:
		if value >= 1000 && value <= 9999 {
			return value, true
		}
	case int64:
		if value >= 1000 && value <= 9999 {
			return value, true
		}
	case uint:
		if value >= 1000 && value <= 9999 {
			return value, true
		}
	case uint16:
		if value >= 1000 && value <= 9999 {
			return value, true
		}
	case uint32:
		if value >= 1000 && value <= 9999 {
			return value, true
		}
	case uint64:
		if value >= 1000 && value <= 9999 {
			return value, true
		}
	case float64:
		if value >= 1000 && value <= 9999 && value == float64(int(value)) {
			return int(value), true
		}
	case float32:
		if value >= 1000 && value <= 9999 && value == float32(int(value)) {
			return int(value), true
		}
	}
	return nil, false
}

// metadataCoverURL accepts only a public HTTPS origin without credentials or
// query parameters. DNS is intentionally not consulted during normalization.
func metadataCoverURL(raw string) string {
	raw = strings.TrimSpace(raw)
	u, host, ok := parseSafeMediaURL(raw)
	if !ok || !isSafePublicHostSyntax(host) || u.RawQuery != "" || u.Fragment != "" {
		return ""
	}
	if metadataSensitivePathPattern.MatchString(u.EscapedPath()) {
		return ""
	}
	return u.String()
}

func metadataCoverTicket(s *service, user string, p Provider, raw obj) string {
	for _, key := range []string{"cover", "image", "poster", "coverUrl", "imageUrl"} {
		value := str(raw[key])
		if resource := as(raw[key]); resource != nil {
			// Native HGhub also accepts a resource object. This path cannot
			// reproduce per-source headers or byte transformations.
			if resource["transform"] != nil || resource["headers"] != nil {
				continue
			}
			value = str(resource["url"])
		}
		if cover := metadataCoverURL(value); cover != "" {
			return s.put(user, p.ID, "cover", cover, "")
		}
	}
	return ""
}
