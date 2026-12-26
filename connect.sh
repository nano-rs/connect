#!/usr/bin/env bash
# nano-connect: standalone Bash 3.2+ client. Apache-2.0.
# Never enable xtrace: credentials pass through shell variables and private files.
set +x
set -euo pipefail
umask 077
VERSION=0.6.0
VECTOR_IMAGE='timberio/vector:0.59.0-alpine@sha256:0e36bc2a290039e9b6a5e92f04bd2f133223506f72d09682c1df16c015172b7a'
fail() { printf 'connect: %s\n' "$*" >&2; exit 1; }
note() { if [ -t 1 ] && [ -z "${NO_COLOR+x}" ]; then printf '\033[36m%s\033[0m\n' "$*"; else printf '%s\n' "$*"; fi; }
# Known API field extractor: no evaluation, no external JSON runtime. Only
# immediate scalar fields are accepted; arrays/objects have a separate scanner.
# Unicode escapes are deliberately refused without jq rather than mis-decoded.
field() {
  if command -v jq >/dev/null 2>&1 && [ "${CONNECT_NO_JQ:-0}" != 1 ]; then
    jq -er --arg k "$1" 'if has($k) and .[$k] != null then .[$k] | if type == "string" or type == "boolean" or type == "number" then tostring else empty end else empty end' 2>/dev/null
  else
    # Linear scan: characters come from one split() (awk substr on a long
    # string is O(length)), unwanted string values are skipped, and only the
    # requested value is decoded, so large parser catalogs stay fast.
    LC_ALL=C awk -v want="$1" '
    function string(   c,o,e,st) {
      o=""; i++; st=i
      while(i<=n) {
        c=ch[i]
        if(c=="\"") {o=o substr(s,st,i-st); i++; return o}
        if(c=="\\") {
          o=o substr(s,st,i-st); e=ch[i+1]; i+=2; st=i
          if(e=="u") { bad=1; return "" }
          if(e=="n") o=o "\n"; else if(e=="r") o=o "\r"; else if(e=="t") o=o "\t"
          else if(e=="\"" || e=="\\" || e=="/") o=o e
          else { bad=1; return "" }
          continue
        }
        i++
      }
      bad=1; return ""
    }
    function skip(   c) {
      i++
      while(i<=n) { c=ch[i++]; if(c=="\\") {i++; continue}; if(c=="\"") return }
      bad=1
    }
    {s=s $0 "\n"}
    END {
      n=split(s,ch,""); depth=0; val=0; hit=0
      for(i=1;i<=n;) {
        c=ch[i]
        if(c=="{" || c=="[") {depth++; val=0; hit=0; i++; continue}
        if(c=="}" || c=="]") {depth--; hit=0; i++; continue}
        if(c==",") {val=0; hit=0; i++; continue}
        if(c==":") {
          i++; val=1
          if(!hit) continue
          while(ch[i] ~ /[ \t\r\n]/) i++
          if(ch[i]=="\"") {v=string(); if(bad) exit 1; print v; exit 0}
          tail=substr(s,i,64)
          if(match(tail,/^(true|false|-?[0-9]+([.][0-9]+)?)/)) {print substr(tail,1,RLENGTH); exit 0}
          exit 1
        }
        if(c!="\"") {i++; continue}
        if(val) {skip(); if(bad) exit 1; val=0; continue}
        key=string(); if(bad) exit 1
        hit=(depth==1 && key==want)
      }
      exit 1
    }'
  fi
}
# Extract a known named array (or a bare array), then emit its immediate objects,
# one per line. Nested objects, escaped quotes, and braces inside strings do not
# split records. JSON strings cannot hold raw newlines, so the stream is cut into
# short chunks (linear in awk) and each record is printed back in pieces.
records() {
  if command -v jq >/dev/null 2>&1 && [ "${CONNECT_NO_JQ:-0}" != 1 ]; then
    jq -c --arg k "$1" '(if type == "array" then . else .[$k] end) | if type == "array" then .[] | select(type == "object") else error("missing") end' 2>/dev/null
    return
  fi
  tr -d '\r\n' | fold -b -w 256 | LC_ALL=C awk -v key="$1" '
  BEGIN {top=""; depth=0; instr=0; esc=0; keying=0; colon=0; lastkey=""; inarr=0; d=0; inrec=0; done=0}
  done {next}
  {
    n=split($0,ch,""); from=1
    for(i=1;i<=n;i++) {
      c=ch[i]
      if(instr) {
        if(esc) esc=0
        else if(c=="\\") esc=1
        else if(c=="\"") {instr=0; if(keying) {lastkey=kb; keying=0}}
        if(keying && instr && !esc && c!="\\") kb=kb c
        continue
      }
      if(c=="\"") {instr=1; if(!inarr && depth==1 && !colon) {keying=1; kb=""}; continue}
      if(c ~ /[ \t]/) continue
      if(!inarr) {
        if(top=="") {top=c; if(c=="[") {inarr=1; d=0; continue}}
        if(c=="{" || c=="[") {depth++; if(c=="[" && depth==2 && colon && lastkey==key) {inarr=1; d=0}; continue}
        if(c=="}" || c=="]") {depth--; continue}
        if(depth==1 && c==":") colon=1
        if(depth==1 && c==",") {colon=0; lastkey=""}
        continue
      }
      if(c=="{" || c=="[") {if(c=="{" && d==0) {inrec=1; from=i}; d++; continue}
      if(c=="}" || c=="]") {
        d--
        if(d<0) {done=1; break}
        if(d==0 && inrec && c=="}") {print substr($0,from,i-from+1); inrec=0}
      }
    }
    if(inrec) {printf "%s", substr($0,from)}
  }
  END {exit !done}'
}
quote() {
  # JSON string encoder, also valid for TOML basic strings.
  LC_ALL=C awk 'BEGIN {printf "\""} {if(NR>1) printf "\\n"; for(i=1;i<=length($0);i++) {c=substr($0,i,1); if(c=="\\") printf "\\\\"; else if(c=="\"") printf "\\\""; else if(c=="\t") printf "\\t"; else if(c=="\r") printf "\\r"; else printf "%s",c}} END {printf "\""}'
}
q() { printf '%s' "$1" | quote; }
get() { printf '%s' "$2" | field "$1"; }
safe_id() { [[ "$1" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]] || fail 'Invalid source identifier'; }
host_check() { [ -n "$1" ] && [[ "$1" != *[!A-Za-z0-9._:\[\]-]* ]] || fail 'Invalid host'; }
port_check() {
  if ! [[ "$1" =~ ^[0-9]{1,5}$ ]] || [ "$1" -le 0 ] || [ "$1" -gt 65535 ]; then fail 'Invalid port'; fi
}
semver_valid() {
  [[ "$1" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]
}
is_nanospool_version() {
  local v=${1#v} core major minor
  semver_valid "$v" || return 1
  core=${v%%[-+]*}
  major=${core%%.*}; minor=${core#*.}; minor=${minor%%.*}
  [ "$((10#$major))" -gt 2 ] || { [ "$((10#$major))" -eq 2 ] && [ "$((10#$minor))" -ge 5 ]; }
}
url_check() {
  case "$1" in http://*|https://*) ;; *) fail 'URL must use http:// or https://' ;; esac
  local authority=${1#*://}
  authority=${authority%%/*}
  [ -n "$authority" ] || fail 'URL needs a host'
  case "$authority" in *@*) fail 'URL must not contain credentials' ;; esac
  [[ "$1" != *[$'\r\n\t ']* && "$1" != *'"'* && "$1" != *\\* && "$1" != *'?'* && "$1" != *'#'* ]] || fail 'Invalid URL'
}
private_dir() { [ ! -L "$1" ] || fail 'Refusing symlink directory'; mkdir -p "$1"; chmod 700 "$1"; }
atomic() {
  local dest=$1 tmp
  [ ! -L "$dest" ] || fail 'Refusing symlink file'
  tmp=$(mktemp "${dest}.XXXXXX")
  cat > "$tmp"; chmod 600 "$tmp"; mv -f "$tmp" "$dest"
}
prompt() {
  local label=$1 default=${2:-} secret=${3:-0} answer
  if [ "$NONINTERACTIVE" != 0 ] || [ ! -t 0 ]; then fail "Missing required value: $label"; fi
  printf '%s [%s]: ' "$label" "$default" >&2
  if [ "$secret" = 1 ]; then read -r -s answer || fail 'Input ended'; printf '\n' >&2; else read -r answer || fail 'Input ended'; fi
  printf '%s' "${answer:-$default}"
}
confirm() {
  [ "$YES" = 1 ] && return 0
  [ "$NONINTERACTIVE" = 0 ] || return 1
  local answer
  answer=$(prompt "$1 (yes/no)" no)
  [ "$answer" = yes ]
}
# All credentials/body data are passed in private files, never curl argv or logs.
request() {
  local method=$1 endpoint=$2 body=${3:-} auth=${4:-api} header
  url_check "$endpoint"
  header=$WORK/headers
  : > "$header"
  case "$auth" in
    api) [ -z "$API_KEY" ] || printf 'X-API-Key: %s\n' "$API_KEY" >> "$header" ;;
    jwt) printf 'Authorization: Bearer %s\n' "$JWT" >> "$header" ;;
    ingest) printf 'Authorization: Bearer %s\n' "$TOKEN" >> "$header" ;;
    hec)
      [ -n "${HEC_CHANNEL:-}" ] || fail 'Missing private HEC request channel'
      printf 'Authorization: Splunk %s\nX-Splunk-Request-Channel: %s\n' "$TOKEN" "$HEC_CHANNEL" >> "$header" ;;
  esac
  printf 'Content-Type: application/json\n' >> "$header"
  printf '%s' "$body" > "$WORK/body"
  HTTP_CODE=$(curl --silent --show-error --connect-timeout 8 --max-time "${REQUEST_TIMEOUT:-25}" --proto '=http,https' \
    --request "$method" --header "@$header" --data-binary "@$WORK/body" \
    --output "$WORK/response" --write-out '%{http_code}' "$endpoint" 2> "$WORK/curl-error") || fail 'Request failed (network or TLS); response details withheld'
  RESPONSE=$(cat "$WORK/response")
  case "$HTTP_CODE" in 2??) return 0 ;; *) return 1 ;; esac
}
# Non-fatal HTTP probe for health/preflight checks; sets HTTP_CODE (000 on network error) and RESPONSE.
probe_http() {
  local method=$1 endpoint=$2 body=${3:-} auth=${4:-none} header
  url_check "$endpoint"
  header=$WORK/probe-headers
  : > "$header"
  case "$auth" in
    api) [ -z "$API_KEY" ] || printf 'X-API-Key: %s\n' "$API_KEY" >> "$header" ;;
    ingest) [ -z "$TOKEN" ] || printf 'Authorization: Bearer %s\n' "$TOKEN" >> "$header" ;;
  esac
  printf 'Content-Type: application/json\n' >> "$header"
  printf '%s' "$body" > "$WORK/probe-body"
  : > "$WORK/probe-response"
  if HTTP_CODE=$(curl --silent --show-error --connect-timeout 5 --max-time 10 --proto '=http,https' \
    --request "$method" --header "@$header" --data-binary "@$WORK/probe-body" \
    --output "$WORK/probe-response" --write-out '%{http_code}' "$endpoint" 2> "$WORK/probe-error"); then
    RESPONSE=$(cat "$WORK/probe-response")
    case "$HTTP_CODE" in 2??) return 0 ;; *) return 1 ;; esac
  else
    HTTP_CODE=000
    RESPONSE=
    return 1
  fi
}
api() {
  request "$1" "$URL/api/$2" "${3:-}" && return 0
  if [ "$HTTP_CODE" = 403 ]; then
    fail "API permission denied: $2 (discovery needs log_sources:view; issuing, binding, rotating and revoking ingest tokens need settings:system; parser import needs parser_repositories:import, log_sources:create, source_configs:edit and log_sources:deploy; verification needs search:execute and visibility of the source)"
  fi
  fail "API request failed (HTTP $HTTP_CODE); check permissions and server version"
}
hec_channel() {
  local st=$1 value hex
  safe_id "$st"; private_dir "$STATE/channels"
  if [ -f "$STATE/channels/$st" ]; then
    value=$(cat "$STATE/channels/$st")
  else
    # Stock Unix entropy; optional openssl is unnecessary. UUID v4 bits.
    hex=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
    [ "${#hex}" = 32 ] || fail 'Cannot obtain HEC channel entropy'
    value=${hex:0:8}-${hex:8:4}-4${hex:13:3}-a${hex:17:3}-${hex:20:12}
    printf '%s' "$value" | atomic "$STATE/channels/$st"
  fi
  [[ "$value" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$ ]] || fail 'Invalid stored HEC channel'
  HEC_CHANNEL=$value
}
require_key() {
  if [ -z "$API_KEY" ]; then
    if [ -n "$EMAIL" ]; then
      [ -n "$PASSWORD" ] || PASSWORD=$(prompt 'nano password (or NANO_PASSWORD)' '' 1)
      request POST "$URL/api/auth/login" "{\"email\":$(q "$EMAIL"),\"password\":$(q "$PASSWORD")}" none || fail 'Login rejected'
      JWT=$(printf '%s' "$RESPONSE" | sed 's/"tokens"[[:space:]]*:/"tokens":/')
      # access_token is nested: isolate tokens with the known response object.
      JWT=$(printf '%s' "$RESPONSE" | sed -n 's/.*"access_token"[[:space:]]*:[[:space:]]*"\([^"\\]*\)".*/\1/p')
      [ -n "$JWT" ] || fail 'Login response missing access token'
      confirm 'Create nano-connect API key with search, parser and settings:system permissions?' || fail 'API key creation declined; provide NANO_API_KEY'
      request POST "$URL/api/api-keys" '{"name":"nano-connect","permissions":["search:execute","log_sources:view","parser_repositories:view","parser_repositories:sync","parser_repositories:manage","parser_repositories:import","log_sources:create","source_configs:edit","log_sources:deploy","settings:system"]}' jwt || fail 'Cannot create API key; provide an administrator key'
      API_KEY=$(get key "$RESPONSE") || fail 'API key response missing key'
      PASSWORD=''; JWT=''
    else
      API_KEY=$(prompt 'nano API key (or NANO_API_KEY)' '' 1)
    fi
  fi
  [[ "$API_KEY" != *[$'\r\n']* ]] || fail 'Invalid API key'
}
profile() {
  # Own format: never source/eval a dotenv, profile, or downloaded file.
  if [ -n "$ENV_FILE" ]; then
    [ -f "$ENV_FILE" ] || fail 'Missing env file'
    if [ -z "$URL" ]; then URL=$(sed -n 's/^BASE_URL=//p' "$ENV_FILE" | head -1 | sed 's/^['"'"'\"]//;s/['"'"'\"]$//'); fi
  fi
  [ -n "$URL" ] || { [ ! -f "$CONFIG/current" ] || URL=$(cat "$CONFIG/current"); }
  [ -n "$URL" ] || URL=$(prompt 'nano URL (or NANO_URL)' 'https://nano.example.com')
  case "$URL" in http://*|https://*) ;; *) URL=https://$URL ;; esac
  URL=${URL%/}; url_check "$URL"
  # Full URL encoded into a stable instance identity; never cross-load credentials.
  INSTANCE=$(printf '%s' "$URL" | cksum | awk '{print $1 "-" $2}')
  STATE=$CONFIG/$INSTANCE
  private_dir "$CONFIG"; private_dir "$STATE"
  if [ -f "$STATE/url" ]; then [ "$(cat "$STATE/url")" = "$URL" ] || fail 'Instance identity collision'; fi
  printf '%s' "$URL" | atomic "$STATE/url"
  [ -n "$API_KEY" ] || { [ ! -f "$STATE/api-key" ] || API_KEY=$(cat "$STATE/api-key"); }
  if [ "$COMMAND" = health ] && [ -z "$API_KEY" ] && [ -z "$EMAIL" ]; then
    : # Public health probes can run without an API key; authenticated checks are skipped.
  else
    require_key
    printf '%s' "$API_KEY" | atomic "$STATE/api-key"
  fi
  printf '%s' "$URL" | atomic "$CONFIG/current"
  [ -n "$SEARCH_URL" ] || { [ ! -f "$STATE/search-url" ] || SEARCH_URL=$(cat "$STATE/search-url"); }
  [ -n "$SEARCH_URL" ] || SEARCH_URL=$URL/api/search
  url_check "$SEARCH_URL"
  printf '%s' "$SEARCH_URL" | atomic "$STATE/search-url"
  # Only explicitly supplied ingest destinations are saved; discovered ones are
  # re-read every run so a newly configured ingest frontend takes effect.
  # A destination given on this run replaces saved ones: a new --ingest-base
  # is not overridden by an older saved --ingest-url.
  if [ -n "$INGEST_URL" ]; then url_check "$INGEST_URL"; printf '%s' "$INGEST_URL" | atomic "$STATE/ingest-$TRANSPORT-url"
  elif [ -n "$INGEST_BASE" ]; then rm -f "$STATE/ingest-$TRANSPORT-url"
  elif [ -f "$STATE/ingest-$TRANSPORT-url" ]; then INGEST_URL=$(cat "$STATE/ingest-$TRANSPORT-url")
  fi
  if [ -n "$INGEST_BASE" ]; then
    INGEST_BASE=${INGEST_BASE%/}; url_check "$INGEST_BASE"
    [ "$INGEST_BASE" = "$(origin_of "$INGEST_BASE")" ] || fail '--ingest-base takes an origin only (scheme://host[:port]), no path'
    printf '%s' "$INGEST_BASE" | atomic "$STATE/ingest-base"
  elif [ -f "$STATE/ingest-base" ]; then INGEST_BASE=$(cat "$STATE/ingest-base")
  fi
}
# scheme://authority of a checked URL, the authority's host without port, and optional explicit port.
origin_of() { local rest=${1#*://}; printf '%s://%s' "${1%%://*}" "${rest%%/*}" | tr '[:upper:]' '[:lower:]'; }
host_of() {
  local authority=${1#*://}; authority=${authority%%/*}
  case "$authority" in \[*) authority=${authority%%]*}]; ;; *) authority=${authority%%:*} ;; esac
  printf '%s' "$authority" | tr '[:upper:]' '[:lower:]'
}
port_of() {
  local authority=${1#*://}; authority=${authority%%/*}
  case "$authority" in
    \[*\]:*) printf '%s' "${authority##*:}" ;;
    \[*\]) ;;
    *:*) printf '%s' "${authority##*:}" ;;
  esac
}
is_loopback_host() {
  case "$1" in localhost|127.*|\[::1\]|::1|0.0.0.0) return 0 ;; *) return 1 ;; esac
}
# Return 0 iff origin/readyz responds 200 or 503 with nano/spool JSON containing boolean "ready".
probe_nanospool_readyz() {
  local origin=$1 r_ready=''
  probe_http GET "$origin/readyz" '' none || :
  if [ "$HTTP_CODE" = 200 ] || [ "$HTTP_CODE" = 503 ]; then
    r_ready=$(get ready "$RESPONSE" || :)
    if [ "$r_ready" = true ] || [ "$r_ready" = false ]; then
      return 0
    fi
  fi
  return 1
}
# Ingest destination. Supports both nano/spool (single-VM :18080 direct ingest or edge HTTPS
# serving /ingest, /services/collector/event, /otlp/v1/*, /health, /readyz) and ClickHouse
# (enterprise dedicated frontend or open-core app host + :8088 HEC). Precedence:
# --ingest-url (exact, per transport) > --ingest-base (origin) > the instance's configured
# ingest base (GET /api/log-sources/ingest-endpoint) > the app host, only when no dedicated
# base is reported. Events never go to the app host while a dedicated ingest base is configured.
resolve_ingest() {
  local app edition='' configured='' base='' hec='' discovered=0 dedicated='' from=''
  local hec_port='' base_port='' from_port='' endpoint_delivery=''
  SERVER_VERSION=''; SERVER_EDITION=''
  app=$(origin_of "$URL")
  if request GET "$URL/api/capabilities"; then
    edition=$(get edition "$RESPONSE" || :)
    SERVER_EDITION=$edition
    SERVER_VERSION=$(get version "$RESPONSE" || :)
  fi
  if [ -n "$API_KEY" ]; then
    if request GET "$URL/api/log-sources/ingest-endpoint"; then
      discovered=1
      configured=$(get configured "$RESPONSE" || :); base=$(get base_url "$RESPONSE" || :)
      hec=$(get hec_url "$RESPONSE" || :); endpoint_delivery=$(get token_delivery "$RESPONSE" || :)
      [ -z "$base" ] || url_check "$base"; [ -z "$hec" ] || url_check "$hec"
      if [ "$configured" = true ] && [ -n "$base" ] && [ "$(origin_of "$base")" != "$app" ]; then dedicated=$(origin_of "$base"); fi
    elif [ "$HTTP_CODE" != 403 ] && [ "$HTTP_CODE" != 404 ]; then
      fail "Ingest endpoint discovery failed (HTTP $HTTP_CODE)"
    fi
  fi
  if [ -z "$INGEST_URL" ]; then
    hec_port=$(port_of "$hec"); base_port=$(port_of "$base")
    if [ -n "$INGEST_BASE" ]; then from=$INGEST_BASE
    elif [ -n "$dedicated" ]; then from=$dedicated; note "Dedicated ingest frontend: $dedicated"
    elif [ "$discovered" = 0 ] && [ "$edition" != open ] && [ -n "$API_KEY" ]; then
      fail 'Cannot read the ingest endpoint (GET /api/log-sources/ingest-endpoint needs log_sources:view). Enterprise deployments ingest on a dedicated host: pass --ingest-base https://ingest.<domain> (or --ingest-url)'
    else
      from=$app
      # Resilient nano/spool fallback: when connected to a nano/spool version (>= 2.5.0-rc.1)
      # and /api/log-sources/ingest-endpoint advertises base_url == app with hec_port == 8088
      # while base_url/readyz does not return nano/spool JSON, probe <host>:18080/readyz first.
      if is_nanospool_version "$SERVER_VERSION"; then
        local same_app=0
        if [ "$discovered" = 0 ]; then
          same_app=1
        elif [ -n "$base" ] && [ "$hec_port" = 8088 ]; then
          if [ "$(origin_of "$base")" = "$app" ]; then
            same_app=1
          elif [ "$configured" != true ] && is_loopback_host "$(host_of "$base")" && is_loopback_host "$(host_of "$app")" && [ "$base_port" = "$(port_of "$app")" ]; then
            same_app=1
          fi
        fi
        if [ "$same_app" = 1 ]; then
          local spool_fallback
          spool_fallback="${app%%://*}://$(host_of "$app"):18080"
          if [ "$spool_fallback" != "$app" ] && ! probe_nanospool_readyz "$app" && probe_nanospool_readyz "$spool_fallback"; then
            from=$spool_fallback; base=$spool_fallback; hec=$spool_fallback
            hec_port=18080; base_port=18080
            note "Detected nano/spool direct ingest: $spool_fallback"
          fi
        fi
      fi
      if [ "$from" = "$app" ] && [ "$edition" = enterprise ]; then
        note 'Enterprise instance reports no dedicated ingest base (NANO_INGEST_PUBLIC_BASE_URL); using the app host. Pass --ingest-base to use your ingest frontend'
      fi
    fi
    from_port=$(port_of "$from")
    case "$TRANSPORT" in
      http) INGEST_URL=$from/ingest ;;
      otlp) INGEST_URL=$from/otlp ;;
      hec)
        if [ -n "$INGEST_BASE" ] && is_nanospool_version "$SERVER_VERSION"; then
          # nano/spool serves HTTP, HEC and OTLP on one origin. An explicit
          # --ingest-base wins over a discovered hec_url port (the server may
          # advertise a default ingest port the operator has relocated).
          INGEST_URL=$from
        elif [ -n "$hec" ] && [ -n "$base" ] && [ "$from" = "$(origin_of "$base")" ]; then
          INGEST_URL=$hec
        elif [ -n "$hec" ] && [ -n "$hec_port" ] && [ "$hec_port" != "$base_port" ]; then
          # Separate HEC listener port (e.g. ClickHouse :8088/:18088), on the chosen ingest host.
          INGEST_URL=${hec%%://*}://$(host_of "$from"):$hec_port
        elif [ -n "$from_port" ]; then
          # nano/spool serves HTTP, HEC, and OTLP on the same ingest origin (e.g. :18080).
          INGEST_URL=$from
        elif [ -n "$hec" ]; then
          if [ -n "$hec_port" ]; then INGEST_URL=${hec%%://*}://$(host_of "$from"):$hec_port
          else INGEST_URL=${hec%%://*}://$(host_of "$from")
          fi
        elif [ "$endpoint_delivery" = http ] || is_nanospool_version "$SERVER_VERSION"; then
          INGEST_URL=$from
        else
          INGEST_URL=${from%%://*}://$(host_of "$from"):8088
        fi ;;
      native|syslog) INGEST_URL=$from ;;
    esac
  fi
  INGEST_URL=${INGEST_URL%/}; url_check "$INGEST_URL"
  INGEST_ORIGIN=$(origin_of "${from:-$INGEST_URL}")
  if [ "$TRANSPORT" = hec ]; then HEC_ORIGIN=$(origin_of "$INGEST_URL")
  elif [ -n "$INGEST_BASE" ] && is_nanospool_version "$SERVER_VERSION"; then HEC_ORIGIN=$INGEST_ORIGIN
  elif [ -n "$INGEST_BASE" ] && [ -n "$hec" ] && [ "$(port_of "$hec")" = "$(port_of "$base")" ]; then HEC_ORIGIN=$INGEST_ORIGIN
  elif [ -n "$hec" ]; then HEC_ORIGIN=$(origin_of "$hec")
  else HEC_ORIGIN=$INGEST_ORIGIN
  fi
  if [ -n "$dedicated" ]; then
    local ded_host app_host
    ded_host=$(host_of "$dedicated"); app_host=$(host_of "$app")
    if [ "$ded_host" != "$app_host" ] && ! { is_loopback_host "$ded_host" && is_loopback_host "$app_host"; }; then
      [ "$(host_of "$INGEST_URL")" != "$app_host" ] || fail "This instance ingests through a dedicated frontend ($dedicated); refusing to send events to the app host. Drop the app-host --ingest-url/--ingest-base"
    else
      [ "$(origin_of "$INGEST_URL")" != "$app" ] || fail "This instance ingests through a dedicated frontend ($dedicated); refusing to send events to the app origin"
    fi
  fi
  case "$TRANSPORT" in hec|http|otlp) note "Ingest ($TRANSPORT): $INGEST_URL" ;; esac
}
catalog() {
  printf '%s\n' 'cisco_asa 5514 udp' 'palo_alto 5515 tcp' 'fortinet 5516 udp' 'cisco_ios 5517 udp' 'juniper_srx 5518 udp' 'sonicwall 5519 udp' 'pfsense 5520 udp' 'linux_syslog 5521 udp' 'f5_bigip 5522 tcp'
}
# Log Sources discovery: every push-capable source a token can be bound to,
# and the issued tokens (never their values). GET needs log_sources:view.
load_tokens() {
  if ! request GET "$URL/api/ingest-tokens"; then
    case "$HTTP_CODE" in
      403) fail 'Source discovery denied: GET /api/ingest-tokens needs log_sources:view (issuing, binding, rotating and revoking tokens need settings:system)' ;;
      404) fail 'Server lacks the per-source ingest-token API (NAN-4907); upgrade nano' ;;
      *) fail "Ingest token discovery failed (HTTP $HTTP_CODE)" ;;
    esac
  fi
  LISTING=$RESPONSE
  printf '%s' "$LISTING" | records sources > "$WORK/sources" || fail 'Server lacks the source-bound credential API (NAN-4907); upgrade nano'
  printf '%s' "$LISTING" | records tokens > "$WORK/tokens" || fail 'Malformed token listing'
  DELIVERY=$(get delivery "$LISTING" || :)
}
require_delivery() {
  [ "$DELIVERY" != none ] || fail 'Ingest token delivery is not configured on this deployment (NANO_INGEST_TOKENS_DELIVERY or NANO_OCSF_INGEST_URL); no token can be issued or bound'
}
# Query nano/spool's native Vector v2 (:6000) mTLS listener status (zero external Vector sidecar).
discover_vector_native() {
  VN_SUPPORTED=0; VN_ENABLED=''; VN_LISTEN_ADDR=''; VN_CLIENT_CA_COUNT=0
  VN_SERVER_NOT_AFTER=''; VN_NODES_ENABLED=0; VN_NODES_TOTAL=0; VN_SERVER_CA_PEM=''
  [ -n "$API_KEY" ] || return 0
  if probe_http GET "$URL/api/vector-native/status" '' api; then
    VN_SUPPORTED=1
    VN_ENABLED=$(get enabled "$RESPONSE" || :)
    VN_LISTEN_ADDR=$(get listen_addr "$RESPONSE" || :)
    VN_CLIENT_CA_COUNT=$(get client_ca_count "$RESPONSE" || printf '0')
    VN_SERVER_NOT_AFTER=$(get server_not_after "$RESPONSE" || :)
    VN_NODES_ENABLED=$(get ingest_nodes_enabled "$RESPONSE" || printf '0')
    VN_NODES_TOTAL=$(get ingest_nodes_total "$RESPONSE" || printf '0')
    VN_SERVER_CA_PEM=$(get server_ca_pem "$RESPONSE" || :)
    if [ -z "$VECTOR_PORT" ] && [ -n "$VN_LISTEN_ADDR" ]; then
      local lp=${VN_LISTEN_ADDR##*:}
      if [[ "$lp" =~ ^[0-9]{1,5}$ ]] && [ "$lp" -gt 0 ] && [ "$lp" -le 65535 ]; then
        VECTOR_PORT=$lp
      fi
    fi
  fi
}
# Parse an X.509 certificate's notBefore timestamp into a comparable 14-digit UTC string (YYYYMMDDHHMMSS).
x509_not_before_utc() {
  local raw
  raw=$(openssl x509 -in "$1" -noout -startdate 2>/dev/null) || return 1
  raw=${raw#notBefore=}
  printf '%s\n' "$raw" | LC_ALL=C awk '
    BEGIN {
      m["Jan"]=1; m["Feb"]=2; m["Mar"]=3; m["Apr"]=4; m["May"]=5; m["Jun"]=6
      m["Jul"]=7; m["Aug"]=8; m["Sep"]=9; m["Oct"]=10; m["Nov"]=11; m["Dec"]=12
    }
    NF == 5 && ($5 == "GMT" || $5 == "UTC") && ($1 in m) {
      if (split($3, t, ":") == 3) {
        printf "%04d%02d%02d%02d%02d%02d\n", $4+0, m[$1], $2+0, t[1]+0, t[2]+0, t[3]+0
        ok = 1
      }
    }
    END { exit !ok }
  '
}
# Validate and resolve an mTLS client bundle for nano/spool Vector Native v2 (:6000).
# Mandatory mTLS (zero plaintext mode): fails closed if client cert/key are missing, not yet valid, expired, or mismatched.
resolve_mtls_bundle() {
  MTLS_CRT=''; MTLS_KEY=''; MTLS_CA=''; MTLS_USE_CA=0
  [ -n "$MTLS_DIR" ] || fail 'Vector Native v2 (:6000) requires mandatory mTLS; pass --mtls-dir <dir> containing client.crt, client.key, and ca.crt/server-ca.crt (or use --transport hec|http)'
  [ -d "$MTLS_DIR" ] || fail "Missing --mtls-dir: $MTLS_DIR"
  if [ -f "$MTLS_DIR/client.crt" ] || [ -f "$MTLS_DIR/client.key" ]; then
    [ -f "$MTLS_DIR/client.crt" ] || fail "Incomplete mTLS bundle in $MTLS_DIR: missing client.crt"
    [ -f "$MTLS_DIR/client.key" ] || fail "Incomplete mTLS bundle in $MTLS_DIR: missing client.key"
    MTLS_CRT=$MTLS_DIR/client.crt; MTLS_KEY=$MTLS_DIR/client.key
  else
    # Support nano/spool per-sender downloads (<sender>.crt + <sender>.key) when unambiguous.
    local f base cand='' count=0
    for f in "$MTLS_DIR"/*.crt; do
      [ -f "$f" ] || continue
      base=$(basename "$f")
      case "$base" in ca.crt|server-ca.crt|client-ca.crt|server.crt) continue ;; esac
      cand=$f; count=$((count + 1))
    done
    if [ "$count" -eq 1 ]; then
      local stem=${cand%.crt}
      [ -f "$stem.key" ] || fail "Incomplete mTLS bundle in $MTLS_DIR: missing $(basename "$stem.key")"
      MTLS_CRT=$cand; MTLS_KEY=$stem.key
    else
      fail "No unambiguous client certificate pair found in $MTLS_DIR (expected client.crt + client.key or a single <sender>.crt + <sender>.key)"
    fi
  fi
  local has_openssl=0 is_legacy_tenant=0
  if command -v openssl >/dev/null 2>&1; then
    has_openssl=1
    openssl x509 -in "$MTLS_CRT" -noout >/dev/null 2>&1 || fail "Invalid X.509 client certificate: $MTLS_CRT"
    local nb_utc='' now_utc=''
    if nb_utc=$(x509_not_before_utc "$MTLS_CRT"); then
      now_utc=$(date -u '+%Y%m%d%H%M%S')
      if [[ "$nb_utc" > "$now_utc" ]]; then
        fail "Client certificate is not yet valid (check host clock skew): $MTLS_CRT"
      fi
    fi
    openssl x509 -in "$MTLS_CRT" -noout -checkend 0 >/dev/null 2>&1 || fail "Client certificate is expired: $MTLS_CRT"
    local cert_pub key_pub cert_subj
    cert_pub=$(openssl x509 -in "$MTLS_CRT" -pubkey -noout 2>/dev/null) || fail "Cannot read client certificate public key: $MTLS_CRT"
    key_pub=$(openssl pkey -in "$MTLS_KEY" -pubout 2>/dev/null) || fail "Invalid client private key: $MTLS_KEY"
    [ "$cert_pub" = "$key_pub" ] || fail 'Client certificate and private key do not match'
    cert_subj=$(openssl x509 -in "$MTLS_CRT" -noout -subject 2>/dev/null || :)
    case "$cert_subj" in *@*) is_legacy_tenant=1 ;; esac
  fi
  # Resolve server CA in strict priority:
  #   server-ca.crt > non-client-CA ca.crt > live API VN_SERVER_CA_PEM > none (system CAs).
  # Never let a client-CA ca.crt shadow VN_SERVER_CA_PEM or get written to tls/ca.crt.
  if [ -f "$MTLS_DIR/server-ca.crt" ]; then
    if [ "$has_openssl" = 1 ]; then
      openssl x509 -in "$MTLS_DIR/server-ca.crt" -noout >/dev/null 2>&1 || fail "Invalid CA certificate: $MTLS_DIR/server-ca.crt"
    fi
    MTLS_CA=$MTLS_DIR/server-ca.crt; MTLS_USE_CA=1
  elif [ -f "$MTLS_DIR/ca.crt" ]; then
    if [ "$has_openssl" = 1 ]; then
      openssl x509 -in "$MTLS_DIR/ca.crt" -noout >/dev/null 2>&1 || fail "Invalid CA certificate: $MTLS_DIR/ca.crt"
      local ca_subj
      ca_subj=$(openssl x509 -in "$MTLS_DIR/ca.crt" -noout -subject 2>/dev/null || :)
      if [ "$is_legacy_tenant" = 0 ]; then
        case "$ca_subj" in
          *nano-vector-client-ca:*) ;; # Per-sender client CA; skip as server CA
          *) MTLS_CA=$MTLS_DIR/ca.crt; MTLS_USE_CA=1 ;;
        esac
      fi
    else
      MTLS_CA=$MTLS_DIR/ca.crt; MTLS_USE_CA=1
    fi
  fi
  if [ "$MTLS_USE_CA" = 0 ] && [ -n "${VN_SERVER_CA_PEM:-}" ]; then
    printf '%s\n' "$VN_SERVER_CA_PEM" | atomic "$WORK/server-ca.crt"
    if [ "$has_openssl" = 1 ]; then
      openssl x509 -in "$WORK/server-ca.crt" -noout >/dev/null 2>&1 || fail 'Invalid server CA certificate from API'
    fi
    MTLS_CA=$WORK/server-ca.crt; MTLS_USE_CA=1
  fi
}
# Format host:port, bracketing bare IPv6 literals.
format_host_port() {
  local h=$1 p=$2
  case "$h" in \[*\]) printf '%s:%s' "$h" "$p" ;; *:*) printf '[%s]:%s' "$h" "$p" ;; *) printf '%s:%s' "$h" "$p" ;; esac
}
# Probe nano/spool Vector Native v2 (:6000) gRPC HealthCheck over HTTP/2 mTLS.
# Sets GRPC_PROBE_STATE to: serving | rejected | server-ca-error | unreachable | not-serving
probe_vector_native_grpc() {
  local host=$1 port=$2 mode=$3 addr url hdrs body err code hex rc=0
  addr=$(format_host_port "$host" "$port")
  url="https://$addr/vector.Vector/HealthCheck"
  hdrs=$WORK/grpc-req-headers; body=$WORK/grpc-body; err=$WORK/grpc-err
  printf 'Content-Type: application/grpc\nTE: trailers\n' > "$hdrs"
  # 5-byte empty gRPC frame (compressed=0, length=0) for vector.HealthCheckRequest {}
  printf '\000\000\000\000\000' > "$WORK/grpc-empty"
  : > "$WORK/grpc-resp-headers"; : > "$body"; : > "$err"
  local curl_args
  curl_args=(--silent --show-error --http2 --connect-timeout 5 --max-time 8 --proto '=https' \
    --request POST --header "@$hdrs" --data-binary "@$WORK/grpc-empty" \
    --dump-header "$WORK/grpc-resp-headers" --output "$body" --write-out '%{http_code}')
  if [ "$mode" = anon ]; then
    if [ "${MTLS_USE_CA:-0}" = 1 ] && [ -n "${MTLS_CA:-}" ]; then curl_args+=(--cacert "$MTLS_CA")
    else curl_args+=(--insecure)
    fi
  else
    # Authenticated mTLS: NEVER pass --insecure. When no custom server CA is configured,
    # omit both --cacert and --insecure so curl verifies the server against system CAs.
    if [ "${MTLS_USE_CA:-0}" = 1 ] && [ -n "${MTLS_CA:-}" ]; then curl_args+=(--cacert "$MTLS_CA"); fi
    curl_args+=(--cert "$MTLS_CRT" --key "$MTLS_KEY")
  fi
  if code=$(curl "${curl_args[@]}" "$url" 2> "$err"); then rc=0; else rc=$?; fi
  if [ "$rc" = 0 ] && [ "$code" = 200 ]; then
    hex=$(od -An -tx1 "$body" | tr -d ' \n')
    if grep -qi '^grpc-status:[[:space:]]*0' "$WORK/grpc-resp-headers" || [ "$hex" = 00000000020801 ]; then
      GRPC_PROBE_STATE=serving; return 0
    fi
    GRPC_PROBE_STATE=not-serving; return 1
  fi
  local msg
  msg=$(cat "$err" 2>/dev/null || :)
  case "$rc" in
    51|60|77) GRPC_PROBE_STATE=server-ca-error ;;
    35|56|58) GRPC_PROBE_STATE=rejected ;;
    7|28|6) GRPC_PROBE_STATE=unreachable ;;
    *)
      if printf '%s' "$msg" | grep -Eqi 'certificate|alert|handshake|ssl|tls'; then
        GRPC_PROBE_STATE=rejected
      else
        GRPC_PROBE_STATE=unreachable
      fi ;;
  esac
  return 1
}
probe_tcp() {
  local host=$1 port=$2
  if command -v nc >/dev/null 2>&1; then
    nc -z -w 3 "$host" "$port" >/dev/null 2>&1
    return $?
  fi
  (exec 3<>"/dev/tcp/$host/$port") >/dev/null 2>&1
}
source_id() {
  local row route enabled found=
  while IFS= read -r row; do
    route=$(get route_key "$row" || :); enabled=$(get enabled "$row" || :)
    if [ "$route" = "$1" ] && [ "$enabled" = true ]; then
      [ -z "$found" ] || fail 'Ambiguous enabled source route'
      found=$(get source_id "$row") || fail 'Missing source id'
    fi
  done < "$WORK/sources"
  [ -n "$found" ] || return 1
  printf '%s' "$found"
}
persist_artifact_token() {
  case "$COMMAND" in add-source|add-agent|add-aggregator|otlp-config|rotate-token)
    printf '%s' "$TOKEN" | atomic "$OUT/secrets/$1" ;;
  esac
}
retire_pending() {
  local st=$1 cid=$2 pending=$STATE/credentials/$1/pending-revoke old row
  [ -f "$pending" ] || return 0
  old=$(cat "$pending"); safe_id "$old"
  # A crash before the replacement record was persisted leaves old == current.
  [ "$old" != "$cid" ] || return 0
  row=$(find_credential credential_id "$old" || :)
  if [ -n "$row" ] && [ "$(get state "$row" || :)" != revoked ]; then
    [ "$(get route_key "$row" || :)" = "$st" ] || fail 'Pending revocation belongs to another source'
    api POST "ingest-tokens/$old/revoke"
  fi
  rm -f "$pending"
}
find_credential() {
  local row value found=
  while IFS= read -r row; do
    value=$(get "$1" "$row" || :)
    if [ "$value" = "$2" ]; then [ -z "$found" ] || fail 'Ambiguous credential'; found=$row; fi
  done < "$WORK/tokens"
  [ -n "$found" ] || return 1
  printf '%s' "$found"
}
credential() {
  local st=$1 sid row='' old='' cid='' value='' prefix state
  safe_id "$st"
  hec_channel "$st"
  sid=$(source_id "$st") || fail "No enabled bindable source for $st; deploy its parser first"
  safe_id "$sid"
  private_dir "$STATE/credentials"; private_dir "$STATE/credentials/$st"
  local store=$STATE/credentials/$st/current
  if [ -n "$TOKEN_DIR" ] && [ -f "$TOKEN_DIR/$st" ]; then
    [ "$ROTATE" = 0 ] || fail 'To rotate a managed credential, omit --token-dir'
    value=$(cat "$TOKEN_DIR/$st")
    [[ "$value" =~ ^nit_[A-Za-z0-9_-]+$ ]] || fail 'Supplied token is not a named nano credential'
    prefix=${value:0:12}
    row=$(find_credential token_prefix "$prefix") || fail 'Supplied credential is not listed by this instance'
    cid=$(get credential_id "$row"); safe_id "$cid"
    state=$(get state "$row")
    if [ "$state" = unbound ]; then
      require_delivery
      api POST "ingest-tokens/$cid/bind" "{\"source_id\":$(q "$sid")}"; load_tokens
      row=$(find_credential credential_id "$cid") || fail 'Bound credential not found'
    fi
    if [ "$(get state "$row")" != active ] || [ "$(get source_id "$row")" != "$sid" ]; then fail 'Supplied token belongs to another source or is inactive'; fi
  elif [ -f "$store" ]; then
    { IFS= read -r cid; IFS= read -r value; } < "$store"
    safe_id "$cid"
    row=$(find_credential credential_id "$cid" || :)
    if [ -n "$row" ] && [ "$(get state "$row")" = active ] && [ "$(get source_id "$row" || :)" = "$sid" ]; then
      [ "$(get token_prefix "$row" || :)" = "${value:0:12}" ] || fail 'Stored token does not match credential metadata'
      TOKEN=$value
      persist_artifact_token "$st"
      retire_pending "$st" "$cid"
      if [ "$ROTATE" = 0 ]; then return; fi
      old=$cid
    fi
    cid=''; value=''
  fi
  if [ -z "$value" ]; then
    require_delivery
    api POST ingest-tokens "{\"name\":$(q "nano-connect-$st-$(date +%s)"),\"source_id\":$(q "$sid")}"
    value=$(get token "$RESPONSE") || fail 'Create response missing token'
    # credential_id is inside credential; known narrow extraction, no eval.
    cid=$(printf '%s' "$RESPONSE" | sed -n 's/.*"credential_id"[[:space:]]*:[[:space:]]*"\([a-zA-Z0-9_-]*\)".*/\1/p')
    [ -n "$cid" ] || fail 'Create response missing credential id'
    safe_id "$cid"; load_tokens
    row=$(find_credential credential_id "$cid") || fail 'Issued credential absent from listing'
    if [ "$(get state "$row")" != active ] || [ "$(get source_id "$row" || :)" != "$sid" ]; then fail 'Issued credential not active or bound correctly'; fi
  fi
  [[ "$value" =~ ^nit_[A-Za-z0-9_-]+$ ]] || fail 'Invalid credential token'
  # One atomic record contains both id and secret; no split-state rotation window.
  if [ -n "$old" ]; then printf '%s' "$old" | atomic "$STATE/credentials/$st/pending-revoke"; fi
  printf '%s\n%s\n' "$cid" "$value" | atomic "$store"
  TOKEN=$value
  # The generated artifact secret is persisted before revocation too.
  persist_artifact_token "$st"
  retire_pending "$st" "$cid"
}
# Parser catalog APIs are optional for listing but provisioning always fails closed.
load_catalog() {
  : > "$WORK/deployed"; : > "$WORK/parsers"; REPO_ID=
  if request GET "$URL/api/log-sources"; then
    printf '%s' "$RESPONSE" | records log_sources > "$WORK/deployed" || :
  fi
  if request GET "$URL/api/parser-repositories"; then
    local row enabled rid fallback=''
    printf '%s' "$RESPONSE" | records repositories > "$WORK/repos" || return 0
    while IFS= read -r row; do
      enabled=$(get enabled "$row" || :); [ "$enabled" != false ] || continue
      rid=$(get id "$row" || :); [ -n "$rid" ] || continue
      [ -n "$fallback" ] || fallback=$rid
      case "$(get url "$row" || :)" in *nano-rs/parsers*) REPO_ID=$rid; break ;; esac
    done < "$WORK/repos"
    [ -n "$REPO_ID" ] || REPO_ID=$fallback
    if [ -n "$REPO_ID" ]; then
      safe_id "$REPO_ID"
      if request GET "$URL/api/parser-repositories/$REPO_ID/parsers"; then
        printf '%s' "$RESPONSE" | records parsers > "$WORK/parsers" || :
      fi
    fi
  fi
}
# Known match_values field only. Accept either API array strings or YAML block aliases.
aliases() {
  local raw
  raw=$(get raw_content "$1" || :)
  printf '%s\n' "$raw" | awk '
    /^match_values:[ \t]*$/ {on=1; next}
    on && /^[ \t]*-[ \t]*/ {sub(/^[ \t]*-[ \t]*/, ""); gsub(/["\047]/, ""); print; next}
    on {exit}'
  printf '%s' "$1" | sed -n 's/.*"match_values"[[:space:]]*:[[:space:]]*\[\([^]]*\)\].*/\1/p' | tr ',' '\n' | sed 's/^[[:space:]]*"//;s/"[[:space:]]*$//'
}
# An exact name wins (the registry's OCSF parsers are named <source>_ocsf),
# then any match value. Several parsers can share a match value (windows_event
# has JSON, XML and text variants); the <source>_ocsf JSON parser is preferred.
lookup_in() {
  local want=$1 file=$2 row name alias
  [ -f "$file" ] || return 1
  while IFS= read -r row; do
    [ "$(get kind "$row" || :)" != enrichment ] || continue
    name=$(get name "$row" || :)
    if [ "$name" = "$want" ] || [ "$name" = "${want}_ocsf" ]; then printf '%s' "$row"; return; fi
  done < "$file"
  while IFS= read -r row; do
    [ "$(get kind "$row" || :)" != enrichment ] || continue
    while IFS= read -r alias; do
      if [ "$alias" = "$want" ]; then printf '%s' "$row"; return; fi
    done < <(aliases "$row")
  done < "$file"
  return 1
}
# The route key nano gives a source made from this parser or log source row:
# its first match value, else its name.
parser_route() {
  local first
  first=$(aliases "$1" | sed -n '/./{p;q;}')
  if [ -n "$first" ]; then printf '%s' "$first"; else get name "$1"; fi
}
lookup_parser() { lookup_in "$1" "$WORK/parsers"; }
syslog_collectable() {
  local raw category
  raw=$(get raw_content "$1" || :)
  if printf '%s\n' "$raw" | grep -q '^transports:'; then
    printf '%s\n' "$raw" | awk '/^transports:/ {on=1; if($0 ~ /syslog/) ok=1; next} on && /^[ \t]*-/ {if($0 ~ /syslog/) ok=1; next} on {on=0} END {exit !ok}'
  else
    category=$(printf '%s\n' "$raw" | sed -n 's/^category:[[:space:]]*//p' | tr -d "\"'")
    case "$category" in cloud|endpoint|application) return 1 ;; esac
  fi
}
encode_path() {
  # Percent-encode every byte except RFC3986 unreserved and slash, preserving
  # axum catch-all path segments. Used only for repository parser paths.
  LC_ALL=C od -An -v -tu1 | awk '{for(i=1;i<=NF;i++) {n=$i; if((n>=48&&n<=57)||(n>=65&&n<=90)||(n>=97&&n<=122)||n==45||n==46||n==95||n==126||n==47) printf "%c",n; else printf "%%%02X",n}}'
}
review_parser() {
  local st=$1 row path id
  if source_id "$st" >/dev/null; then return; fi
  row=$(lookup_parser "$st" || :)
  [ -n "$row" ] || fail "No bindable source or registry parser for $st"
  [ "$DEPLOY_PARSERS" = 1 ] || confirm "Import and publish parser for $st?" || fail 'Deploy the parser first, or pass --deploy-parsers'
  path=$(get file_path "$row") || fail 'Parser file path missing'
  case "$path" in /*|*../*|*/..|..) fail 'Unsafe parser path' ;; esac
  path=$(printf '%s' "$path" | encode_path)
  # Import validates the parser and publish regenerates and reloads Vector's
  # configuration; both can take well over the default request timeout.
  REQUEST_TIMEOUT=180
  api POST "parser-repositories/$REPO_ID/parsers/import/$path" '{"import_type":"linked","ingestion_method":"routed"}'
  id=$(get log_source_id "$RESPONSE") || fail 'Import response missing log source id'; safe_id "$id"
  api POST "log-sources/$id/publish"
  REQUEST_TIMEOUT=25
  [ "$(get success "$RESPONSE" || :)" = true ] || fail 'Parser publish failed; source is not ready'
  load_tokens
  source_id "$st" >/dev/null || fail 'Published parser has no enabled credential binding'
}
target_check() {
  local host port
  case "$TARGET" in
    \[*\]:*) host=${TARGET%:*}; port=${TARGET##*:} ;;
    *:*:*) host=[$TARGET]; port=9000 ;;
    *:*) host=${TARGET%:*}; port=${TARGET##*:} ;;
    *) host=$TARGET; port=9000 ;;
  esac
  [[ "$host" != *[!A-Za-z0-9._:\[\]-]* && -n "$host" ]] || fail 'Invalid aggregator host'
  port_check "$port"; TARGET=$host:$port
}
hash_port() {
  local h=2166136261 byte
  while IFS= read -r byte; do
    [ -n "$byte" ] || continue
    h=$(( ((h ^ byte) * 16777619) & 4294967295 ))
  done < <(printf '%s' "$1" | od -An -v -tu1 | tr -s ' ' '\n')
  printf '%s' "$((5600 + h % 100))"
}
canonical_source() {
  local st=$1 row item
  if source_id "$st" >/dev/null; then printf '%s' "$st"; return; fi
  # A bindable source listed by name (Log Source name, not route key).
  while IFS= read -r item; do
    if [ "$(get name "$item" || :)" = "$st" ] && [ "$(get enabled "$item" || :)" = true ]; then get route_key "$item"; return; fi
  done < "$WORK/sources"
  row=$(lookup_in "$st" "$WORK/deployed" || :)
  [ -z "$row" ] || { parser_route "$row"; return; }
  row=$(lookup_parser "$st" || :)
  if [ -n "$row" ]; then parser_route "$row"; else printf '%s' "$st"; fi
}
select_sources() {
  catalog > "$WORK/catalog"
  if [ -z "$SOURCES" ]; then
    if [ "$COMMAND" = add-source ]; then SOURCES=$(catalog | awk '{print $1}' | paste -sd, -); else SOURCES=; fi
    if [ "$NONINTERACTIVE" = 0 ]; then SOURCES=$(prompt 'Comma-separated sources (--sources; :udp/:tcp/:http)' "$SOURCES"); fi
  fi
  : > "$WORK/selected"
  local selector st mode hit row assigned=5600
  local selectors
  selectors=$(printf '%s' "$SOURCES" | tr ',' '\n')
  while IFS= read -r selector; do
    selector=$(printf '%s' "$selector" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' | tr '[:upper:]' '[:lower:]')
    [ -n "$selector" ] || continue
    st=${selector%%:*}; safe_id "$st"; mode=
    case "$selector" in *:*) mode=${selector#*:}; case "$mode" in udp|tcp|http) ;; *) fail 'Use :udp, :tcp or :http' ;; esac ;; esac
    hit=$(awk -v st="$st" '$1==st {print}' "$WORK/catalog")
    if [ -z "$hit" ]; then st=$(canonical_source "$st"); safe_id "$st"; fi
    if awk -v st="$st" '$1==st {found=1} END {exit !found}' "$WORK/selected"; then continue; fi
    hit=$(awk -v st="$st" '$1==st {print}' "$WORK/catalog")
    if [ -z "$hit" ]; then
      local parser_row
      parser_row=$(lookup_parser "$st" || :)
      local default_mode=udp
      if source_id "$st" >/dev/null; then
        # Enabled tenant sources are connectable even for app/web parsers.
        # Unknown transport metadata defaults to an HTTP push listener.
        default_mode=http
        if [ -n "$parser_row" ] && syslog_collectable "$parser_row"; then default_mode=udp; fi
      else
        [ -n "$parser_row" ] || fail "Unknown source: $st"
        syslog_collectable "$parser_row" || fail 'This parser is not a syslog source; deploy/enable its source first or use its endpoint/cloud integration'
      fi
      # Stable checksum-based ports, collision probe within a separate range.
      assigned=$(hash_port "$st")
      local probes=0
      while awk -v p="$assigned" '$2==p {found=1} END {exit !found}' "$WORK/selected"; do
        assigned=$((5600 + (assigned - 5599) % 100))
        probes=$((probes + 1)); [ "$probes" -lt 100 ] || fail 'Discovered syslog port range exhausted'
      done
      hit="$st $assigned $default_mode"
    fi
    if [ -n "$mode" ]; then hit=$(printf '%s\n' "$hit" | awk -v m="$mode" '{print $1,$2,m}'); fi
    printf '%s\n' "$hit" >> "$WORK/selected"
  done <<< "$selectors"
}
render_socket() {
  local st=$1 port=$2 mode=$3
  if [ "$mode" = http ]; then
    cat <<EOF
[sources.$st]
type = "http_server"
address = "0.0.0.0:$port"
[sources.$st.decoding]
codec = "bytes"
[transforms.${st}_tag]
type = "remap"
inputs = ["$st"]
source = '''
.source_type = "$st"
.src_host = to_string(.host) ?? ""
'''

EOF
    return
  fi
  cat <<EOF
[sources.$st]
type = "socket"
mode = "$mode"
address = "0.0.0.0:$port"
[sources.$st.decoding]
codec = "bytes"
[transforms.${st}_tag]
type = "remap"
inputs = ["$st"]
source = '''
.source_type = "$st"
.src_host = to_string(.host) ?? ""
'''

EOF
}
render_sink() {
  local st=$1 input=$2
  # The edge /ingest source splits newline-delimited bodies and keeps each
  # text/plain line as the original message; HEC carries it as the event string.
  if [ "$TRANSPORT" = hec ]; then
    local indexer_ack=true
    if is_nanospool_version "$SERVER_VERSION" || [ "$(port_of "$INGEST_URL")" = 18080 ]; then
      # nano/spool does not implement Splunk HEC /services/collector/ack;
      # enabling indexer_acknowledgements causes Vector to loop on 404 ack polls.
      indexer_ack=false
    fi
    cat <<EOF
[sinks.nano_$st]
type = "splunk_hec_logs"
inputs = ["$input"]
endpoint = $(q "$INGEST_URL")
default_token = "SECRET[nano_ingest.$st]"
sourcetype = "$st"
host_key = "src_host"
encoding.codec = "text"
compression = "gzip"
acknowledgements.enabled = true
acknowledgements.indexer_acknowledgements_enabled = $indexer_ack
EOF
  else
    cat <<EOF
[sinks.nano_$st]
type = "http"
inputs = ["$input"]
uri = $(q "$INGEST_URL")
method = "post"
encoding.codec = "text"
framing.method = "newline_delimited"
auth.strategy = "bearer"
auth.token = "SECRET[nano_ingest.$st]"
request.headers.Content-Type = "text/plain"
EOF
  fi
  cat <<EOF
[sinks.nano_$st.buffer]
type = "disk"
max_size = 268435488
when_full = "block"

EOF
}
file_includes() {
  local path sep=''
  while IFS= read -r path; do
    [ -n "$path" ] || fail 'Empty file path'
    printf '%s' "$sep"; q "$path"; sep=', '
  done < <(printf '%s\n' "$FILES" | tr ',' '\n')
}
render_agent() {
  if [ "$OS" = windows ]; then
    cat <<'EOF'
[sources.windows_events]
type = "windows_event_log"
channels = ["Application", "System", "Security", "Microsoft-Windows-Sysmon/Operational", "Microsoft-Windows-PowerShell/Operational", "Microsoft-Windows-Windows Defender/Operational"]
read_existing_events = false
[transforms.tag]
type = "remap"
inputs = ["windows_events"]
source = '''
channel = downcase(to_string(.channel) ?? "")
source_type = "windows_event"
if contains(channel, "sysmon") { source_type = "windows_sysmon" }
host = get_hostname!()
event_json = encode_json(.)
. = {}
.message = event_json
.source_type = source_type
.src_host = host
'''
EOF
  elif [ "$JOURNALD" = 1 ]; then
    cat <<'EOF'
[sources.journald]
type = "journald"
# First start reads from now, like the Windows agent; afterwards the
# checkpoint resumes where it left off.
since_now = true
[transforms.tag]
type = "remap"
inputs = ["journald"]
source = '''
ident = downcase(string(.SYSLOG_IDENTIFIER) ?? "")
unit = downcase(string(._SYSTEMD_UNIT) ?? "")
source_type = "linux_journald"
if contains(ident, "sysmon") || contains(unit, "sysmon") { source_type = "linux_sysmon" }
if source_type == "linux_journald" {
  # The journald parser reads one `journalctl -o json` entry per event: send
  # the whole entry with journald's own field names, not just MESSAGE.
  # Sysmon for Linux keeps its raw XML MESSAGE for the sysmon parser.
  entry = .
  entry.MESSAGE = .message
  entry._HOSTNAME = .host
  del(entry.message)
  del(entry.host)
  del(entry.timestamp)
  del(entry.source_type)
  .message = encode_json(entry)
}
.source_type = source_type
.src_host = get_hostname!()
'''
EOF
  fi
  if [ -n "$FILES" ]; then
    cat <<EOF
[sources.files]
type = "file"
include = [$(file_includes)]
[transforms.files_tag]
type = "remap"
inputs = ["files"]
source = '''
.source_type = "$FILE_SOURCE"
.src_host = get_hostname!()
'''
EOF
  fi
}
render_native_sink() {
  local inputs=$1 acks=$2 addr tls_dir=/etc/vector/tls
  [ "$OS" != windows ] || tls_dir=C:/ProgramData/Vector/tls
  addr=$(format_host_port "$VECTOR_HOST" "$VECTOR_PORT")
  cat <<EOF
[sinks.nano_vector]
type = "vector"
inputs = [$inputs]
address = $(q "$addr")
version = "2"
acknowledgements.enabled = $acks
[sinks.nano_vector.tls]
enabled = true
verify_certificate = true
verify_hostname = true
EOF
  if [ "${MTLS_USE_CA:-0}" = 1 ]; then
    printf 'ca_file = "%s/ca.crt"\n' "$tls_dir"
  fi
  cat <<EOF
crt_file = "$tls_dir/client.crt"
key_file = "$tls_dir/client.key"
[sinks.nano_vector.buffer]
type = "disk"
max_size = 268435488
when_full = "block"

EOF
}
render() {
  if [ "$TRANSPORT" = native ] && [ -z "$TARGET" ]; then
    printf '# nano-connect %s; nano/spool Vector Native v2 mTLS uplink\n' "$VERSION"
  else
    printf '# nano-connect %s; source-bound credentials, original message on the wire\n' "$VERSION"
  fi
  if [ "$OS" = windows ]; then printf 'data_dir = "C:/ProgramData/Vector/data"\n'; else printf 'data_dir = "/var/lib/vector"\n'; fi
  if [ -z "$TARGET" ] && [ "$TRANSPORT" != native ]; then
    local secret_path=/etc/vector/secrets
    [ "$OS" != windows ] || secret_path=C:/ProgramData/Vector/secrets
    printf '[secret.nano_ingest]\ntype = "directory"\npath = "%s"\nremove_trailing_whitespace = true\n' "$secret_path"
  fi
  if [ "$COMMAND" = add-agent ]; then
    render_agent
  elif [ "$COMMAND" = add-aggregator ]; then
    printf '[sources.agents]\ntype = "vector"\naddress = "0.0.0.0:%s"\n' "$AGENT_PORT"
  fi
  local st p m
  while read -r st p m; do [ -z "$st" ] || render_socket "$st" "$p" "$m"; done < "$WORK/selected"
  if [ -n "$TARGET" ]; then
    printf '[sinks.out]\ntype = "vector"\ninputs = ["%s"]\naddress = %s\nacknowledgements.enabled = true\n[sinks.out.buffer]\ntype = "disk"\nmax_size = 268435488\nwhen_full = "block"\n' "$NATIVE_INPUT" "$(q "$TARGET")"
  elif [ "$TRANSPORT" = native ]; then
    local native_inputs='' sep='' acks=false
    if [ "$COMMAND" = add-agent ]; then
      native_inputs="\"$NATIVE_INPUT\""; acks=true
    else
      if [ "$COMMAND" = add-aggregator ]; then native_inputs='"agents"'; sep=', '; fi
      while read -r st p m; do
        [ -z "$st" ] || { native_inputs="${native_inputs}${sep}\"${st}_tag\""; sep=', '; }
      done < "$WORK/selected"
    fi
    render_native_sink "$native_inputs" "$acks"
  else
    if [ -s "$WORK/agent-types" ]; then
      printf '[transforms.by_source]\ntype = "route"\ninputs = ["%s"]\n' "$UPSTREAM"
      while IFS= read -r st; do printf "route.%s = '.source_type == \"%s\"'\n" "$st" "$st"; done < "$WORK/agent-types"
      while IFS= read -r st; do render_sink "$st" "by_source.$st"; done < "$WORK/agent-types"
    fi
    while read -r st p m; do [ -z "$st" ] || render_sink "$st" "${st}_tag"; done < "$WORK/selected"
    if [ -n "$FILES" ]; then render_sink "$FILE_SOURCE" files_tag; fi
  fi
  printf '[sources.internal_metrics]\ntype = "internal_metrics"\n[sinks.metrics]\ntype = "prometheus_exporter"\ninputs = ["internal_metrics"]\naddress = "0.0.0.0:9598"\n'
}
compose() {
  cat <<EOF
services:
  nano-collector:
    image: $VECTOR_IMAGE
    restart: unless-stopped
    command: ["--config", "/etc/vector/vector.toml"]
    volumes:
      - ./vector.toml:/etc/vector/vector.toml:ro
EOF
  if [ "$TRANSPORT" = native ]; then
    printf '      - ./tls:/etc/vector/tls:ro\n'
  else
    printf '      - ./secrets:/etc/vector/secrets:ro\n'
  fi
  printf '      - nano-data:/var/lib/vector\n'
  if [ "$COMMAND" = add-aggregator ] || [ -s "$WORK/selected" ]; then
    printf '    ports:\n'
    [ "$COMMAND" != add-aggregator ] || printf '      - "%s:%s"\n' "$AGENT_PORT" "$AGENT_PORT"
    local st p m
    while read -r st p m; do [ "$m" != http ] || m=tcp; printf '      - "%s:%s/%s"\n' "$p" "$p" "$m"; done < "$WORK/selected"
  fi
  printf '    healthcheck:\n      test: ["CMD", "wget", "-q", "--spider", "http://127.0.0.1:9598/metrics"]\n      interval: 15s\n      timeout: 5s\n      retries: 3\nvolumes:\n  nano-data:\n'
}
platform_artifacts() {
  if [ "$OS" = windows ]; then
    # Generated only; never executed by connect.sh. The signed upstream MSI is
    # necessary: the Linux-only trimmed nano server image is not an agent MSI.
    cat <<'EOF' | atomic "$OUT/install-agent.ps1"
# Run as Administrator on the intended Windows endpoint.
$ErrorActionPreference = "Stop"
$ver = "0.59.0"
$msi = "$env:TEMP\vector-$ver-x64.msi"
$cfgDir = "C:\ProgramData\Vector"
$bin = "C:\Program Files\Vector\bin\vector.exe"
Invoke-WebRequest -Uri "https://packages.timber.io/vector/$ver/vector-$ver-x64.msi" -OutFile $msi
$sig = Get-AuthenticodeSignature $msi
if ($sig.Status -ne "Valid") { throw "MSI signature is not valid; aborting" }
Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /quiet /norestart" -Wait
New-Item -ItemType Directory -Force -Path $cfgDir | Out-Null
Copy-Item -Path "$PSScriptRoot\vector.toml" -Destination "$cfgDir\vector.toml" -Force
# Restrict the destination before any secret material is copied.
New-Item -ItemType Directory -Force -Path "$cfgDir\secrets" | Out-Null
icacls "$cfgDir\secrets" /reset /T | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Cannot reset secret ACL" }
icacls "$cfgDir\secrets" /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /T | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Cannot restrict secret ACL" }
Copy-Item -Path "$PSScriptRoot\secrets\*" -Destination "$cfgDir\secrets" -Force
sc.exe stop vector 2>$null | Out-Null
sc.exe delete vector 2>$null | Out-Null
New-Service -Name vector -DisplayName "Vector (nano agent)" -StartupType Automatic `
  -BinaryPathName "`"$bin`" --config-toml `"$cfgDir\vector.toml`""
sc.exe failure vector reset= 86400 actions= restart/5000/restart/5000/restart/5000 | Out-Null
Start-Service vector
EOF
  else
    cat <<'EOF' | atomic "$OUT/nano-collector.service"
# Requires Vector 0.59.0 installed on the intended endpoint.
# Copy vector.toml to /etc/nano-collector/vector.toml and secrets/ to
# /etc/vector/secrets (0700 directory, 0600 files). Root reads journal/logs.
# Then install this unit in /etc/systemd/system on that endpoint.
[Unit]
Description=nano collector (Vector)
After=network-online.target
Wants=network-online.target
[Service]
ExecStart=/usr/bin/vector --config /etc/nano-collector/vector.toml
Restart=on-failure
RestartSec=5
StateDirectory=vector
[Install]
WantedBy=multi-user.target
EOF
  fi
}
run_here() {
  command -v docker >/dev/null || fail 'Docker unavailable; artifacts were generated'
  docker version >/dev/null 2>&1 || fail 'Docker engine unavailable'
  docker compose version >/dev/null 2>&1 || fail 'Compose v2 unavailable'
  docker compose -f "$OUT/docker-compose.yml" pull || fail 'Image pull failed'
  docker compose -f "$OUT/docker-compose.yml" up -d || fail 'Collector start failed'
  local n=0 health
  while [ "$n" -lt 45 ]; do
    health=$(docker compose -f "$OUT/docker-compose.yml" ps --format '{{.Health}}' 2>/dev/null || :)
    case "$health" in healthy) note 'Collector healthy'; return ;; unhealthy) fail 'Collector unhealthy' ;; esac
    n=$((n+1)); sleep 2
  done
  fail 'Collector health did not become ready within 90 seconds'
}
search() {
  local query=$1 now start end
  now=$(date +%s)
  start=$(date -u -d "@$((now - WINDOW * 60))" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || date -u -r "$((now - WINDOW * 60))" '+%Y-%m-%dT%H:%M:%SZ')
  end=$(date -u -d "@$((now + 60))" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || date -u -r "$((now + 60))" '+%Y-%m-%dT%H:%M:%SZ')
  request POST "$SEARCH_URL" "{\"query\":$(q "$query"),\"time_range\":{\"start\":$(q "$start"),\"end\":$(q "$end")},\"limit\":100,\"offset\":0,\"skip_histogram\":true,\"skip_field_stats\":true,\"async_mode\":false}" || fail "Search failed (HTTP $HTTP_CODE)"
}
verify_evidence() {
  [ -f "$EVIDENCE_FILE" ] || fail 'Missing --evidence-file'
  local st marker extra start deadline remaining found row stored
  : > "$WORK/evidence"
  while read -r st marker extra || [ -n "$st" ]; do
    [ -n "$st" ] || continue
    safe_id "$st"
    [[ "$marker" =~ ^[A-Za-z0-9_-]{8,128}$ ]] || fail 'Evidence markers must be 8-128 ASCII letters, digits, underscores or hyphens'
    [ -z "$extra" ] || fail 'Evidence format: source marker (one request per line)'
    if awk -v m="$marker" '$2==m {found=1} END {exit !found}' "$WORK/evidence"; then fail 'Every evidence request needs a distinct marker'; fi
    printf '%s %s\n' "$st" "$marker" >> "$WORK/evidence"
  done < "$EVIDENCE_FILE"
  [ -s "$WORK/evidence" ] || fail 'Evidence file is empty'
  start=$(date +%s); deadline=$((start + WAIT_SECONDS))
  while :; do
    : > "$WORK/pending"
    while read -r st marker; do
      remaining=$((deadline - $(date +%s)))
      if [ "$WAIT_SECONDS" -gt 0 ] && [ "$remaining" -le 0 ]; then
        printf '%s %s\n' "$st" "$marker" >> "$WORK/pending"; continue
      fi
      REQUEST_TIMEOUT=25
      if [ "$WAIT_SECONDS" -gt 0 ] && [ "$remaining" -lt 25 ]; then REQUEST_TIMEOUT=$remaining; fi
      # Filter at the server so a busy source cannot hide evidence beyond 100 rows.
      search "metadata.log_source=\"$st\" AND \"$marker\""
      printf '%s' "$RESPONSE" | records results > "$WORK/evidence-results" || fail 'Malformed search evidence response'
      found=0
      while IFS= read -r row; do
        # Require canonical stored source evidence, never the claimed sourcetype.
        stored=$(get metadata.log_source "$row" || :)
        if [ -z "$stored" ]; then
          stored=$(printf '%s' "$row" | sed -n 's/.*"metadata"[[:space:]]*:[[:space:]]*{[^}]*"log_source"[[:space:]]*:[[:space:]]*"\([^"\\]*\)".*/\1/p')
        fi
        if [ -z "$stored" ]; then
          stored=$(get source_type "$row" || :)
        fi
        if [ "$stored" = "$st" ] && printf '%s' "$row" | grep -Fq "$marker"; then found=1; break; fi
      done < "$WORK/evidence-results"
      if [ "$found" = 1 ]; then note "Evidence searchable under token source $st: $marker"
      else printf '%s %s\n' "$st" "$marker" >> "$WORK/pending"; fi
    done < "$WORK/evidence"
    REQUEST_TIMEOUT=25
    [ -s "$WORK/pending" ] || { note 'All request markers searchable under their token sources'; return; }
    if [ "$(date +%s)" -ge "$deadline" ]; then
      while read -r st marker; do note "Missing evidence under token source $st: $marker"; done < "$WORK/pending"
      fail "Delivery evidence incomplete within $WAIT_SECONDS seconds"
    fi
    cp "$WORK/pending" "$WORK/evidence"; sleep 1
  done
}
verify() {
  if [ -n "$EVIDENCE_FILE" ]; then verify_evidence; return; fi
  [ -n "$SOURCE" ] || SOURCE=$(prompt 'Source type (--source)' '')
  # Fresh events stored under the source (metadata.log_source is the token's
  # bound route, whatever the sender claimed), within --window minutes.
  safe_id "$SOURCE"; search "metadata.log_source=\"$SOURCE\""
  printf '%s' "$RESPONSE" | records results > "$WORK/results" || fail 'Malformed search response'
  local count generic failed row parsed cls ocsf_ver='' row_ver=''
  count=$(wc -l < "$WORK/results" | tr -d ' '); generic=0; failed=0; parsed=0
  while IFS= read -r row; do
    if [ -z "$ocsf_ver" ]; then
      row_ver=$(get metadata.version "$row" || :)
      if [ -z "$row_ver" ]; then
        row_ver=$(printf '%s' "$row" | sed -n 's/.*"metadata"[[:space:]]*:[[:space:]]*{[^}]*"version"[[:space:]]*:[[:space:]]*"\([^"\\]*\)".*/\1/p')
      fi
      [ -z "$row_ver" ] || ocsf_ver=$row_ver
    fi
    # OCSF parsers report failures in unmapped.parse_error (or unmapped._vrl_error on nano/spool
    # / nano/etch, or unmapped.parse_fallback); pre-OCSF-lane failures reach the generic lane
    # under unmapped.metadata.parse_error. Failures are checked first so they aren't counted generic.
    if printf '%s' "$row" | grep -Eq '"((unmapped|metadata)[.])*parse_error"[[:space:]]*:[[:space:]]*"[^" ]'; then failed=$((failed+1))
    elif printf '%s' "$row" | grep -Eq '"(unmapped[.])?_vrl_error"[[:space:]]*:[[:space:]]*"[^" ]'; then failed=$((failed+1))
    elif printf '%s' "$row" | grep -Eq '"(unmapped[.])?parse_fallback"[[:space:]]*:[[:space:]]*([^fn"[:space:]]|"[^"])'; then failed=$((failed+1))
    # Generic lane marker on ClickHouse sits at unmapped.metadata.parser_type.
    elif printf '%s' "$row" | grep -Eq '"((unmapped|metadata)[.])*parser_type"[[:space:]]*:[[:space:]]*"generic"'; then generic=$((generic+1))
    elif cls=$(get class_uid "$row") && [ -n "$cls" ] && [ "$cls" != 0 ]; then
      # A real OCSF class is normalized. Class 0 (Base Event) with no quarantine/error marker is
      # a valid parse for some sources, so it counts as neither normalized nor generic.
      parsed=$((parsed+1))
    elif printf '%s' "$row" | grep -Eq '"(unmapped[.])?_fingerprint"[[:space:]]*:[[:space:]]*"[^" ]'; then
      # nano/spool quarantines unmatched events with class_uid=0 and unmapped._fingerprint.
      generic=$((generic+1))
    fi
  done < "$WORK/results"
  local ver_note=''
  [ -z "$ocsf_ver" ] || ver_note=" [OCSF $ocsf_ver]"
  note "$count fresh events under metadata.log_source=$SOURCE in the last $WINDOW minutes ($parsed normalized, $generic generic, $failed parser failures; sample limit 100)$ver_note"
  [ "$count" -gt 0 ] || return 1
}
connect_flow() {
  if [ "$TRANSPORT" = native ]; then
    api GET setup/status
    [ "$(get initialized "$RESPONSE")" = true ] || fail 'Complete initial server setup first'
    resolve_ingest
    discover_vector_native
    [ "$VN_SUPPORTED" = 0 ] || [ "$VN_ENABLED" = true ] || fail 'Vector Native v2 mTLS listener is disabled on this nano/spool instance'
    resolve_mtls_bundle
    local host port
    host=${VECTOR_HOST:-$(host_of "$INGEST_ORIGIN")}
    port=${VECTOR_PORT:-6000}
    host_check "$host"; port_check "$port"
    if probe_vector_native_grpc "$host" "$port" mtls; then
      note "Vector Native v2 mTLS ($host:$port): HealthCheck SERVING; connection verified"
      return 0
    fi
    fail "Vector Native v2 mTLS ($host:$port) failed ($GRPC_PROBE_STATE); verify certificates and listener status"
  fi
  [ -n "$SOURCE" ] || SOURCE=$(prompt 'Existing source for connectivity test (--source)' '')
  safe_id "$SOURCE"; load_tokens
  api GET setup/status
  [ "$(get initialized "$RESPONSE")" = true ] || fail 'Complete initial server setup first'
  resolve_ingest
  credential "$SOURCE"
  local marker n=0
  marker=nano-connect-$(date +%s)-$$-$RANDOM
  if [ "$TRANSPORT" = hec ]; then
    request POST "${INGEST_URL%/}/services/collector/event" "{\"sourcetype\":$(q "$SOURCE"),\"event\":$(q "nano-connect connectivity test $marker")}" hec || fail "Ingest rejected (HTTP $HTTP_CODE)"
  elif [ "$TRANSPORT" = otlp ]; then
    local now_ns
    now_ns="$(date +%s)000000000"
    request POST "${INGEST_URL%/}/v1/logs" "{\"resourceLogs\":[{\"resource\":{\"attributes\":[{\"key\":\"service.name\",\"value\":{\"stringValue\":\"nano-connect\"}}]},\"scopeLogs\":[{\"logRecords\":[{\"timeUnixNano\":$(q "$now_ns"),\"severityText\":\"INFO\",\"body\":{\"stringValue\":$(q "nano-connect connectivity test $marker")}}]}]}]}" ingest || fail "OTLP ingest rejected (HTTP $HTTP_CODE)"
  else
    request POST "$INGEST_URL" "{\"message\":$(q "nano-connect connectivity test $marker")}" ingest || fail "Ingest rejected (HTTP $HTTP_CODE)"
  fi
  while [ "$n" -lt 23 ]; do
    search "metadata.log_source=\"$SOURCE\" AND \"$marker\""
    if printf '%s' "$RESPONSE" | records results | grep -Fq "$marker"; then note 'Connectivity event searchable; connection saved'; return; fi
    n=$((n+1)); sleep 2
  done
  search '*'
  fail 'Event accepted but not searchable after 46 seconds; inspect source parser and server pipeline'
}
# Live health & transport preflight against nano/spool (and ClickHouse backwards compatibility).
# Never assumes ClickHouse or a server-side Vector sidecar.
health_preflight_flow() {
  local mode=$1 failures=0 is_spool=0
  # 1. Control-plane setup & version/capabilities
  if probe_http GET "$URL/api/setup/status" '' none; then
    local init
    init=$(get initialized "$RESPONSE" || printf 'unknown')
    note "API ($URL): reachable, initialized=$init"
  else
    failures=$((failures + 1))
    printf 'connect: API (%s) setup probe failed (HTTP %s)\n' "$URL" "$HTTP_CODE" >&2
  fi
  resolve_ingest
  if [ -n "$SERVER_VERSION" ]; then
    local ver_tag=''
    if is_nanospool_version "$SERVER_VERSION"; then ver_tag=' (nano/spool)'; is_spool=1; fi
    note "Capabilities: edition=${SERVER_EDITION:-unknown}, version=${SERVER_VERSION}${ver_tag}"
  fi
  # 2. Ingest front door: /readyz, /health (nano/spool) + /services/collector/health (HEC)
  local ready_ok=0
  if probe_http GET "$INGEST_ORIGIN/readyz" '' none; then
    local r_ready r_parsers r_paused r_bp
    r_ready=$(get ready "$RESPONSE" || :)
    r_parsers=$(get parsers_loaded "$RESPONSE" || :)
    r_paused=$(get ingestion_paused "$RESPONSE" || printf 'false')
    r_bp=$(get disk_backpressured "$RESPONSE" || printf 'false')
    if [ "$r_ready" = true ]; then
      is_spool=1; ready_ok=1
      note "Ingest nano/spool ($INGEST_ORIGIN/readyz): ready (parsers_loaded=${r_parsers:-?}, paused=$r_paused, backpressure=$r_bp)"
    elif [ -n "$r_ready" ]; then
      is_spool=1; failures=$((failures + 1))
      printf 'connect: Ingest nano/spool (%s/readyz) NOT ready (paused=%s, backpressure=%s)\n' "$INGEST_ORIGIN" "$r_paused" "$r_bp" >&2
    fi
  elif [ "$HTTP_CODE" = 503 ]; then
    is_spool=1; failures=$((failures + 1))
    printf 'connect: Ingest nano/spool (%s/readyz) returned HTTP 503 (not ready)\n' "$INGEST_ORIGIN" >&2
  fi
  if [ "$ready_ok" = 0 ] && [ "$is_spool" = 0 ]; then
    if probe_http GET "$INGEST_ORIGIN/health" '' none; then
      local h_status h_parsers
      h_status=$(get status "$RESPONSE" || printf 'ok')
      h_parsers=$(get parsers_loaded "$RESPONSE" || :)
      if [ -n "$h_parsers" ]; then
        is_spool=1; ready_ok=1
        note "Ingest nano/spool ($INGEST_ORIGIN/health): status=$h_status (parsers_loaded=$h_parsers)"
      else
        ready_ok=1
        note "Ingest ($INGEST_ORIGIN/health): status=$h_status"
      fi
    fi
  fi
  if probe_http GET "$HEC_ORIGIN/services/collector/health" '' none; then
    ready_ok=1
    note "Splunk HEC ($HEC_ORIGIN/services/collector/health): healthy (HTTP 200)"
  else
    if [ "$TRANSPORT" = hec ] || [ "$is_spool" = 1 ]; then
      failures=$((failures + 1))
      printf 'connect: Splunk HEC (%s/services/collector/health) unhealthy (HTTP %s)\n' "$HEC_ORIGIN" "$HTTP_CODE" >&2
    fi
  fi
  if [ "$ready_ok" = 0 ]; then
    failures=$((failures + 1))
    printf 'connect: Ingest front door (%s) unreachable\n' "$INGEST_ORIGIN" >&2
  fi
  # 3. OTLP/HTTP route check (/otlp/v1/{logs,traces,metrics})
  local otlp_bad=0 otlp_path otlp_summary=''
  for otlp_path in logs traces metrics; do
    probe_http POST "$INGEST_ORIGIN/otlp/v1/$otlp_path" '{}' none || :
    otlp_summary="${otlp_summary:+$otlp_summary, }$otlp_path=$HTTP_CODE"
    case "$HTTP_CODE" in 000|404|502|503|504) otlp_bad=1 ;; esac
  done
  if [ "$otlp_bad" = 0 ]; then
    note "OTLP/HTTP ($INGEST_ORIGIN/otlp/v1/*): mounted ($otlp_summary)"
  elif [ "$TRANSPORT" = otlp ]; then
    failures=$((failures + 1))
    printf 'connect: OTLP/HTTP (%s/otlp/v1/*) unavailable (%s)\n' "$INGEST_ORIGIN" "$otlp_summary" >&2
  fi
  # 4. Search service health (nano/spool nano_ocsf stats or authenticated search fallback)
  local search_origin
  search_origin=$(origin_of "$SEARCH_URL")
  if probe_http GET "$search_origin/health" '' none; then
    local sh_status
    sh_status=$(get status "$RESPONSE" || printf 'ok')
    if printf '%s' "$RESPONSE" | grep -Fq '"nano_ocsf"'; then
      is_spool=1
      note "Search nano/spool ($search_origin/health): status=$sh_status"
    else
      note "Search ($search_origin/health): status=$sh_status"
    fi
  elif [ -n "$API_KEY" ]; then
    search '*'
    note "Search ($SEARCH_URL): reachable and authenticated"
  fi
  # 5. Vector Native v2 mTLS (:6000) status & live preflight
  discover_vector_native
  if [ "$VN_SUPPORTED" = 1 ]; then
    is_spool=1
    note "Vector Native v2 mTLS: enabled=${VN_ENABLED:-false}, listen=${VN_LISTEN_ADDR:-unset}, nodes=${VN_NODES_ENABLED}/${VN_NODES_TOTAL}, client_cas=${VN_CLIENT_CA_COUNT}${VN_SERVER_NOT_AFTER:+, server_cert_expires=$VN_SERVER_NOT_AFTER}"
    if [ "$TRANSPORT" = native ] && [ "$VN_ENABLED" != true ]; then
      failures=$((failures + 1))
      printf 'connect: Vector Native v2 mTLS listener is disabled on this nano/spool instance\n' >&2
    fi
  fi
  if [ "$TRANSPORT" = native ] || [ -n "$MTLS_DIR" ] || [ -n "$VECTOR_HOST" ] || [ -n "$VECTOR_PORT_EXPLICIT" ]; then
    local vn_host vn_port
    vn_host=${VECTOR_HOST:-$(host_of "$INGEST_ORIGIN")}
    vn_port=${VECTOR_PORT:-6000}
    host_check "$vn_host"; port_check "$vn_port"
    if [ -n "$MTLS_DIR" ]; then
      resolve_mtls_bundle
      if probe_vector_native_grpc "$vn_host" "$vn_port" anon; then
        printf 'connect: warning: Vector Native %s:%s accepted an anonymous connection without a client certificate\n' "$vn_host" "$vn_port" >&2
      elif [ "$GRPC_PROBE_STATE" = rejected ]; then
        note "Vector Native $vn_host:$vn_port: mandatory mTLS enforced (rejected anonymous client)"
      fi
      if probe_vector_native_grpc "$vn_host" "$vn_port" mtls; then
        note "Vector Native $vn_host:$vn_port: mTLS + gRPC HealthCheck SERVING (grpc-status=0)"
      else
        failures=$((failures + 1))
        printf 'connect: Vector Native %s:%s mTLS HealthCheck failed (%s)\n' "$vn_host" "$vn_port" "$GRPC_PROBE_STATE" >&2
      fi
    else
      if probe_vector_native_grpc "$vn_host" "$vn_port" anon; then
        printf 'connect: warning: Vector Native %s:%s accepted anonymous TLS without a client certificate\n' "$vn_host" "$vn_port" >&2
      elif [ "$GRPC_PROBE_STATE" = rejected ]; then
        note "Vector Native $vn_host:$vn_port: mandatory mTLS enforced (pass --mtls-dir <dir> to verify a client bundle)"
      else
        failures=$((failures + 1))
        printf 'connect: Vector Native %s:%s unreachable (%s)\n' "$vn_host" "$vn_port" "$GRPC_PROBE_STATE" >&2
      fi
      if [ "$TRANSPORT" = native ]; then
        failures=$((failures + 1))
        printf 'connect: --transport native requires --mtls-dir <dir> with client.crt and client.key\n' >&2
      fi
    fi
  fi
  # 6. Native Syslog (:15514 / :514) TCP check when requested
  if [ "$TRANSPORT" = syslog ] || [ -n "$SYSLOG_PORT" ] || [ -n "$SYSLOG_HOST" ]; then
    local sl_host sl_port
    sl_host=${SYSLOG_HOST:-$(host_of "$INGEST_ORIGIN")}
    sl_port=${SYSLOG_PORT:-514}
    host_check "$sl_host"; port_check "$sl_port"
    if probe_tcp "$sl_host" "$sl_port"; then
      note "Native Syslog TCP $sl_host:$sl_port: reachable"
    else
      failures=$((failures + 1))
      printf 'connect: Native Syslog TCP %s:%s unreachable\n' "$sl_host" "$sl_port" >&2
    fi
  fi
  # 7. Optional OCSF 1.10.0 verify check when --source is provided
  if [ -n "$SOURCE" ] && [ -n "$API_KEY" ]; then
    verify || failures=$((failures + 1))
  fi
  [ "$failures" = 0 ] || fail "$mode failed ($failures issue(s))"
  local backend_label=ClickHouse
  [ "$is_spool" = 0 ] || backend_label=nano/spool
  note "$mode passed ($backend_label${SERVER_VERSION:+ $SERVER_VERSION})"
}
parsers() {
  api GET parser-repositories
  printf '%s' "$RESPONSE" | records repositories > "$WORK/repos" || fail 'Malformed repositories'
  if [ ! -s "$WORK/repos" ]; then
    [ "$ADD_OFFICIAL" = 1 ] || confirm 'Register official nano parsers repository?' || fail 'No parser repository; pass --add-official'
    api POST parser-repositories '{"name":"nano parsers","slug":"nano-rs/parsers","description":"Official nano parsers","url":"https://github.com/nano-rs/parsers","branch":"main","parsers_path":"parsers/","auto_sync_enabled":false,"sync_interval_hours":24,"enabled":true}'
    printf '%s\n' "$RESPONSE" > "$WORK/repos"
  fi
  local row rid n status
  while IFS= read -r row; do
    [ "$(get enabled "$row" || :)" != false ] || continue
    rid=$(get id "$row"); safe_id "$rid"
    api POST "parser-repositories/$rid/sync"
    n=0
    while [ "$n" -lt 60 ]; do
      api GET "parser-repositories/$rid/sync/status"; status=$(get status "$RESPONSE" || :)
      case "$status" in pending|running|in_progress|syncing) ;; *fail*|*error*) fail 'Parser sync failed' ;; '') fail 'Sync status missing' ;; *) break ;; esac
      n=$((n+1)); sleep 2
    done
    [ "$n" -lt 60 ] || fail 'Parser sync timed out'
  done < "$WORK/repos"
  note 'Parser repositories synced'
}
help_text() {
  cat <<EOF
nano-connect $VERSION — Bash 3.2+, curl, coreutils, awk/sed/grep (jq optional)
Usage: bash connect.sh [connect|preflight|health|add-source|add-agent|add-aggregator|list-sources|sync-parsers|verify|rotate-token|revoke-token|otlp-config] [flags]
  --url URL / NANO_URL (the nano app)    --api-key KEY / NANO_API_KEY
  --email EMAIL / NANO_EMAIL            --password PASSWORD / NANO_PASSWORD
  --env-file FILE (read BASE_URL only; never execute)
  --transport hec|http|native|otlp|syslog / NANO_TRANSPORT
      hec (default): Splunk HEC (/services/collector/event)
      http: HTTP ingest (<ingest>/ingest)
      native: nano/spool Vector Native v2 gRPC/mTLS (:6000; requires --mtls-dir)
      otlp: OTLP/HTTP (<ingest>/otlp/v1/{logs,traces,metrics})
      syslog: nano/spool native Syslog TCP check (preflight/health)
  --mtls-dir DIR / NANO_MTLS_DIR (client.crt, client.key, ca.crt/server-ca.crt for :6000 mTLS)
  --vector-host HOST / NANO_VECTOR_HOST --vector-port PORT / NANO_VECTOR_PORT (6000)
  --syslog-host HOST / NANO_SYSLOG_HOST --syslog-port PORT / NANO_SYSLOG_PORT (514 or 15514)
  --ingest-base ORIGIN / NANO_INGEST_BASE (dedicated ingest origin, e.g. http://127.0.0.1:18080 or https://ingest.example.com)
  --ingest-url URL / NANO_INGEST_URL (exact URL for the transport)
  --search-url URL / NANO_SEARCH_URL
  --source TYPE / NANO_SOURCE           --sources a,b:tcp,c:http / NANO_SOURCES
  --token-dir DIR / NANO_TOKEN_DIR (one named source credential per file)
  --rotate (persist replacement before revocation)
  --os linux|windows / NANO_OS          --target HOST:PORT (trusted aggregator)
  --no-journald                        --files PATH --file-source TYPE
  --agent-port PORT (9000)              --out-dir DIR / NANO_OUT_DIR
  --deploy-parsers (import + publish matching registry parsers)
  --run (docker compose deployment)     --window MINUTES (15)
  --add-official                        --builtin-only
  --yes / NANO_YES=1                    --non-interactive / NANO_NON_INTERACTIVE=1
  --evidence-file FILE / NANO_EVIDENCE_FILE (source marker pairs; verify)
  --wait-seconds SECONDS / NANO_WAIT_SECONDS (120; evidence deadline)
  --version                            --help
Secrets are never shown. Prefer env variables/private files over secret flags.
Supports nano/spool (built-in :18080 HTTP/HEC/OTLP, :6000 Vector Native v2 mTLS, :514/:15514 Syslog,
zero external Vector sidecar required) and ClickHouse-backed nano deployments.
EOF
}
main() {
  URL=${NANO_URL:-}; API_KEY=${NANO_API_KEY:-}; EMAIL=${NANO_EMAIL:-}; PASSWORD=${NANO_PASSWORD:-}; JWT=
  INGEST_URL=${NANO_INGEST_URL:-}; INGEST_BASE=${NANO_INGEST_BASE:-}; INGEST_ORIGIN=; HEC_ORIGIN=; DELIVERY=; SEARCH_URL=${NANO_SEARCH_URL:-}; ENV_FILE=
  SERVER_VERSION=; SERVER_EDITION=
  SOURCE=${NANO_SOURCE:-}; SOURCES=${NANO_SOURCES:-}; OUT=${NANO_OUT_DIR:-}; OS=${NANO_OS:-}; TARGET=${NANO_TARGET:-}
  TRANSPORT=${NANO_TRANSPORT:-hec}; TOKEN_DIR=${NANO_TOKEN_DIR:-}; ROTATE=0; RUN=0; JOURNALD=1; FILES=; FILE_SOURCE=application
  MTLS_DIR=${NANO_MTLS_DIR:-}; VECTOR_HOST=${NANO_VECTOR_HOST:-}; VECTOR_PORT=${NANO_VECTOR_PORT:-}; VECTOR_PORT_EXPLICIT=${NANO_VECTOR_PORT:-}
  SYSLOG_HOST=${NANO_SYSLOG_HOST:-}; SYSLOG_PORT=${NANO_SYSLOG_PORT:-}
  MTLS_CRT=; MTLS_KEY=; MTLS_CA=; MTLS_USE_CA=0; GRPC_PROBE_STATE=
  VN_SUPPORTED=0; VN_ENABLED=; VN_LISTEN_ADDR=; VN_CLIENT_CA_COUNT=0; VN_SERVER_NOT_AFTER=; VN_NODES_ENABLED=0; VN_NODES_TOTAL=0; VN_SERVER_CA_PEM=
  AGENT_PORT=9000; WINDOW=15; DEPLOY_PARSERS=0; NATIVE_INPUT=tag; ADD_OFFICIAL=0; BUILTIN=0; YES=${NANO_YES:-0}; NONINTERACTIVE=${NANO_NON_INTERACTIVE:-0}
  CONFIG=${XDG_CONFIG_HOME:-$HOME/.config}/nano-connect-bash
  COMMAND=connect; UPSTREAM=tag; TOKEN=; HEC_CHANNEL=
  EVIDENCE_FILE=${NANO_EVIDENCE_FILE:-}; WAIT_SECONDS=${NANO_WAIT_SECONDS:-120}
  [ -t 0 ] || NONINTERACTIVE=1
  [ -z "${NANO_TOKEN_FILE:-}${NANO_CREDENTIAL_ID:-}" ] || fail 'NANO_TOKEN_FILE/NANO_CREDENTIAL_ID were lake-hosted credentials, removed in 0.5.0; use --token-dir or let connect issue a token'
  while [ "$#" -gt 0 ]; do
    case "$1" in
      connect|preflight|health|add-source|add-agent|add-aggregator|list-sources|list-devices|sync-parsers|verify|rotate-token|revoke-token|otlp-config) COMMAND=$1; shift ;;
      --help|-h) help_text; return ;; --version|-v) printf '%s\n' "$VERSION"; return ;;
      --yes) YES=1; NONINTERACTIVE=1; shift ;; --non-interactive) NONINTERACTIVE=1; shift ;;
      --run) RUN=1; shift ;; --rotate) ROTATE=1; shift ;; --no-journald) JOURNALD=0; shift ;;
      --add-official) ADD_OFFICIAL=1; shift ;; --builtin-only) BUILTIN=1; shift ;;
      --to-nano) TARGET=; shift ;;
      --url|--api-key|--email|--password|--env-file|--ingest-url|--search-url|--source|--sources|--devices|--out-dir|--os|--target|--transport|--token-dir|--ingest-base|--files|--file-source|--agent-port|--window|--evidence-file|--wait-seconds|--mtls-dir|--vector-host|--vector-port|--syslog-host|--syslog-port)
        [ "$#" -ge 2 ] || fail 'Flag requires a value'
        case "$1" in
          --url) URL=$2 ;; --api-key) API_KEY=$2 ;; --email) EMAIL=$2 ;; --password) PASSWORD=$2 ;; --env-file) ENV_FILE=$2 ;;
          --ingest-url) INGEST_URL=$2 ;; --search-url) SEARCH_URL=$2 ;; --source) SOURCE=$2 ;;
          --sources|--devices) SOURCES=$2 ;; --out-dir) OUT=$2 ;; --os) OS=$2 ;; --target) TARGET=$2 ;;
          --ingest-base) INGEST_BASE=$2 ;; --transport) TRANSPORT=$2 ;; --token-dir) TOKEN_DIR=$2 ;; --files) FILES=$2 ;; --file-source) FILE_SOURCE=$2 ;;
          --agent-port) AGENT_PORT=$2 ;; --window) WINDOW=$2 ;;
          --evidence-file) EVIDENCE_FILE=$2 ;; --wait-seconds) WAIT_SECONDS=$2 ;;
          --mtls-dir) MTLS_DIR=$2 ;; --vector-host) VECTOR_HOST=$2 ;; --vector-port) VECTOR_PORT=$2; VECTOR_PORT_EXPLICIT=$2 ;;
          --syslog-host) SYSLOG_HOST=$2 ;; --syslog-port) SYSLOG_PORT=$2 ;;
        esac; shift 2 ;;
      --token-file|--credential-id) fail 'Lake-hosted source credentials were removed in 0.5.0; connect issues a per-source ingest token, or use --token-dir' ;;
      --ingest-token) fail 'Shared ingest token removed; use --token-dir with one bound credential per source' ;;
      --deploy-parsers) DEPLOY_PARSERS=1; shift ;;
      *) fail 'Unknown command or flag; see --help' ;;
    esac
  done
  # An OTLP exporter has its own destination (<ingest>/otlp); --ingest-url here
  # is the OTLP endpoint and is saved separately from the collector transports.
  [ "$COMMAND" != otlp-config ] || TRANSPORT=otlp
  case "$COMMAND" in
    preflight|health)
      case "$TRANSPORT" in hec|http|native|otlp|syslog) ;; *) fail 'Invalid --transport (expected hec, http, native, otlp, or syslog)' ;; esac ;;
    connect)
      case "$TRANSPORT" in hec|http|native|otlp) ;; *) fail 'Use --transport hec, http, otlp, or native' ;; esac ;;
    otlp-config) ;;
    *)
      case "$TRANSPORT" in hec|http|native) ;; *) fail 'Use --transport hec, http, or native (Vector Native v2 mTLS with --mtls-dir)' ;; esac ;;
  esac
  [ -z "$VECTOR_HOST" ] || host_check "$VECTOR_HOST"
  [ -z "$VECTOR_PORT" ] || port_check "$VECTOR_PORT"
  [ -z "$SYSLOG_HOST" ] || host_check "$SYSLOG_HOST"
  [ -z "$SYSLOG_PORT" ] || port_check "$SYSLOG_PORT"
  if ! [[ "$WAIT_SECONDS" =~ ^[0-9]{1,3}$ ]] || [ "$WAIT_SECONDS" -gt 120 ]; then fail 'Evidence deadline must be 0-120 seconds'; fi
  WAIT_SECONDS=$((10#$WAIT_SECONDS))
  safe_id "$FILE_SOURCE"
  port_check "$AGENT_PORT"
  if ! [[ "$WINDOW" =~ ^[0-9]{1,4}$ ]] || [ "$WINDOW" -le 0 ]; then fail 'Invalid search window'; fi
  if [ "$COMMAND" = list-devices ]; then COMMAND=list-sources; fi
  if [ "$COMMAND" = list-sources ] && [ "$BUILTIN" = 1 ]; then catalog; return; fi
  WORK=$(mktemp -d "${TMPDIR:-/tmp}/nano-connect.XXXXXXXX")
  trap 'rm -rf "$WORK"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if [ "$COMMAND" = add-agent ] && [ -n "$TARGET" ]; then
    : # Trusted aggregator generation is offline, without nano API credentials.
  else
    profile
  fi
  case "$COMMAND" in
    connect) connect_flow ;;
    preflight) health_preflight_flow preflight ;;
    health) health_preflight_flow health ;;
    verify) verify ;;
    sync-parsers) parsers ;;
    otlp-config)
      [ -n "$SOURCE" ] || fail 'Pass --source for this OTLP exporter'
      safe_id "$SOURCE"; load_tokens
      # OTLP goes through nano/spool (:18080/otlp) or the ingest edge's /otlp (token checked per request).
      resolve_ingest
      [ -n "$OUT" ] || OUT=./onboarding/otlp-$SOURCE
      private_dir "$OUT"; private_dir "$OUT/secrets"
      credential "$SOURCE"
      printf '%s' "$TOKEN" | atomic "$OUT/secrets/$SOURCE"
      { printf 'OTEL_EXPORTER_OTLP_ENDPOINT=%s\n' "$INGEST_URL"; printf 'OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\n'; printf "OTEL_EXPORTER_OTLP_HEADERS='Authorization=Bearer %s'\n" "$TOKEN"; } | atomic "$OUT/otel.env"
      note 'Private OTLP exporter environment generated. Each source needs its own exporter and bound credential; the server enforces revocation per request'
      ;;
    revoke-token)
      [ -n "$SOURCE" ] || fail 'Pass --source'
      safe_id "$SOURCE"; load_tokens
      local store=$STATE/credentials/$SOURCE/current cid
      [ -f "$store" ] || fail 'No token issued by nano-connect for this source on this instance; revoke others in Log Sources → ingest tokens'
      IFS= read -r cid < "$store"; safe_id "$cid"
      find_credential credential_id "$cid" >/dev/null || fail 'Stored credential is not listed by this instance'
      api POST "ingest-tokens/$cid/revoke"
      rm -f "$store"; note "Ingest token for $SOURCE revoked; collectors using it are refused within seconds"
      ;;
    rotate-token)
      [ -n "$SOURCE" ] || fail 'Pass --source'
      [ -n "$OUT" ] || fail 'Pass --out-dir for the collector whose secret is rotated'
      private_dir "$OUT"; private_dir "$OUT/secrets"
      ROTATE=1; load_tokens; credential "$SOURCE"; note 'Credential rotated; reload the collector to use its new secret'
      ;;
    list-sources)
      catalog; load_tokens; load_catalog
      {
        while IFS= read -r row; do
          local route
          route=$(get route_key "$row" || :)
          [ -z "$route" ] || printf '%s (instance)\n' "$route"
        done < "$WORK/sources"
        while IFS= read -r row; do
          if syslog_collectable "$row" && [ "$(get kind "$row" || :)" != enrichment ]; then
            route=$(parser_route "$row")
            [ -z "$route" ] || printf '%s (registry)\n' "$route"
          fi
        done < "$WORK/parsers"
      } | awk '!seen[$1]++'
      ;;
    add-source|add-agent|add-aggregator)
      if [ -z "$TARGET" ]; then
        if [ "$TRANSPORT" = native ]; then
          resolve_ingest
          discover_vector_native
          [ "$VN_SUPPORTED" = 0 ] || [ "$VN_ENABLED" = true ] || fail 'Vector Native v2 mTLS listener is disabled on this nano/spool instance'
          resolve_mtls_bundle
          VECTOR_HOST=${VECTOR_HOST:-$(host_of "$INGEST_ORIGIN")}
          VECTOR_PORT=${VECTOR_PORT:-6000}
          host_check "$VECTOR_HOST"; port_check "$VECTOR_PORT"
          if probe_vector_native_grpc "$VECTOR_HOST" "$VECTOR_PORT" mtls; then
            note "Vector Native v2 mTLS ($VECTOR_HOST:$VECTOR_PORT): preflight HealthCheck SERVING"
          elif [ "$GRPC_PROBE_STATE" = rejected ] || [ "$GRPC_PROBE_STATE" = server-ca-error ]; then
            fail "Vector Native v2 mTLS ($VECTOR_HOST:$VECTOR_PORT) rejected bundle ($GRPC_PROBE_STATE); check client.crt/client.key/ca.crt"
          else
            note "Vector Native v2 mTLS ($VECTOR_HOST:$VECTOR_PORT): unreachable from this host ($GRPC_PROBE_STATE); generating collector config anyway"
          fi
          # Best-effort catalog load for source selection / parser deployment (no per-source tokens required for :6000 mTLS).
          if request GET "$URL/api/ingest-tokens"; then
            LISTING=$RESPONSE
            printf '%s' "$LISTING" | records sources > "$WORK/sources" || : > "$WORK/sources"
            printf '%s' "$LISTING" | records tokens > "$WORK/tokens" || : > "$WORK/tokens"
            DELIVERY=$(get delivery "$LISTING" || :)
          else
            : > "$WORK/sources"; : > "$WORK/tokens"
          fi
          load_catalog
        else
          load_tokens
          load_catalog
          resolve_ingest
        fi
      fi
      : > "$WORK/selected"; : > "$WORK/agent-types"
      if [ "$COMMAND" = add-agent ]; then
        [ -n "$OS" ] || OS=$(prompt 'Endpoint OS (--os)' linux)
        case "$OS" in
          linux) [ "$JOURNALD" = 0 ] || printf '%s\n' linux_journald linux_sysmon > "$WORK/agent-types" ;;
          windows) printf '%s\n' windows_event windows_sysmon > "$WORK/agent-types" ;;
          *) fail 'OS must be linux or windows' ;;
        esac
        [ "$OS" != linux ] || [ "$JOURNALD" = 1 ] || [ -n "$FILES" ] || fail 'Nothing to collect'
        if [ "$JOURNALD" = 0 ] && [ -n "$FILES" ]; then NATIVE_INPUT=files_tag; fi
        if [ "$JOURNALD" = 1 ] && [ -n "$FILES" ]; then NATIVE_INPUT='tag", "files_tag'; fi
        if [ -n "$TARGET" ]; then
          target_check
          [[ "$TARGET" != *[!A-Za-z0-9._:\[\]-]* ]] || fail 'Invalid aggregator target'
          note 'Native aggregator hop requires a trusted private network; it has no source authentication'
        fi
      else
        select_sources
        if [ "$COMMAND" = add-aggregator ]; then UPSTREAM=agents; printf '%s\n' windows_event windows_sysmon linux_journald linux_sysmon > "$WORK/agent-types"; fi
      fi
      if [ -n "$FILES" ] && grep -Fxq "$FILE_SOURCE" "$WORK/agent-types"; then fail 'File source must differ from built-in agent routes'; fi
      [ -n "$OUT" ] || OUT=./onboarding/$COMMAND${OS:+-$OS}
      private_dir "$OUT"; OUT=$(cd "$OUT" && pwd)
      if [ -z "$TARGET" ] && [ "$TRANSPORT" = native ]; then
        private_dir "$OUT/tls"
        atomic "$OUT/tls/client.crt" < "$MTLS_CRT"
        atomic "$OUT/tls/client.key" < "$MTLS_KEY"
        if [ "${MTLS_USE_CA:-0}" = 1 ] && [ -n "$MTLS_CA" ]; then atomic "$OUT/tls/ca.crt" < "$MTLS_CA"; fi
        if [ "$DEPLOY_PARSERS" = 1 ]; then
          { cat "$WORK/agent-types"; awk '{print $1}' "$WORK/selected"; [ -z "$FILES" ] || printf '%s\n' "$FILE_SOURCE"; } | sort -u > "$WORK/wanted"
          while IFS= read -r st; do
            [ -z "$st" ] || review_parser "$st"
          done < "$WORK/wanted"
        fi
      elif [ -z "$TARGET" ]; then
        private_dir "$OUT/secrets"
        { cat "$WORK/agent-types"; awk '{print $1}' "$WORK/selected"; [ -z "$FILES" ] || printf '%s\n' "$FILE_SOURCE"; } | sort -u > "$WORK/wanted"
        while IFS= read -r st; do
          [ -n "$st" ] || continue
          review_parser "$st"
          credential "$st"
          printf '%s' "$TOKEN" | atomic "$OUT/secrets/$st"
        done < "$WORK/wanted"
        # Reject duplicates even when supplied under different file names.
        local previous='' current st
        while IFS= read -r st; do
          current=$(cat "$OUT/secrets/$st")
          case "$previous" in *"|$current|"*) fail 'A credential cannot be shared across source lanes' ;; esac
          previous=$previous'|'$current'|'
        done < "$WORK/wanted"
      fi
      render | atomic "$OUT/vector.toml"
      if [ "$COMMAND" != add-agent ]; then compose | atomic "$OUT/docker-compose.yml"; fi
      platform_artifacts
      if [ "$TRANSPORT" = native ] && [ -z "$TARGET" ]; then
        printf '%s\n' 'Generated with nano-connect for nano/spool Vector Native v2 mTLS (:6000).' 'Mount tls/ at /etc/vector/tls (0700 dir, 0600 key) — zero external Vector sidecar required on the server.' 'Syslog/aggregator: run docker compose up -d only on the intended collector host. Agents: install the generated service on the endpoint.' | atomic "$OUT/README.txt"
      else
        printf '%s\n' 'Generated with nano-connect. Mount secrets/ at /etc/vector/secrets (0700 dir, 0600 files).' 'Syslog/aggregator: run docker compose up -d only on the intended collector host. Agents: install the generated service on the endpoint. No installer runs automatically.' 'For bare-metal Vector, copy secrets to /etc/vector/secrets and supply vector.toml to your service.' 'For Windows, run the generated install-agent.ps1 as Administrator on the endpoint; secrets are ACL-restricted.' | atomic "$OUT/README.txt"
      fi
      note "Artifacts generated in $OUT"
      if [ "$RUN" = 1 ]; then
        [ "$COMMAND" != add-agent ] || fail 'Agent artifacts generated; install the service on the intended endpoint'
        run_here
      fi
      ;;
  esac
}
# Run unless sourced. Piped (`curl ... | bash -s -- args`) there is no
# BASH_SOURCE entry; under set -u it must not be dereferenced bare. Keep this
# the last line: bash has then read the whole script from stdin, so nothing
# main runs can consume script text.
if [ "${BASH_SOURCE[0]-$0}" = "$0" ]; then main "$@"; fi
