#!/usr/bin/env bash
# Rootless Caddy TLS reverse-proxy installer for Pi Web (systemd --user).
#
# Plan A1:
#   - keeps Pi Web on 127.0.0.1:30141
#   - installs a rootless Caddy binary into ~/.local/bin
#   - obtains a certificate per machine with acme.sh DNS-01
#   - runs Caddy as a systemd --user service bound to the VPN address
#
# The installer itself does not need root and does not modify pi-web.service.
#
# Cloudflare example (recommended):
#   ./scripts/install-caddy.sh \
#     --domain pi-a.vpn.example.com \
#     --bind 192.168.111.1 \
#     --cloudflare-token-file ~/.config/pi-web-caddy/cloudflare.token \
#     --acme-email you@example.com
#
# cloudflare.token can be a raw Cloudflare API token (one line) or an env-style
# file containing CF_Token=...; the script writes a private cloudflare.env and
# automatically selects acme.sh's dns_cf provider. The token needs Zone:Read and
# DNS:Edit for the zone (or the equivalent account-level permissions).
#
# Generic DNS provider example:
#   ./scripts/install-caddy.sh \
#     --domain pi-a.vpn.example.com \
#     --bind 192.168.111.1 \
#     --acme-dns-provider dns_cf \
#     --acme-env-file ~/.config/pi-web-caddy/acme.env \
#     --acme-email you@example.com
#
# acme.env should contain plain KEY=VALUE lines for the DNS provider, e.g.:
#   CF_Token=...
#   CF_Account_ID=...
# Keep credentials private: chmod 600 the token/env file.
#
# Before exposing the proxy, configure Pi Web Settings -> Remote Access:
#   - allowed host: pi-a.vpn.example.com
#   - password: at least 12 characters
set -euo pipefail

# ---------------------------------------------------------------------------
# Defaults
# ---------------------------------------------------------------------------
DOMAIN=""
BIND_ADDRESS="${PI_WEB_CADDY_BIND:-127.0.0.1}"
HTTPS_PORT="${PI_WEB_CADDY_HTTPS_PORT:-8443}"
PI_WEB_URL="${PI_WEB_CADDY_UPSTREAM:-http://127.0.0.1:30141}"
CONFIG_DIR="${PI_WEB_CADDY_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/pi-web-caddy}"
CERT_DIR="$CONFIG_DIR/certs"
CERT_FILE="${PI_WEB_CADDY_CERT_FILE:-}"
KEY_FILE="${PI_WEB_CADDY_KEY_FILE:-}"
CADDYFILE="$CONFIG_DIR/Caddyfile"
RELOAD_SCRIPT="$CONFIG_DIR/reload-caddy.sh"

UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_NAME="pi-web-caddy.service"
UNIT_PATH="$UNIT_DIR/$UNIT_NAME"
TIMER_SERVICE_NAME="pi-web-caddy-cert-renew.service"
TIMER_NAME="pi-web-caddy-cert-renew.timer"
TIMER_SERVICE_PATH="$UNIT_DIR/$TIMER_SERVICE_NAME"
TIMER_PATH="$UNIT_DIR/$TIMER_NAME"

CADDY_BIN_OVERRIDE="${PI_WEB_CADDY_BIN:-}"
CADDY_VERSION_OVERRIDE="${PI_WEB_CADDY_VERSION:-}"
CADDY_BIN=""

ACME_HOME="${PI_WEB_ACME_HOME:-$HOME/.acme.sh}"
ACME_SH=""
ACME_DNS_PROVIDER="${PI_WEB_ACME_DNS_PROVIDER:-}"
ACME_ENV_FILE="${PI_WEB_ACME_ENV_FILE:-}"
ACME_EMAIL="${PI_WEB_ACME_EMAIL:-}"
ACME_SERVER="${PI_WEB_ACME_SERVER:-letsencrypt}"
CLOUDFLARE_TOKEN_FILE="${PI_WEB_CLOUDFLARE_TOKEN_FILE:-}"
CLOUDFLARE_ACCOUNT_ID="${PI_WEB_CLOUDFLARE_ACCOUNT_ID:-${CF_Account_ID:-}}"
CLOUDFLARE_ZONE_ID="${PI_WEB_CLOUDFLARE_ZONE_ID:-${CF_Zone_ID:-}}"
CLOUDFLARE_FILE_TOKEN=""
CLOUDFLARE_FILE_ACCOUNT_ID=""
CLOUDFLARE_FILE_ZONE_ID=""

EXTERNAL_CERT_FILE=""
EXTERNAL_KEY_FILE=""
FORCE_CERT=0
NO_START=0
UNINSTALL=0
PURGE=0
ACME_MODE=1

TMP_DIR=""

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------
log() { printf 'install-caddy: %s\n' "$*"; }
warn() { printf 'install-caddy: warning: %s\n' "$*" >&2; }
fail() { printf 'install-caddy: error: %s\n' "$*" >&2; exit 1; }

