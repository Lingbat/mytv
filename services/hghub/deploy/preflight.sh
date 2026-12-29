#!/bin/sh
# Read-only deployment checks. This script never invokes systemctl or changes files.
set -eu
umask 077

fail() {
	printf '%s\n' "preflight: $1" >&2
	exit 1
}

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
unit_file=${PREFLIGHT_UNIT:-$script_dir/mytv-hghub.service}
service_bin=${PREFLIGHT_SERVICE:-/opt/mytv-hghub/hghub}
host_bin=${PREFLIGHT_HOST:-/opt/mytv-hghub/dev_host}
registry_file=${PREFLIGHT_REGISTRY:-/etc/mytv-hghub/registry.json}
env_file=${PREFLIGHT_ENV:-/etc/mytv-hghub/service.env}

regular_file() {
	[ -f "$1" ] && [ ! -L "$1" ] && [ -r "$1" ]
}

file_mode() {
	if stat -c '%a' "$1" >/dev/null 2>&1; then
		stat -c '%a' "$1"
	else
		stat -f '%Lp' "$1"
	fi
}

file_uid() {
	if stat -c '%u' "$1" >/dev/null 2>&1; then
		stat -c '%u' "$1"
	else
		stat -f '%u' "$1"
	fi
}

not_group_or_world_writable() {
	mode=$(file_mode "$1") || return 1
	case "$mode" in
		*[2367][0-7]|*[0-7][2367]) return 1 ;;
		*) return 0 ;;
	esac
}

regular_file "$unit_file" || fail 'unit file is missing, unreadable, or a symlink'
not_group_or_world_writable "$unit_file" || fail 'unit file permissions are too broad'
grep -Fqx '[Unit]' "$unit_file" || fail 'Linux unit is missing [Unit]'
grep -Fqx '[Service]' "$unit_file" || fail 'Linux unit is missing [Service]'
grep -Fqx 'Type=simple' "$unit_file" || fail 'unit service type is not simple'
grep -Eq '^User=[A-Za-z_][A-Za-z0-9_-]*$' "$unit_file" || fail 'unit has no dedicated service user'
grep -Fqx 'User=root' "$unit_file" && fail 'unit must not run as root'
grep -Eq '^Group=[A-Za-z_][A-Za-z0-9_-]*$' "$unit_file" || fail 'unit has no dedicated service group'
grep -Fqx 'UMask=0077' "$unit_file" || fail 'unit umask is not restrictive'
grep -Fqx "EnvironmentFile=$env_file" "$unit_file" || fail 'unit environment file does not match preflight input'
grep -Fqx "ExecStart=$service_bin $host_bin $registry_file" "$unit_file" || fail 'unit command paths do not match preflight inputs'
for directive in 'Restart=on-failure' 'KillMode=control-group' 'ProtectSystem=strict' 'PrivateTmp=true' 'NoNewPrivileges=true'; do
	grep -Fqx "$directive" "$unit_file" || fail 'unit is missing a required Linux hardening directive'
done
printf '%s\n' 'preflight: Linux unit directives and command paths ok'

regular_file "$service_bin" && [ -x "$service_bin" ] || fail 'service binary is missing or not executable'
not_group_or_world_writable "$service_bin" || fail 'service binary permissions are too broad'
regular_file "$host_bin" && [ -x "$host_bin" ] || fail 'HGhub host is missing or not executable'
not_group_or_world_writable "$host_bin" || fail 'HGhub host permissions are too broad'
regular_file "$registry_file" || fail 'registry is missing, unreadable, or a symlink'
not_group_or_world_writable "$registry_file" || fail 'registry permissions are too broad'
printf '%s\n' 'preflight: service and host executables and registry permissions ok'

# The listener is a compiled constant in this service. Never probe a socket here.
grep -aFq '127.0.0.1:17896' "$service_bin" || fail 'service binary lacks the static loopback marker'
printf '%s\n' 'preflight: static loopback marker found (no socket probe)'

# --check validates the local registry and source files without starting service.
"$service_bin" --check "$registry_file" >/dev/null 2>&1 || fail 'service registry validation failed'
printf '%s\n' 'preflight: registry content and source files ok'

regular_file "$env_file" || fail 'token environment file is missing, unreadable, or a symlink'
mode=$(file_mode "$env_file") || fail 'token environment file permissions unavailable'
[ "$mode" = 600 ] || fail 'token environment file must have mode 0600'
if [ "$(uname -s)" = Linux ] && [ "${PREFLIGHT_TEST_MODE:-0}" != 1 ] && [ "$(file_uid "$env_file")" != 0 ]; then
	fail 'token environment file must be owned by root on Linux'
fi
if ! LC_ALL=C awk '
	BEGIN { count = 0; valid = 1 }
	{
		if ($0 !~ /^HGHUB_TOKEN=[A-Za-z0-9_-]+$/) { valid = 0; next }
		count++
		token = substr($0, 13)
		if (length(token) < 32) valid = 0
	}
	END { exit !(valid && count == 1) }
' "$env_file"; then
	fail 'token environment file must contain one valid token of at least 32 characters'
fi
printf '%s\n' 'preflight: token configured (value hidden)'
