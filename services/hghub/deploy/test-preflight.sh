#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
preflight=$script_dir/preflight.sh
tmp=$(mktemp -d "${TMPDIR:-/tmp}/mytv-preflight-test.XXXXXX")
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

service=$tmp/hghub
host=$tmp/dev_host
registry=$tmp/registry.json
env_file=$tmp/service.env
unit=$tmp/mytv-hghub.service
secret='test-token-value-that-must-never-be-printed-0001'

cat >"$service" <<'MOCK'
#!/bin/sh
# compiled listener marker: 127.0.0.1:17896
[ "$1" = '--check' ] && [ -r "$2" ] && grep -Fq '"providers":[]' "$2"
MOCK
cat >"$host" <<'MOCK'
#!/bin/sh
exit 0
MOCK
printf '%s\n' '{"providers":[]}' >"$registry"
printf 'HGHUB_TOKEN=%s\n' "$secret" >"$env_file"
cat >"$unit" <<UNIT
[Unit]
Description=Offline test
[Service]
Type=simple
User=mytv-hghub
Group=mytv-hghub
UMask=0077
EnvironmentFile=$env_file
ExecStart=$service $host $registry
Restart=on-failure
KillMode=control-group
ProtectSystem=strict
PrivateTmp=true
NoNewPrivileges=true
UNIT
chmod 0750 "$service" "$host"
chmod 0640 "$registry" "$unit"
chmod 0600 "$env_file"

run_preflight() {
	PREFLIGHT_TEST_MODE=1 PREFLIGHT_UNIT=$unit PREFLIGHT_SERVICE=$service PREFLIGHT_HOST=$host \
	PREFLIGHT_REGISTRY=$registry PREFLIGHT_ENV=$env_file "$preflight"
}

output=$(run_preflight)
case "$output" in *"$secret"*) echo 'FAIL: token leaked in success output' >&2; exit 1 ;; esac
case "$output" in *'preflight: token configured (value hidden)'*) ;; *) echo 'FAIL: missing token success check' >&2; exit 1 ;; esac
printf '%s\n' 'PASS: valid unit, files, registry check, loopback marker, and hidden token'

if [ "$(uname -s)" = Linux ]; then
	if PREFLIGHT_UNIT=$unit PREFLIGHT_SERVICE=$service PREFLIGHT_HOST=$host \
		PREFLIGHT_REGISTRY=$registry PREFLIGHT_ENV=$env_file "$preflight" >/dev/null 2>&1; then
		echo 'FAIL: production preflight accepted a non-root-owned token file on Linux' >&2
		exit 1
	fi
	echo 'PASS: Linux production preflight rejects non-root-owned token file'
fi

chmod 0644 "$env_file"
if output=$(run_preflight 2>&1); then
	echo 'FAIL: accepted a group/world writable token file' >&2
	exit 1
fi
case "$output" in *"$secret"*) echo 'FAIL: token leaked on permission failure' >&2; exit 1 ;; esac
printf '%s\n' 'PASS: rejects exposed token file without revealing token'
chmod 0600 "$env_file"

chmod 0604 "$env_file"
if output=$(run_preflight 2>&1); then
	echo 'FAIL: accepted a 0604 token file' >&2
	exit 1
fi
case "$output" in *"$secret"*) echo 'FAIL: token leaked for 0604 mode' >&2; exit 1 ;; esac
printf '%s\n' 'PASS: rejects 0604 token file'
chmod 0600 "$env_file"

printf '%s\n' 'HGHUB_TOKEN=too-short' >"$env_file"
if output=$(run_preflight 2>&1); then
	echo 'FAIL: accepted a short token' >&2
	exit 1
fi
case "$output" in *"$secret"*|*'too-short'*) echo 'FAIL: token value leaked on validation failure' >&2; exit 1 ;; esac
printf '%s\n' 'PASS: rejects short token without revealing value'
printf 'HGHUB_TOKEN=%s\n' "$secret" >"$env_file"

printf '%s\n' '{"providers":[broken]}' >"$registry"
if run_preflight >/dev/null 2>&1; then
	echo 'FAIL: accepted an invalid registry fixture' >&2
	exit 1
fi
printf '%s\n' 'PASS: rejects failed read-only registry check'
printf '%s\n' '{"providers":[]}' >"$registry"

sed 's/^User=mytv-hghub$/User=root/' "$unit" >"$tmp/root-unit"
cp "$tmp/root-unit" "$unit"
if run_preflight >/dev/null 2>&1; then
	echo 'FAIL: accepted a root service user' >&2
	exit 1
fi
printf '%s\n' 'PASS: rejects a root Linux unit'
sed 's/^User=root$/User=mytv-hghub/' "$unit" >"$tmp/nonroot-unit"
cp "$tmp/nonroot-unit" "$unit"

chmod 0644 "$host"
if run_preflight >/dev/null 2>&1; then
	echo 'FAIL: accepted a non-executable host' >&2
	exit 1
fi
printf '%s\n' 'PASS: rejects a host without execute permission'
chmod 0750 "$host"

cat >"$service" <<'MOCK'
#!/bin/sh
# no approved listener marker
[ "$1" = '--check' ] && [ -r "$2" ]
MOCK
chmod 0750 "$service"
if run_preflight >/dev/null 2>&1; then
	echo 'FAIL: accepted a service without the loopback marker' >&2
	exit 1
fi
printf '%s\n' 'PASS: rejects a service artifact without static loopback marker'
