package main

import (
	"fmt"
	"sort"
	"strings"
)

// inventory returns an operator-reviewable list of enabled provider versions
// and the deduplicated media-host allowlist derived from the loaded registry.
func inventory(ps map[string]Provider) (string, error) {
	ids := make([]string, 0, len(ps))
	for id, p := range ps {
		if !providerIDPattern.MatchString(id) || p.ID != id {
			return "", fmt.Errorf("invalid provider ID %q", id)
		}
		if _, err := parseVersion(p.Version); err != nil {
			return "", fmt.Errorf("provider %q: invalid version", id)
		}
		ids = append(ids, id)
	}
	sort.Strings(ids)

	domainSet := make(map[string]struct{})
	for _, id := range ids {
		providerHosts := make([]string, 0, len(ps[id].MediaHosts))
		providerHostSet := make(map[string]struct{}, len(ps[id].MediaHosts))
		for _, host := range ps[id].MediaHosts {
			if _, duplicate := providerHostSet[host]; duplicate {
				continue
			}
			providerHostSet[host] = struct{}{}
			providerHosts = append(providerHosts, host)
		}
		if _, err := validateMediaHosts(providerHosts); err != nil {
			return "", fmt.Errorf("provider %q: %w", id, err)
		}
		for _, host := range providerHosts {
			domainSet[host] = struct{}{}
		}
	}
	domains := make([]string, 0, len(domainSet))
	for host := range domainSet {
		domains = append(domains, host)
	}
	sort.Strings(domains)

	var out strings.Builder
	out.WriteString("enabled providers:\n")
	for _, id := range ids {
		fmt.Fprintf(&out, "%s\t%s\n", id, ps[id].Version)
	}
	fmt.Fprintf(&out, "HGHUB_MEDIA_HOSTS=%s\n", strings.Join(domains, ","))
	return out.String(), nil
}