cleanup() {
  local status=$?
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf -- "$TMP_DIR"
  fi
  exit "$status"
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: scripts/install-caddy.sh --domain HOST [options]

  --domain HOST              Public DNS name for this Pi Web (required)
  --bind ADDR                Address Caddy listens on (default: 127.0.0.1;
                             use the EasyTier/WireGuard address for VPN access)
  --https-port N             HTTPS port (default: 8443; <1024 may need root)
  --upstream URL             Pi Web upstream (default: http://127.0.0.1:30141)

  --cert-file PATH           Use an existing certificate instead of acme.sh
  --key-file PATH            Use an existing private key with --cert-file

  --acme-dns-provider NAME   acme.sh DNS provider, e.g. dns_cf. Optional when
                             using --cloudflare-token-file or when CF_Token is
                             present in --acme-env-file.
  --acme-env-file PATH       KEY=VALUE file with DNS API credentials
                             (default: ~/.config/pi-web-caddy/acme.env)
  --acme-email EMAIL         ACME account email (optional, recommended)
  --acme-server NAME|URL     ACME server (default: letsencrypt)
  --acme-home DIR            acme.sh installation dir (default: ~/.acme.sh)

  --cloudflare-token-file PATH
                             Cloudflare API token file (raw token or CF_Token=...).
                             Automatically selects dns_cf and writes
                             ~/.config/pi-web-caddy/cloudflare.env (chmod 600).
                             Cannot be combined with --acme-env-file.
  --cloudflare-account-id ID Cloudflare Account ID (optional; also read from
                             CF_Account_ID or the token file)
  --cloudflare-zone-id ID    Cloudflare Zone ID (optional; also read from
                             CF_Zone_ID or the token file)

  --caddy-bin PATH           Use an existing Caddy binary
  --caddy-version VER        Caddy version to download when installing
  --force-cert               Force acme.sh to reissue the certificate

  --no-start                 Write/enable units but do not start them
  --uninstall                Stop and remove the Caddy units
  --purge                    With --uninstall, also remove the Caddy config,
                             certificates, acme.env, and cloudflare.env
  -h, --help                 Show this help

Examples:
  scripts/install-caddy.sh --domain pi-a.vpn.example.com --bind 192.168.111.1 \
    --cloudflare-token-file ~/.config/pi-web-caddy/cloudflare.token \
    --acme-email you@example.com

  scripts/install-caddy.sh --domain pi-a.vpn.example.com --bind 192.168.111.1 \
    --acme-dns-provider dns_cf \
    --acme-env-file ~/.config/pi-web-caddy/acme.env \
    --acme-email you@example.com

  scripts/install-caddy.sh --domain pi-a.vpn.example.com --bind 192.168.111.1 \
    --cert-file /etc/ssl/pi-a/fullchain.pem \
    --key-file /etc/ssl/pi-a/privkey.pem
EOF
}

# ---------------------------------------------------------------------------
# Arguments
# ---------------------------------------------------------------------------
while (( $# > 0 )); do
  case "$1" in
    --domain) DOMAIN="${2:?--domain needs a hostname}"; shift 2 ;;
    --bind|--bind-address) BIND_ADDRESS="${2:?--bind needs an address}"; shift 2 ;;
    --https-port) HTTPS_PORT="${2:?--https-port needs a number}"; shift 2 ;;
    --upstream|--pi-web-url) PI_WEB_URL="${2:?--upstream needs a URL}"; shift 2 ;;
    --cert-file) EXTERNAL_CERT_FILE="${2:?--cert-file needs a path}"; shift 2 ;;
    --key-file) EXTERNAL_KEY_FILE="${2:?--key-file needs a path}"; shift 2 ;;
    --acme-dns-provider|--dns) ACME_DNS_PROVIDER="${2:?--acme-dns-provider needs a name}"; shift 2 ;;
    --acme-env-file) ACME_ENV_FILE="${2:?--acme-env-file needs a path}"; shift 2 ;;
    --acme-email|--email) ACME_EMAIL="${2:?--acme-email needs an address}"; shift 2 ;;
    --acme-server) ACME_SERVER="${2:?--acme-server needs a name or URL}"; shift 2 ;;
    --acme-home) ACME_HOME="${2:?--acme-home needs a path}"; shift 2 ;;
    --cloudflare-token-file) CLOUDFLARE_TOKEN_FILE="${2:?--cloudflare-token-file needs a path}"; shift 2 ;;
    --cloudflare-account-id) CLOUDFLARE_ACCOUNT_ID="${2:?--cloudflare-account-id needs an id}"; shift 2 ;;
    --cloudflare-zone-id) CLOUDFLARE_ZONE_ID="${2:?--cloudflare-zone-id needs an id}"; shift 2 ;;
    --caddy-bin) CADDY_BIN_OVERRIDE="${2:?--caddy-bin needs a path}"; shift 2 ;;
    --caddy-version) CADDY_VERSION_OVERRIDE="${2:?--caddy-version needs a version}"; shift 2 ;;
    --force-cert) FORCE_CERT=1; shift ;;
    --no-start) NO_START=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge) PURGE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; fail "unknown argument: $1" ;;
  esac
