package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strings"
)

func pendingHost(p Provider, host string) bool {
	_, err := validateMediaHosts([]string{host})
	if err != nil || !isSafePublicHostSyntax(host) || slices.Contains(p.MediaHosts, host) {
		return false
	}
	tld := host[strings.LastIndexByte(host, '.')+1:]
	if len(tld) < 2 {
		return false
	}
	for _, c := range tld {
		if c < 'a' || c > 'z' {
			return false
		}
	}
	return true
}

// Input is journalctl -u mytv-hghub -o cat, not a list of trusted hosts.
// Only count events matching the currently active provider and version.
func reviewHosts(ps map[string]Provider, in io.Reader, out io.Writer) error {
	scan := bufio.NewScanner(in)
	counts := map[string]int{}
	for scan.Scan() {
		fields := strings.Fields(scan.Text())
		if len(fields) != 6 || fields[2] != "mytv_candidate" {
			continue
		}
		p, ok := ps[fields[3]]
		if !ok || p.Version != fields[4] || !pendingHost(p, fields[5]) {
			continue
		}
		key := p.ID + " " + fields[5]
		counts[key]++
		if len(counts) > 4096 {
			return errors.New("too many candidates; shorten the review interval")
		}
	}
	if err := scan.Err(); err != nil {
		return err
	}
	keys := make([]string, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	rows := make([]obj, 0, len(keys))
	for _, k := range keys {
		id, host, _ := strings.Cut(k, " ")
		rows = append(rows, obj{"provider": id, "version": ps[id].Version, "host": host, "observations": counts[k], "status": "pending"})
	}
	return json.NewEncoder(out).Encode(obj{"pending": rows})
}
