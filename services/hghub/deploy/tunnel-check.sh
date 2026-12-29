#!/bin/sh
# Read-only, low-cost diagnostics. Does not read credentials, start services,
# alter configuration, or contact an ECS. DNS and TCP probes target Cloudflare.
set -u

failures=0

pass() {
	printf 'PASS: %s\n' "$1"
}

fail() {
	printf 'FAIL: %s\n' "$1"
	failures=$((failures + 1))
}

skip() {
	printf 'SKIP: %s\n' "$1"
}

if command -v cloudflared >/dev/null 2>&1 && cloudflared --version >/dev/null 2>&1; then
	pass 'cloudflared executable is available'
else
	fail 'cloudflared executable is missing or cannot report its version'
fi

if command -v getent >/dev/null 2>&1; then
	dns_tool=1
else
	dns_tool=0
	fail 'getent is unavailable; DNS checks cannot run'
fi

if command -v nc >/dev/null 2>&1; then
	tcp_tool=1
elif command -v timeout >/dev/null 2>&1 && command -v bash >/dev/null 2>&1; then
	tcp_tool=2
else
	tcp_tool=0
	fail 'nc is unavailable; TCP checks cannot run'
fi

for region in region1.v2.argotunnel.com region2.v2.argotunnel.com; do
	dns_ok=0
	if [ "$dns_tool" -eq 1 ]; then
		if getent ahosts "$region" >/dev/null 2>&1; then
			dns_ok=1
			pass "DNS resolves $region"
		else
			fail "DNS lookup failed for $region"
		fi
	fi

	if [ "$tcp_tool" -eq 0 ]; then
		skip "TCP 7844 to $region (nc unavailable)"
	elif [ "$dns_ok" -eq 0 ]; then
		skip "TCP 7844 to $region (DNS lookup failed)"
	elif { [ "$tcp_tool" -eq 1 ] && nc -z -w 3 "$region" 7844; } >/dev/null 2>&1 ||
	     { [ "$tcp_tool" -eq 2 ] && timeout 5 bash -c 'exec 3<>/dev/tcp/$1/7844' bash "$region"; } >/dev/null 2>&1; then
		pass "TCP 7844 reachable at $region"
	else
		fail "TCP 7844 unavailable at $region"
	fi
done

if command -v ss >/dev/null 2>&1; then
	if ss -H -ltn 'sport = :17896' 2>/dev/null |
		awk '$4 == "127.0.0.1:17896" { found = 1 } { if ($4 != "127.0.0.1:17896") bad=1 } END { exit !found || bad }'; then
		pass 'service listens on 127.0.0.1:17896'
	else
		fail 'no listener found on 127.0.0.1:17896'
	fi
else
	fail 'ss is unavailable; loopback listener cannot be checked'
fi

if [ "$failures" -eq 0 ]; then
	printf '%s\n' 'tunnel-check: all available checks passed'
	exit 0
fi

printf 'tunnel-check: %s check(s) failed\n' "$failures" >&2
exit 1
