#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
# shellcheck source=connect.sh
source "$ROOT/connect.sh"
CONNECT_NO_JQ=1
export CONNECT_NO_JQ
assert_field() {
  local actual
  actual=$(printf '%s' "$2" | field "$1")
  [ "$actual" = "$3" ] || { printf 'FAIL field: %s\n' "$1" >&2; exit 1; }
}
assert_field route_key '{"nested":{"route_key":"wrong"},"route_key":"cisco_asa"}' cisco_asa
assert_field name '{"name":"brace } [ and escaped \"quote\""}' 'brace } [ and escaped "quote"'
assert_field enabled '{ "enabled" : true }' true
assert_field count '{"count":123}' 123
assert_field name '{"name":"a\\b\nc\td"}' $'a\\b\nc\td'
if printf '%s' '{"name":null}' | field name >/dev/null; then exit 1; fi
if printf '%s' '{"name":[]}' | field name >/dev/null; then exit 1; fi
if printf '%s' '{"name":"\u0061"}' | field name >/dev/null; then exit 1; fi
if printf '%s' '{}' | field missing >/dev/null; then exit 1; fi
if printf '%s' '{"tokens":null}' | records tokens >/dev/null; then exit 1; fi
r=$(printf '%s' '{"tokens":[{"name":"a}b","nested":{"n":1}},{"name":"b"}],"sources":[]}' | records tokens | wc -l | tr -d ' ')
[ "$r" = 2 ]
[ "$(printf '%s' '[{"name":"one"}]' | records unused | field name)" = one ]
[ "$(q $'a"b\\c\nd')" = '"a\"b\\c\nd"' ]
[ "$(printf '%s' 'a path/#?.yml' | encode_path)" = a%20path/%23%3F.yml ]
[ "$(hash_port routeros)" = 5642 ]
[ "$(hash_port custom-source)" = 5632 ]
[ "$(port_of 'http://127.0.0.1:18080/ingest')" = 18080 ]
[ "$(port_of 'http://[::1]:18080/ingest')" = 18080 ]
[ -z "$(port_of 'https://ingest.example.com/ingest')" ]
[ -z "$(port_of 'http://[::1]/ingest')" ]
is_loopback_host localhost
is_loopback_host 127.0.0.1
is_loopback_host '[::1]'
if is_loopback_host nano.example.com; then exit 1; fi
semver_valid 2.5.0-rc.1
semver_valid v2.5.0-rc.1
is_nanospool_version 2.5.0-rc.1
is_nanospool_version 2.5.0
if is_nanospool_version 2.0.38; then exit 1; fi
if semver_valid not-a-version; then exit 1; fi
host_check 127.0.0.1
host_check '[::1]'
host_check ingest.nano.example
if (host_check 'bad host' 2>/dev/null); then exit 1; fi
[ "$(format_host_port 127.0.0.1 6000)" = 127.0.0.1:6000 ]
[ "$(format_host_port ::1 6000)" = '[::1]:6000' ]
if command -v openssl >/dev/null 2>&1; then
  tmp_nb=$(mktemp -d "${TMPDIR:-/tmp}/connect-unit-nb.XXXXXXXX")
  trap 'rm -rf "$tmp_nb"' EXIT
  openssl ecparam -name prime256v1 -genkey -noout -out "$tmp_nb/k.key" 2>/dev/null
  openssl req -x509 -new -key "$tmp_nb/k.key" -subj /CN=unit-nb -not_before 20990105030405Z -not_after 20990106030405Z -out "$tmp_nb/c.crt" 2>/dev/null
  [ "$(x509_not_before_utc "$tmp_nb/c.crt")" = 20990105030405 ]
fi
printf 'PASS: JSON extraction/escaping and path units (%s)\n' "$BASH_VERSION"