done

expand_home() {
  local value="$1"
  printf '%s\n' "${value/#\~/$HOME}"
}

abs_path() {
  local value="$1"
  [[ "$value" == /* ]] || value="$PWD/$value"
  printf '%s\n' "$value"
}

CONFIG_DIR="$(expand_home "$CONFIG_DIR")"
CERT_DIR="$CONFIG_DIR/certs"
CADDYFILE="$CONFIG_DIR/Caddyfile"
RELOAD_SCRIPT="$CONFIG_DIR/reload-caddy.sh"
UNIT_DIR="$(expand_home "$UNIT_DIR")"
UNIT_PATH="$UNIT_DIR/$UNIT_NAME"
TIMER_SERVICE_PATH="$UNIT_DIR/$TIMER_SERVICE_NAME"
TIMER_PATH="$UNIT_DIR/$TIMER_NAME"
ACME_HOME="$(expand_home "$ACME_HOME")"
ACME_SH="$ACME_HOME/acme.sh"

if (( PURGE )) && (( ! UNINSTALL )); then
  fail "--purge requires --uninstall"
fi

if (( ! UNINSTALL )); then
  [[ -n "$DOMAIN" ]] || fail "--domain is required"
  [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] \
    || fail "--domain must be a DNS hostname without scheme, port, path, or wildcard: $DOMAIN"
  [[ "$DOMAIN" != *".."* ]] || fail "--domain contains an empty label: $DOMAIN"
  [[ ! "$DOMAIN" =~ ^[0-9.]+$ ]] || fail "--domain must be a DNS name, not an IP address: $DOMAIN"

  case "$BIND_ADDRESS" in
    ""|0.0.0.0|::|\*) fail "--bind must be a specific address, not '$BIND_ADDRESS'" ;;
  esac
  if [[ "$BIND_ADDRESS" == "127.0.0.1" || "$BIND_ADDRESS" == "::1" || "$BIND_ADDRESS" == "localhost" ]]; then
    warn "--bind is loopback; only local clients can reach this proxy. Use --bind <EasyTier/WireGuard address> for VPN access"
  fi

  [[ "$HTTPS_PORT" =~ ^[0-9]+$ ]] || fail "--https-port must be numeric: $HTTPS_PORT"
  (( HTTPS_PORT >= 1 && HTTPS_PORT <= 65535 )) || fail "--https-port must be between 1 and 65535"
  if (( HTTPS_PORT < 1024 )); then
    warn "port $HTTPS_PORT is privileged; a rootless systemd --user Caddy may fail to bind it. Use 8443 unless unprivileged port start is lowered"
  fi

  if [[ "$PI_WEB_URL" != *://* ]]; then
    PI_WEB_URL="http://$PI_WEB_URL"
  fi
  [[ "$PI_WEB_URL" =~ ^https?:// ]] || fail "--upstream must be an http:// or https:// URL: $PI_WEB_URL"

  if [[ -n "$EXTERNAL_CERT_FILE" || -n "$EXTERNAL_KEY_FILE" ]]; then
    [[ -n "$EXTERNAL_CERT_FILE" && -n "$EXTERNAL_KEY_FILE" ]] \
      || fail "--cert-file and --key-file must be given together"
    EXTERNAL_CERT_FILE="$(abs_path "$(expand_home "$EXTERNAL_CERT_FILE")")"
    EXTERNAL_KEY_FILE="$(abs_path "$(expand_home "$EXTERNAL_KEY_FILE")")"
    CERT_FILE="$EXTERNAL_CERT_FILE"
    KEY_FILE="$EXTERNAL_KEY_FILE"
    ACME_MODE=0
  else
    # The provider may be omitted for Cloudflare: it is resolved from
    # --cloudflare-token-file or from CF_Token in --acme-env-file.
    CERT_FILE="${CERT_FILE:-$CERT_DIR/fullchain.pem}"
    KEY_FILE="${KEY_FILE:-$CERT_DIR/privkey.pem}"
    CERT_FILE="$(abs_path "$(expand_home "$CERT_FILE")")"
    KEY_FILE="$(abs_path "$(expand_home "$KEY_FILE")")"
    ACME_MODE=1
  fi
fi

# ---------------------------------------------------------------------------
# Environment checks
# ---------------------------------------------------------------------------
require_commands() {
  local missing=()
  local cmd
  for cmd in "$@"; do
    command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd")
  done
  if (( ${#missing[@]} > 0 )); then
    fail "missing required commands: ${missing[*]}; install them first (e.g. sudo apt-get install -y curl tar coreutils git openssl ca-certificates)"
  fi
}

check_environment() {
  [[ "$(uname -s)" == "Linux" ]] || fail "this installer targets Linux with systemd --user"
  command -v systemctl >/dev/null 2>&1 || fail "systemctl not found; systemd --user is required"
  require_commands curl
}

# ---------------------------------------------------------------------------
# Caddy binary
# ---------------------------------------------------------------------------
caddy_arch() {
  case "$(uname -m)" in
    x86_64|amd64) printf '%s\n' amd64 ;;
    aarch64|arm64) printf '%s\n' arm64 ;;
    armv7l|armv7) printf '%s\n' armv7 ;;
    armv6l|armv6) printf '%s\n' armv6 ;;
    riscv64) printf '%s\n' riscv64 ;;
    *) fail "unsupported architecture for Caddy download: $(uname -m)" ;;
  esac
}

latest_caddy_version() {
  local latest
  latest="$(curl -fsSL --max-time 20 \
    https://api.github.com/repos/caddyserver/caddy/releases/latest 2>/dev/null \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\([^"]*\)".*/\1/p' \
    | head -n 1 || true)"
  [[ -n "$latest" ]] || fail "could not determine the latest Caddy version; pass --caddy-version"
  printf '%s\n' "$latest"
}

ensure_tmp_dir() {
  if [[ -z "$TMP_DIR" ]]; then
    TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pi-web-caddy.XXXXXX")"
  fi
}

install_caddy_binary() {
  require_commands curl tar sha512sum
  local arch version tarball url expected actual
  arch="$(caddy_arch)"
  version="${CADDY_VERSION_OVERRIDE#v}"
  if [[ -z "$version" ]]; then
    version="$(latest_caddy_version)"
  fi
  tarball="caddy_${version}_linux_${arch}.tar.gz"
  url="https://github.com/caddyserver/caddy/releases/download/v${version}/${tarball}"

  ensure_tmp_dir
  log "downloading Caddy v${version} (${arch})"
  curl -fL --retry 3 --connect-timeout 20 -o "$TMP_DIR/$tarball" "$url" \
    || fail "Caddy download failed: $url"

  if curl -fsSL --max-time 20 -o "$TMP_DIR/$tarball.sha512" "${url}.sha512" 2>/dev/null; then
    expected="$(awk 'NR==1 {print $1}' "$TMP_DIR/$tarball.sha512")"
    actual="$(sha512sum "$TMP_DIR/$tarball" | awk '{print $1}')"
    [[ -n "$expected" && "$expected" == "$actual" ]] \
      || fail "Caddy download checksum mismatch for $tarball"
    log "verified Caddy download checksum"
  else
    warn "Caddy checksum file unavailable; continuing without checksum verification"
  fi

  tar -xzf "$TMP_DIR/$tarball" -C "$TMP_DIR" caddy \
    || fail "could not extract caddy from $tarball"
  mkdir -p -- "$HOME/.local/bin"
  install -m 755 "$TMP_DIR/caddy" "$HOME/.local/bin/caddy"
  CADDY_BIN="$HOME/.local/bin/caddy"
  log "installed Caddy at $CADDY_BIN"
}

resolve_caddy() {
  local candidate
  if [[ -n "$CADDY_BIN_OVERRIDE" ]]; then
    candidate="$(abs_path "$(expand_home "$CADDY_BIN_OVERRIDE")")"
    [[ -x "$candidate" ]] || fail "--caddy-bin is not executable: $candidate"
    CADDY_BIN="$candidate"
  elif candidate="$(command -v caddy 2>/dev/null)" && [[ -x "$candidate" ]]; then
    CADDY_BIN="$candidate"
  elif [[ -x "$HOME/.local/bin/caddy" ]]; then
    CADDY_BIN="$HOME/.local/bin/caddy"
  else
    install_caddy_binary
  fi
  "$CADDY_BIN" version >/dev/null 2>&1 || fail "not a usable Caddy binary: $CADDY_BIN"
  log "using Caddy at $CADDY_BIN"
}

# ---------------------------------------------------------------------------
# acme.sh
# ---------------------------------------------------------------------------
ensure_acme_sh() {
  if [[ -x "$ACME_SH" ]]; then
    log "using acme.sh at $ACME_SH"
    return
  fi
  if [[ -e "$ACME_HOME" ]]; then
    fail "$ACME_HOME exists but $ACME_SH is missing; remove or fix it and re-run"
  fi
  require_commands git curl openssl
  ensure_tmp_dir
  log "installing acme.sh into $ACME_HOME"
  mkdir -p -- "$(dirname -- "$ACME_HOME")"
  git clone --depth 1 https://github.com/acmesh-official/acme.sh.git "$TMP_DIR/acme.sh" >/dev/null 2>&1 \
    || fail "git clone acme.sh failed"
  mv -- "$TMP_DIR/acme.sh" "$ACME_HOME"
  chmod 755 "$ACME_SH"
  log "installed acme.sh at $ACME_SH"
}

env_has_cf_token() {
  local file="$1"
  grep -Eq '^[[:space:]]*(export[[:space:]]+)?CF_Token=' "$file"
}

clean_env_value() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  if (( ${#value} >= 2 )); then
    if [[ "${value:0:1}" == '"' && "${value: -1}" == '"' ]]; then
      value="${value:1:${#value}-2}"
    fi
    if [[ "${value:0:1}" == "'" && "${value: -1}" == "'" ]]; then
      value="${value:1:${#value}-2}"
    fi
  fi
  printf '%s\n' "$value"
}

parse_cloudflare_token_file() {
  local file="$1" line value first_raw=""
  [[ -r "$file" ]] || fail "Cloudflare token file is not readable: $file"
  CLOUDFLARE_FILE_TOKEN=""
  CLOUDFLARE_FILE_ACCOUNT_ID=""
  CLOUDFLARE_FILE_ZONE_ID=""

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue

    if [[ "$line" =~ ^(export[[:space:]]+)?CF_Token=(.*)$ ]]; then
      value="$(clean_env_value "${BASH_REMATCH[2]}")"
      CLOUDFLARE_FILE_TOKEN="$value"
      continue
    fi
    if [[ "$line" =~ ^(export[[:space:]]+)?CF_Account_ID=(.*)$ ]]; then
      value="$(clean_env_value "${BASH_REMATCH[2]}")"
      CLOUDFLARE_FILE_ACCOUNT_ID="$value"
      continue
    fi
    if [[ "$line" =~ ^(export[[:space:]]+)?CF_Zone_ID=(.*)$ ]]; then
      value="$(clean_env_value "${BASH_REMATCH[2]}")"
      CLOUDFLARE_FILE_ZONE_ID="$value"
      continue
    fi
    if [[ -z "$first_raw" && "$line" != *=* ]]; then
      first_raw="$line"
    fi
  done < "$file"

  if [[ -z "$CLOUDFLARE_FILE_TOKEN" ]]; then
    CLOUDFLARE_FILE_TOKEN="$first_raw"
  fi
}

validate_cloudflare_token() {
  local token="$1"
  [[ -n "$token" ]] || fail "Cloudflare token is empty; put a raw token or CF_Token=... in the token file"
  [[ "$token" =~ [[:space:]] ]] && fail "Cloudflare token contains whitespace"
  [[ "$token" == *"'"* ]] && fail "Cloudflare token contains a single quote; refusing to write an env file"
  [[ "$token" =~ ^[A-Za-z0-9._~+/-]+$ ]] \
    || fail "Cloudflare token contains unexpected characters (expected token charset)"
}

validate_cloudflare_id() {
  local name="$1" value="$2"
  [[ -z "$value" || "$value" =~ ^[A-Za-z0-9_-]+$ ]] \
    || fail "$name contains unexpected characters: $value"
}

write_cloudflare_env() {
  local token="$1" account_id="$2" zone_id="$3" tmp
  mkdir -p -- "$(dirname -- "$ACME_ENV_FILE")"
  chmod 700 -- "$(dirname -- "$ACME_ENV_FILE")" 2>/dev/null || true
  tmp="${ACME_ENV_FILE}.tmp.$$"
  (
    umask 077
    {
      printf "CF_Token='%s'\n" "$token"
      if [[ -n "$account_id" ]]; then
        printf "CF_Account_ID='%s'\n" "$account_id"
      fi
      if [[ -n "$zone_id" ]]; then
        printf "CF_Zone_ID='%s'\n" "$zone_id"
      fi
    } > "$tmp"
  )
  mv -- "$tmp" "$ACME_ENV_FILE"
  chmod 600 -- "$ACME_ENV_FILE"
  log "wrote Cloudflare DNS env file $ACME_ENV_FILE"
}

prepare_acme_env() {
  mkdir -p -- "$CONFIG_DIR"
  chmod 700 -- "$CONFIG_DIR" 2>/dev/null || true

  if [[ -n "$CLOUDFLARE_TOKEN_FILE" ]]; then
    if [[ -n "$ACME_ENV_FILE" ]]; then
      fail "--acme-env-file and --cloudflare-token-file cannot be used together"
    fi
    if [[ -n "$ACME_DNS_PROVIDER" && "$ACME_DNS_PROVIDER" != "dns_cf" ]]; then
      fail "--cloudflare-token-file requires DNS provider dns_cf (got $ACME_DNS_PROVIDER)"
    fi
    ACME_DNS_PROVIDER="dns_cf"
    ACME_ENV_FILE="$CONFIG_DIR/cloudflare.env"

    local token_file token
    token_file="$(abs_path "$(expand_home "$CLOUDFLARE_TOKEN_FILE")")"
    parse_cloudflare_token_file "$token_file"
    token="$CLOUDFLARE_FILE_TOKEN"
    if [[ -z "$CLOUDFLARE_ACCOUNT_ID" ]]; then
      CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_FILE_ACCOUNT_ID"
    fi
    if [[ -z "$CLOUDFLARE_ZONE_ID" ]]; then
      CLOUDFLARE_ZONE_ID="$CLOUDFLARE_FILE_ZONE_ID"
    fi
    validate_cloudflare_token "$token"
    validate_cloudflare_id "--cloudflare-account-id" "$CLOUDFLARE_ACCOUNT_ID"
    validate_cloudflare_id "--cloudflare-zone-id" "$CLOUDFLARE_ZONE_ID"
    write_cloudflare_env "$token" "$CLOUDFLARE_ACCOUNT_ID" "$CLOUDFLARE_ZONE_ID"
    return
  fi

  ACME_ENV_FILE="${ACME_ENV_FILE:-$CONFIG_DIR/acme.env}"
  ACME_ENV_FILE="$(abs_path "$(expand_home "$ACME_ENV_FILE")")"

  if [[ -z "$ACME_DNS_PROVIDER" ]]; then
    if [[ -r "$ACME_ENV_FILE" ]] && env_has_cf_token "$ACME_ENV_FILE"; then
      ACME_DNS_PROVIDER="dns_cf"
      log "detected CF_Token in $ACME_ENV_FILE; using DNS provider dns_cf"
    else
      fail "--acme-dns-provider is required (or use --cloudflare-token-file, or put CF_Token in $ACME_ENV_FILE)"
    fi
  fi

  if [[ "$ACME_DNS_PROVIDER" == "dns_cf" && -r "$ACME_ENV_FILE" ]] \
    && ! env_has_cf_token "$ACME_ENV_FILE"; then
    fail "DNS provider dns_cf requires CF_Token in $ACME_ENV_FILE"
  fi

  [[ -r "$ACME_ENV_FILE" ]] \
    || fail "ACME env file is not readable: $ACME_ENV_FILE (create it with chmod 600 and DNS provider KEY=VALUE lines)"
}

load_acme_env() {
  [[ -r "$ACME_ENV_FILE" ]] || fail "ACME env file is not readable: $ACME_ENV_FILE (create it with chmod 600 and DNS provider KEY=VALUE lines)"
  local mode
  mode="$(stat -c '%a' "$ACME_ENV_FILE" 2>/dev/null || true)"
  if [[ -n "$mode" && "$mode" != "600" && "$mode" != "400" ]]; then
    warn "$ACME_ENV_FILE has permissions $mode; run: chmod 600 $ACME_ENV_FILE"
  fi
  set -a
  # shellcheck disable=SC1090
  source "$ACME_ENV_FILE"
  set +a
}

ensure_acme_cert() {
  load_acme_env
  ensure_acme_sh

  if [[ -n "$ACME_EMAIL" ]]; then
    log "registering ACME account email $ACME_EMAIL"
    "$ACME_SH" --home "$ACME_HOME" --server "$ACME_SERVER" \
      --register-account -m "$ACME_EMAIL" \
      || fail "acme.sh --register-account failed"
  fi

  local ecc_dir="$ACME_HOME/${DOMAIN}_ecc"
  if (( FORCE_CERT )) || [[ ! -f "$ecc_dir/fullchain.cer" ]]; then
    log "issuing certificate for $DOMAIN via $ACME_DNS_PROVIDER"
    local issue_args=(
      --home "$ACME_HOME"
      --server "$ACME_SERVER"
      --issue
      --dns "$ACME_DNS_PROVIDER"
      -d "$DOMAIN"
      --keylength ec-384
    )
    if (( FORCE_CERT )); then
      issue_args+=(--force)
    fi
    "$ACME_SH" "${issue_args[@]}" || fail "acme.sh --issue failed for $DOMAIN"
  else
    log "reusing existing acme.sh certificate for $DOMAIN"
  fi

  mkdir -p -- "$(dirname -- "$CERT_FILE")" "$(dirname -- "$KEY_FILE")"
  log "installing certificate to $CERT_FILE"
  "$ACME_SH" --home "$ACME_HOME" --install-cert -d "$DOMAIN" --ecc \
    --fullchain-file "$CERT_FILE" \
    --key-file "$KEY_FILE" \
    --reloadcmd "$RELOAD_SCRIPT" \
    || fail "acme.sh --install-cert failed for $DOMAIN"
  chmod 600 -- "$KEY_FILE" 2>/dev/null || true
}

ensure_external_cert() {
  [[ -r "$CERT_FILE" ]] || fail "certificate file is not readable: $CERT_FILE"
  [[ -r "$KEY_FILE" ]] || fail "private key file is not readable: $KEY_FILE"
  log "using existing certificate: $CERT_FILE"
}

# ---------------------------------------------------------------------------
# Caddy configuration and systemd --user units
# ---------------------------------------------------------------------------
write_if_changed() {
  local path="$1" tmp
  mkdir -p -- "$(dirname -- "$path")"
  tmp="${path}.tmp.$$"
  cat > "$tmp"
  if [[ -f "$path" ]] && cmp -s -- "$tmp" "$path"; then
    rm -f -- "$tmp"
    log "$path unchanged"
  else
    mv -- "$tmp" "$path"
    log "wrote $path"
  fi
}

write_reload_script() {
  mkdir -p -- "$CONFIG_DIR"
  cat > "$RELOAD_SCRIPT" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if systemctl --user is-active --quiet "$UNIT_NAME" 2>/dev/null; then
  exec "$CADDY_BIN" reload --config "$CADDYFILE" --adapter caddyfile
fi
EOF
  chmod 700 -- "$RELOAD_SCRIPT"
  log "wrote $RELOAD_SCRIPT"
}

write_caddyfile() {
  local bind_value="$BIND_ADDRESS"
  if [[ "$bind_value" == *:* && "$bind_value" != \[* ]]; then
    bind_value="[$bind_value]"
  fi

  write_if_changed "$CADDYFILE" <<EOF
{
	auto_https off
}

https://${DOMAIN}:${HTTPS_PORT} {
	bind ${bind_value}
	tls "${CERT_FILE}" "${KEY_FILE}"
	reverse_proxy ${PI_WEB_URL} {
		header_up Host {host}
		header_up X-Forwarded-Proto https
		flush_interval -1
	}
}
EOF
  chmod 600 -- "$CADDYFILE"
}

validate_caddyfile() {
  log "validating $CADDYFILE"
  "$CADDY_BIN" validate --config "$CADDYFILE" --adapter caddyfile \
    || fail "Caddyfile validation failed"
}

write_unit() {
  local service_path
  service_path="$(dirname -- "$CADDY_BIN"):/usr/local/bin:/usr/bin:/bin"
  write_if_changed "$UNIT_PATH" <<EOF
# Managed by scripts/install-caddy.sh
[Unit]
Description=Pi Web Caddy TLS reverse proxy
After=network.target pi-web.service

[Service]
Type=simple
WorkingDirectory=$HOME
Environment=HOME=$HOME
Environment=XDG_CONFIG_HOME=${XDG_CONFIG_HOME:-$HOME/.config}
Environment=XDG_DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
Environment=PATH=$service_path
ExecStart=$CADDY_BIN run --config $CADDYFILE --adapter caddyfile
Restart=on-failure
RestartSec=3
TimeoutStopSec=10
LimitNOFILE=4096

[Install]
WantedBy=default.target
EOF
}

write_timer_units() {
  local runtime_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  write_if_changed "$TIMER_SERVICE_PATH" <<EOF
# Managed by scripts/install-caddy.sh
[Unit]
Description=Renew Pi Web Caddy certificate
After=network.target

[Service]
Type=oneshot
Environment=HOME=$HOME
Environment=XDG_RUNTIME_DIR=$runtime_dir
Environment=ACME_HOME=$ACME_HOME
EnvironmentFile=$ACME_ENV_FILE
ExecStart=$ACME_SH --home $ACME_HOME --cron
EOF
  write_if_changed "$TIMER_PATH" <<EOF
# Managed by scripts/install-caddy.sh
[Unit]
Description=Daily renew Pi Web Caddy certificate

[Timer]
OnCalendar=*-*-* 03:17:00
RandomizedDelaySec=3600
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

# ---------------------------------------------------------------------------
# Service lifecycle
# ---------------------------------------------------------------------------
ensure_linger() {
  command -v loginctl >/dev/null 2>&1 || { warn "loginctl missing; the user service may stop at logout"; return; }
  local user
  user="$(id -un)"
  if [[ -e "/var/lib/systemd/linger/$user" ]]; then
    return
  fi
  if loginctl enable-linger "$user" >/dev/null 2>&1; then
    log "enabled lingering for $user (service survives logout)"
  else
    warn "could not enable lingering; run: sudo loginctl enable-linger $user"
  fi
}

check_pi_web_upstream() {
  local code
  code="$(curl --silent --max-time 2 --output /dev/null --write-out '%{http_code}' \
    "${PI_WEB_URL%/}/api/agent/running" 2>/dev/null || true)"
  case "$code" in
    200|401) log "pi-web upstream reachable at $PI_WEB_URL (HTTP $code)" ;;
    *) warn "pi-web is not reachable at $PI_WEB_URL (HTTP ${code:-000}); Caddy will return 502 until pi-web is running" ;;
  esac
}

check_pi_web_remote_access() {
  local config="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/pi-web.json"
  if [[ -f "$config" ]]; then
    if ! grep -Fq "\"$DOMAIN\"" "$config"; then
      warn "domain $DOMAIN is not listed in $config; add it in Pi Web Settings -> Remote Access"
    fi
  else
    warn "pi-web remote access config not found at $config; configure allowed host $DOMAIN and a password in Pi Web Settings -> Remote Access"
  fi
}

wait_for_caddy() {
  local attempt code resolve_host="$BIND_ADDRESS"
  if [[ "$resolve_host" == *:* && "$resolve_host" != \[* ]]; then
    resolve_host="[$resolve_host]"
  fi
  for ((attempt = 1; attempt <= 20; attempt++)); do
    if systemctl --user is-active --quiet "$UNIT_NAME" 2>/dev/null; then
      code="$(curl --silent --max-time 5 --output /dev/null --write-out '%{http_code}' \
        --resolve "$DOMAIN:$HTTPS_PORT:$resolve_host" \
        "https://$DOMAIN:$HTTPS_PORT/api/agent/running" 2>/dev/null || true)"
      case "$code" in
        200|401) return 0 ;;
      esac
    fi
    sleep 1
  done
  return 1
}

start_services() {
  ensure_linger
  systemctl --user daemon-reload
  systemctl --user enable "$UNIT_NAME" >/dev/null 2>&1 || warn "could not enable $UNIT_NAME"
  if (( ACME_MODE )); then
    systemctl --user enable "$TIMER_NAME" >/dev/null 2>&1 || warn "could not enable $TIMER_NAME"
  fi

  if (( NO_START )); then
    log "units enabled but not started (--no-start)"
    return
  fi

  log "starting $UNIT_NAME"
  systemctl --user restart "$UNIT_NAME" || fail "systemctl --user restart $UNIT_NAME failed"
  if wait_for_caddy; then
    log "healthy: https://$DOMAIN:$HTTPS_PORT/"
  else
    warn "Caddy started but did not answer with HTTP 200/401 within 20s"
    warn "inspect: systemctl --user status $UNIT_NAME; journalctl --user -u $UNIT_NAME -n 50"
  fi

  if (( ACME_MODE )); then
    systemctl --user enable --now "$TIMER_NAME" >/dev/null 2>&1 \
      || warn "could not start $TIMER_NAME; check: systemctl --user status $TIMER_NAME"
  fi
}

# ---------------------------------------------------------------------------
# Uninstall
# ---------------------------------------------------------------------------
uninstall() {
  log "uninstalling $UNIT_NAME and $TIMER_NAME"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user disable --now "$TIMER_NAME" >/dev/null 2>&1 || true
    systemctl --user disable --now "$UNIT_NAME" >/dev/null 2>&1 || true
    rm -f -- "$UNIT_PATH" "$TIMER_SERVICE_PATH" "$TIMER_PATH"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  else
    rm -f -- "$UNIT_PATH" "$TIMER_SERVICE_PATH" "$TIMER_PATH"
  fi

  if (( PURGE )); then
    case "$CONFIG_DIR" in
      "$HOME"/*|"${XDG_CONFIG_HOME:-$HOME/.config}"/*) ;;
      *) fail "refusing to purge unexpected config dir: $CONFIG_DIR" ;;
    esac
    if [[ -d "$CONFIG_DIR" ]]; then
      log "removing $CONFIG_DIR"
      rm -rf -- "$CONFIG_DIR"
    fi
  else
    log "kept $CONFIG_DIR (use --purge to remove Caddyfile, certificates, and acme.env)"
  fi

  log "pi-web.service was not modified"
  log "Caddy binary and $ACME_HOME were left in place"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
main() {
  if (( UNINSTALL )); then
    uninstall
    return
  fi

  if (( ACME_MODE )); then
    prepare_acme_env
  else
    [[ -r "$CERT_FILE" ]] || fail "certificate file is not readable: $CERT_FILE"
    [[ -r "$KEY_FILE" ]] || fail "private key file is not readable: $KEY_FILE"
  fi

  check_environment
  resolve_caddy

  mkdir -p -- "$CONFIG_DIR" "$(dirname -- "$CERT_FILE")" "$(dirname -- "$KEY_FILE")"
  chmod 700 -- "$CONFIG_DIR" 2>/dev/null || true

  write_reload_script

  if (( ACME_MODE )); then
    ensure_acme_cert
  else
    ensure_external_cert
  fi

  write_caddyfile
  validate_caddyfile
  write_unit
  if (( ACME_MODE )); then
    write_timer_units
  fi

  check_pi_web_upstream
  check_pi_web_remote_access
  start_services

  cat <<EOF

Pi Web Caddy installed.

  Site URL       https://$DOMAIN:$HTTPS_PORT/
  Bind           $BIND_ADDRESS:$HTTPS_PORT
  Upstream       $PI_WEB_URL
  Caddy binary   $CADDY_BIN
  Caddyfile      $CADDYFILE
  Unit           $UNIT_PATH
  Status         systemctl --user status $UNIT_NAME
  Logs           journalctl --user -u $UNIT_NAME -f
  Restart        systemctl --user restart $UNIT_NAME
  Uninstall      $0 --uninstall [--purge]

  Before exposing this proxy, set in Pi Web Settings -> Remote Access:
    - allowed host: $DOMAIN
    - password: at least 12 characters

EOF

  if (( ACME_MODE )); then
    cat <<EOF
  Certificate    $CERT_FILE
  DNS provider   $ACME_DNS_PROVIDER
  ACME env       $ACME_ENV_FILE
  Renew timer    systemctl --user status $TIMER_NAME
  ACME logs      journalctl --user -u $TIMER_SERVICE_NAME -n 50
EOF
  fi
}

main "$@"
