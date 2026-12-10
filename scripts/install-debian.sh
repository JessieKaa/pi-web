#!/usr/bin/env bash
# One-shot rootless installer for Pi Web on Debian-family Linux.
#
# Installs a production (standalone TanStack/Nitro) build into ~/.local/share/pi-web,
# registers it as a systemd --user service (no root, no sudo for the service itself),
# and optionally seeds ~/.pi/agent from another machine's config files.
#
#   ./scripts/install-debian.sh
#   ./scripts/install-debian.sh --config-from vvv@10.11.77.28:.pi/agent
#   ./scripts/install-debian.sh --port 8080 --host 127.0.0.1
#   ./scripts/install-debian.sh --uninstall
#
# Node resolution order: --node-bin, $PI_WEB_NODE_BIN, node on PATH, ~/.nvm, then a
# fresh rootless nvm install. Homebrew, apt, and other system installs are only used
# when they are already present, so the freshly installed service never needs root.
set -euo pipefail

# ---------------------------------------------------------------------------
# Defaults
# ---------------------------------------------------------------------------
REPO_DIR=""
DEPLOY_DIR="${PI_WEB_DEPLOY_DIR:-$HOME/.local/share/pi-web}"
LAUNCHER="$HOME/.local/bin/pi-web-launcher.sh"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT_NAME="pi-web.service"
UNIT_PATH="$UNIT_DIR/$UNIT_NAME"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

PORT="${PI_WEB_PORT:-30141}"
HOST="${PI_WEB_HOST:-127.0.0.1}"
IDLE_TIMEOUT_MS="${PI_WEB_IDLE_TIMEOUT_MS:-0}"
MAX_IDLE_SESSIONS="${PI_WEB_MAX_IDLE_SESSIONS:-8}"
NODE_BIN_OVERRIDE="${PI_WEB_NODE_BIN:-}"
NODE_VERSION="${PI_WEB_NODE_VERSION:-24}"
NVM_VERSION="${PI_WEB_NVM_VERSION:-v0.40.3}"

CONFIG_FROM=""
CONFIG_FORCE=0
SKIP_SMOKE=0
NO_START=0
ALLOW_FROM_SERVICE=0
UNINSTALL=0
PURGE_CONFIG=0
ASSUME_YES=0

CONFIG_FILES=(settings.json models.json models-store.json ui-locale)
LINGER_SEEN=0
STAGE_DIR=""

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------
log() { printf 'install-debian: %s\n' "$*"; }
warn() { printf 'install-debian: warning: %s\n' "$*" >&2; }
fail() { printf 'install-debian: error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: scripts/install-debian.sh [options]

  --repo DIR             Build from DIR (default: the checkout containing this script)
  --deploy-dir DIR       Install output to DIR (default: ~/.local/share/pi-web)
  --port N               Listen port (default: 30141)
  --host ADDR            Bind address (default: 127.0.0.1)
  --idle-timeout MS      Idle session shutdown, 0 disables (default: 0)
  --max-idle-sessions N  Warm sessions kept at most, 0 disables (default: 8)
  --node-bin PATH        Node executable for the service (default: auto-detect)
  --node-version N       Node major version to install when missing (default: 24)
  --config-from SRC      Seed the four pi config files from a local dir or
                         user@host:path (default: skip)
  --force-config         Overwrite existing config files in ~/.pi/agent
  --skip-smoke           Skip the post-build route smoke test
  --no-start             Install and enable the unit, but do not start it
  --allow-from-service   Permit running inside pi-web.service (the service will
                         restart mid-install, killing the calling session)
  --yes                  Assume yes for the apt prompt
  --uninstall            Stop and remove the unit, launcher, and deploy dir
  --purge-config         With --uninstall, also delete ~/.pi/agent
  -h, --help             Show this help

Config files seeded by --config-from: settings.json models.json
models-store.json ui-locale
EOF
}

# ---------------------------------------------------------------------------
# Arguments
# ---------------------------------------------------------------------------
while (( $# > 0 )); do
  case "$1" in
    --repo) REPO_DIR="${2:?--repo needs a path}"; shift 2 ;;
    --deploy-dir) DEPLOY_DIR="${2:?--deploy-dir needs a path}"; shift 2 ;;
    --port) PORT="${2:?--port needs a number}"; shift 2 ;;
    --host) HOST="${2:?--host needs an address}"; shift 2 ;;
    --idle-timeout) IDLE_TIMEOUT_MS="${2:?--idle-timeout needs milliseconds}"; shift 2 ;;
    --max-idle-sessions) MAX_IDLE_SESSIONS="${2:?--max-idle-sessions needs a count}"; shift 2 ;;
    --node-bin) NODE_BIN_OVERRIDE="${2:?--node-bin needs a path}"; shift 2 ;;
    --node-version) NODE_VERSION="${2:?--node-version needs a major version}"; shift 2 ;;
    --config-from) CONFIG_FROM="${2:?--config-from needs a source}"; shift 2 ;;
    --force-config) CONFIG_FORCE=1; shift ;;
    --skip-smoke) SKIP_SMOKE=1; shift ;;
    --no-start) NO_START=1; shift ;;
    --allow-from-service) ALLOW_FROM_SERVICE=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --purge-config) PURGE_CONFIG=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; fail "unknown argument: $1" ;;
  esac
done

[[ "$PORT" =~ ^[0-9]+$ ]] || fail "--port must be numeric: $PORT"
[[ "$IDLE_TIMEOUT_MS" =~ ^[0-9]+$ ]] || fail "--idle-timeout must be numeric: $IDLE_TIMEOUT_MS"
[[ "$MAX_IDLE_SESSIONS" =~ ^[0-9]+$ ]] || fail "--max-idle-sessions must be numeric: $MAX_IDLE_SESSIONS"

if [[ "$HOST" != "127.0.0.1" && "$HOST" != "localhost" && "$HOST" != "::1" ]]; then
  [[ -n "${PI_WEB_PASSWORD:-}" ]] \
    || fail "binding $HOST needs PI_WEB_PASSWORD set; keep 127.0.0.1 or terminate TLS on a reverse proxy"
fi

if [[ -z "$REPO_DIR" ]]; then
  REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
fi
REPO_ARG="$REPO_DIR"
REPO_DIR="$(cd -- "$REPO_DIR" 2>/dev/null && pwd || true)"
[[ -n "$REPO_DIR" ]] || fail "repository not found: $REPO_ARG"
DEPLOY_DIR="${DEPLOY_DIR/#\~/$HOME}"

# ---------------------------------------------------------------------------
# Environment checks
# ---------------------------------------------------------------------------
check_debian_family() {
  [[ -r /etc/os-release ]] || fail "/etc/os-release missing; this installer targets Debian-family Linux"
  # shellcheck disable=SC1091
  . /etc/os-release
  case "${ID:-}:${ID_LIKE:-}" in
    debian*|ubuntu*|linuxmint*|pop*|kali*|raspbian*|*debian*|*ubuntu*) ;;
    *) fail "${PRETTY_NAME:-unknown distro} is not Debian-family; this installer expects apt-based Linux" ;;
  esac
  log "detected ${PRETTY_NAME:-$ID}"
}

ensure_base_tools() {
  local missing=()
  command -v curl >/dev/null || missing+=(curl)
  command -v git  >/dev/null || missing+=(git)
  command -v tar  >/dev/null || missing+=(tar)
  if (( ${#missing[@]} > 0 )); then
    local pkgs=(ca-certificates)
    (( ${#missing[@]} )) && pkgs+=("${missing[@]}")
    if (( ASSUME_YES )); then
      command -v sudo >/dev/null || fail "missing ${missing[*]} and sudo is unavailable; install them first"
      log "installing base packages: ${pkgs[*]}"
      sudo -n apt-get update && sudo -n apt-get install -y "${pkgs[@]}" \
        || fail "apt install failed; run: sudo apt-get install -y ${pkgs[*]}"
    else
      fail "missing: ${missing[*]}. Run: sudo apt-get install -y ${pkgs[*]} (or re-run with --yes)"
    fi
  fi
}

version_ok() {
  local node="$1" major minor
  major="$("$node" -p 'process.versions.node.split(".")[0]' 2>/dev/null)" || return 1
  minor="$("$node" -p 'process.versions.node.split(".")[1]' 2>/dev/null)" || return 1
  [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || return 1
  (( major > 22 )) && return 0
  (( major == 22 && minor >= 19 )) && return 0
  return 1
}

nvm_node_candidates() {
  local candidate
  shopt -s nullglob
  # Highest installed nvm version first.
  for candidate in $(printf '%s\n' "$HOME"/.nvm/versions/node/*/bin/node | sort -V -r); do
    [[ -x "$candidate" ]] && printf '%s\n' "$candidate"
  done
  shopt -u nullglob
}

resolve_node() {
  local candidate
  if [[ -n "$NODE_BIN_OVERRIDE" ]]; then
    [[ -x "$NODE_BIN_OVERRIDE" ]] || fail "--node-bin is not executable: $NODE_BIN_OVERRIDE"
    version_ok "$NODE_BIN_OVERRIDE" || fail "$NODE_BIN_OVERRIDE is older than 22.19.0"
    NODE_BIN="$NODE_BIN_OVERRIDE"
    return
  fi
  if candidate="$(command -v node 2>/dev/null)" && version_ok "$candidate"; then
    NODE_BIN="$candidate"
    return
  fi
  while IFS= read -r candidate; do
    if version_ok "$candidate"; then
      NODE_BIN="$candidate"
      return
    fi
  done < <(nvm_node_candidates)
  NODE_BIN=""
}

install_node_via_nvm() {
  log "no Node >= 22.19.0 found; installing Node $NODE_VERSION rootless through nvm"
  export NVM_DIR="$HOME/.nvm"
  if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
    curl -fsSL "https://raw.githubusercontent.com/nvm-sh/nvm/$NVM_VERSION/install.sh" | bash \
      || fail "nvm install failed; install Node 22.19+ manually and re-run with --node-bin"
  fi
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh"
  nvm install "$NODE_VERSION" >/dev/null || fail "nvm install $NODE_VERSION failed"
  local resolved
  resolved="$(nvm which "$NODE_VERSION" 2>/dev/null || true)"
  [[ -x "$resolved" ]] || use_nvm_version_dir "$NODE_VERSION"
  if [[ -x "${resolved:-}" ]]; then
    NODE_BIN="$resolved"
  fi
  resolve_node
  [[ -n "$NODE_BIN" ]] || fail "Node installation completed but no usable binary was found"
}

use_nvm_version_dir() {
  local wanted="$1" candidate
  while IFS= read -r candidate; do
    if [[ "$candidate" == *"/versions/node/v$wanted."* ]] && version_ok "$candidate"; then
      NODE_BIN="$candidate"
      return 0
    fi
  done < <(nvm_node_candidates)
  return 1
}

require_node() {
  resolve_node
  if [[ -z "$NODE_BIN" ]]; then
    install_node_via_nvm
  fi
  log "using node $("$NODE_BIN" -v) at $NODE_BIN"
}

require_npm() {
  local npm_bin="${NODE_BIN%/node}/npm"
  [[ -x "$npm_bin" ]] || npm_bin="$(command -v npm 2>/dev/null || true)"
  [[ -n "$npm_bin" && -x "$npm_bin" ]] || fail "npm not found next to $NODE_BIN"
  NPM_BIN="$npm_bin"
}

# ---------------------------------------------------------------------------
# Uninstall
# ---------------------------------------------------------------------------
uninstall() {
  log "uninstalling $UNIT_NAME"
  if command -v systemctl >/dev/null; then
    systemctl --user disable --now "$UNIT_NAME" >/dev/null 2>&1 || true
    rm -f -- "$UNIT_PATH"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  rm -f -- "$LAUNCHER"
  if [[ -d "$DEPLOY_DIR" ]]; then
    log "removing $DEPLOY_DIR"
    rm -rf -- "$DEPLOY_DIR"
  fi
  if (( PURGE_CONFIG )); then
    if [[ "$AGENT_DIR" == "$HOME/.pi/agent" || "$AGENT_DIR" == "$HOME"/* ]]; then
      log "removing $AGENT_DIR"
      rm -rf -- "$AGENT_DIR"
    else
      warn "refusing to purge unexpected agent dir: $AGENT_DIR"
    fi
  fi
  log "done; pi-web is removed"
}

# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------
cleanup() {
  local status=$?
  if [[ -n "$STAGE_DIR" && -d "$STAGE_DIR" ]]; then
    rm -rf -- "$STAGE_DIR"
  fi
  exit "$status"
}

build_output() {
  [[ -f "$REPO_DIR/package.json" ]] || fail "no package.json in $REPO_DIR"
  cd -- "$REPO_DIR"

  if [[ -n "$(git status --porcelain 2>/dev/null)" ]]; then
    log "working tree has uncommitted changes; the build will include them"
  fi

  if [[ -f package-lock.json ]]; then
    log "installing dependencies with npm ci"
    "$NPM_BIN" ci --no-audit --no-fund
  else
    log "installing dependencies with npm install"
    "$NPM_BIN" install --no-audit --no-fund
  fi

  mkdir -p -- "$(dirname -- "$DEPLOY_DIR")"
  STAGE_DIR="$(mktemp -d "$DEPLOY_DIR.next.XXXXXXXX")"
  trap cleanup EXIT
  log "building standalone output into $STAGE_DIR"
  PI_WEB_TANSTACK_OUTPUT_MODE=standalone \
  PI_WEB_TANSTACK_OUTPUT_DIR="$STAGE_DIR" \
    "$NPM_BIN" run build:tanstack:standalone

  "$NODE_BIN" scripts/verify-tanstack-output.mjs --mode standalone "$STAGE_DIR" \
    || fail "output verification failed"
  log "output verified"

  if (( SKIP_SMOKE == 0 )); then
    local smoke_port
    smoke_port="$(pick_free_port 30142 30200)" || smoke_port=30142
    log "smoke testing routes on port $smoke_port"
    PI_WEB_TANSTACK_SMOKE_PORT="$smoke_port" \
      "$NODE_BIN" scripts/smoke-tanstack-output.mjs "$STAGE_DIR" \
      || fail "route smoke test failed; re-run with --skip-smoke to bypass"
  else
    log "skipping route smoke test"
  fi
}

pick_free_port() {
  local from="$1" to="$2" port
  for ((port = from; port <= to; port++)); do
    if ! (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
      printf '%s\n' "$port"
      return 0
    fi
    exec 3>&- 2>/dev/null || true
  done
  return 1
}

swap_output() {
  local backup_dir=""
  mkdir -p -- "$(dirname -- "$DEPLOY_DIR")"

  local was_running=0
  if systemctl --user is-active --quiet "$UNIT_NAME" 2>/dev/null; then
    was_running=1
  fi

  if [[ -e "$DEPLOY_DIR" ]]; then
    backup_dir="${DEPLOY_DIR}.backup.$(date +%Y%m%d-%H%M%S)-$$"
    log "replacing $DEPLOY_DIR (previous release kept at $backup_dir)"
    if (( was_running )); then
      systemctl --user stop "$UNIT_NAME" >/dev/null 2>&1 || true
    fi
    mv -- "$DEPLOY_DIR" "$backup_dir"
  fi

  mv -- "$STAGE_DIR" "$DEPLOY_DIR"
  STAGE_DIR=""
  log "installed output to $DEPLOY_DIR"
  if [[ -n "$backup_dir" ]]; then
    log "rollback: mv -- '$backup_dir' '$DEPLOY_DIR'"
  fi
}

# ---------------------------------------------------------------------------
# Service files
# ---------------------------------------------------------------------------
write_launcher() {
  mkdir -p -- "$(dirname -- "$LAUNCHER")"
  cat > "$LAUNCHER" <<'LAUNCHER_EOF'
#!/usr/bin/env bash
# Pi Web launcher for the systemd user service.
# Runs the Nitro server entry built by scripts/pack-tanstack.mjs.
# PI_WEB_TANSTACK_OUTPUT_DIR is set by ~/.config/systemd/user/pi-web.service.
set -euo pipefail

output_dir="${PI_WEB_TANSTACK_OUTPUT_DIR:?PI_WEB_TANSTACK_OUTPUT_DIR is not set}"
server_entry="$output_dir/server/index.mjs"

if [[ ! -f "$server_entry" ]]; then
  echo "pi-web server entry not found: $server_entry" >&2
  echo "Rebuild with: PI_WEB_TANSTACK_OUTPUT_DIR=$output_dir npm run build:tanstack:standalone" >&2
  exit 1
fi

# systemd user services get a minimal PATH; node may come from nvm, so resolve
# it explicitly. Override with PI_WEB_NODE_BIN (set it in pi-web.service).
node_bin="${PI_WEB_NODE_BIN:-}"
if [[ -z "$node_bin" ]]; then
  node_bin="$(command -v node 2>/dev/null || true)"
fi
if [[ -z "$node_bin" ]]; then
  for candidate in "$HOME"/.nvm/versions/node/*/bin/node; do
    [[ -x "$candidate" ]] && node_bin="$candidate"
  done
fi
if [[ -z "$node_bin" || ! -x "$node_bin" ]]; then
  echo "node not found; set PI_WEB_NODE_BIN in ~/.config/systemd/user/pi-web.service" >&2
  exit 1
fi

exec "$node_bin" "$server_entry"
LAUNCHER_EOF
  chmod 755 "$LAUNCHER"
  log "wrote launcher $LAUNCHER"
}

write_unit() {
  mkdir -p -- "$UNIT_DIR"
  local service_path="${NODE_BIN%/node}:/usr/local/bin:/usr/bin:/bin"
  local tmp="${UNIT_PATH}.tmp.$$"
  {
    printf '# Managed by scripts/install-debian.sh\n'
    printf '[Unit]\n'
    printf 'Description=Pi Web\n'
    printf 'After=network.target\n\n'
    printf '[Service]\n'
    printf 'Type=simple\n'
    printf 'WorkingDirectory=%s\n' "$REPO_DIR"
    printf 'ExecStart=%s\n' "$LAUNCHER"
    printf 'Environment=PI_WEB_NODE_BIN=%s\n' "$NODE_BIN"
    printf 'Environment=PI_WEB_TANSTACK_OUTPUT_DIR=%s\n' "$DEPLOY_DIR"
    printf 'Environment=PI_WEB_NO_OPEN=1\n'
    printf 'Environment=PI_WEB_IDLE_TIMEOUT_MS=%s\n' "$IDLE_TIMEOUT_MS"
    printf 'Environment=PI_WEB_MAX_IDLE_SESSIONS=%s\n' "$MAX_IDLE_SESSIONS"
    printf 'Environment=NITRO_HOST=%s\n' "$HOST"
    printf 'Environment=NITRO_PORT=%s\n' "$PORT"
    printf 'Environment=PATH=%s\n' "$service_path"
    # srvx (the Nitro node server) drains for 5s by default. Open SSE responses
    # are closed on SIGTERM, so a short drain is enough and keeps restarts snappy.
    printf 'Environment=SERVER_SHUTDOWN_TIMEOUT=2\n'
    [[ -n "${PI_WEB_PASSWORD:-}" ]] && printf 'Environment=PI_WEB_PASSWORD=%s\n' "$PI_WEB_PASSWORD"
    printf 'Restart=on-failure\n'
    printf 'RestartSec=3\n'
    # Default is 90s: a stuck child (MCP server, in-flight provider socket) used
    # to make every restart feel broken before systemd gave up and SIGKILLed.
    printf 'TimeoutStopSec=15\n\n'
    printf '[Install]\n'
    printf 'WantedBy=default.target\n'
  } > "$tmp"
  if [[ -f "$UNIT_PATH" ]] && cmp -s "$tmp" "$UNIT_PATH"; then
    rm -f -- "$tmp"
    log "$UNIT_NAME unchanged"
    return
  fi
  mv -- "$tmp" "$UNIT_PATH"
  log "wrote $UNIT_PATH"
}

enable_linger() {
  command -v loginctl >/dev/null || { warn "loginctl missing; the service will stop at logout"; return; }
  local user
  user="$(id -un)"
  if [[ -e "/var/lib/systemd/linger/$user" ]]; then
    LINGER_SEEN=1
    return
  fi
  if loginctl enable-linger "$user" >/dev/null 2>&1; then
    LINGER_SEEN=1
    log "enabled lingering for $user (service survives logout)"
    return
  fi
  warn "could not enable lingering; run: sudo loginctl enable-linger $user"
}

health_status() {
  curl --silent --max-time 2 --output /dev/null --write-out '%{http_code}' \
    "http://$HOST:$PORT/api/sessions" 2>/dev/null || true
}

wait_for_health() {
  local expected="$1" status
  for ((attempt = 1; attempt <= 40; attempt++)); do
    if systemctl --user is-active --quiet "$UNIT_NAME"; then
      status="$(health_status)"
      [[ "$status" == "$expected" ]] && return 0
    fi
    sleep 1
  done
  return 1
}

start_service() {
  command -v systemctl >/dev/null || fail "systemctl not found; start the launcher manually"
  [[ "$LINGER_SEEN" == 1 ]] || enable_linger
  systemctl --user daemon-reload
  systemctl --user enable "$UNIT_NAME" >/dev/null 2>&1 || warn "could not enable $UNIT_NAME"

  local expected=200
  [[ -n "${PI_WEB_PASSWORD:-}" ]] && expected=401

  if (( NO_START )); then
    log "unit enabled but not started (--no-start)"
    return
  fi

  log "starting $UNIT_NAME"
  systemctl --user restart "$UNIT_NAME" || fail "systemctl --user start failed"
  if wait_for_health "$expected"; then
    log "healthy: http://$HOST:$PORT/"
  else
    warn "service started but did not answer HTTP $expected within 40s"
    warn "inspect: systemctl --user status $UNIT_NAME; journalctl --user -u $UNIT_NAME -n 50"
  fi
}

# ---------------------------------------------------------------------------
# Config seeding
# ---------------------------------------------------------------------------
seed_config() {
  [[ -n "$CONFIG_FROM" ]] || {
    log "no --config-from given; ~/.pi/agent keeps its current state"
    return
  }
  mkdir -p -- "$AGENT_DIR"
  local file src
  for file in "${CONFIG_FILES[@]}"; do
    if [[ -e "$AGENT_DIR/$file" && "$CONFIG_FORCE" == 0 ]]; then
      log "keeping existing $AGENT_DIR/$file"
      continue
    fi
    if [[ "$CONFIG_FROM" == *:* ]]; then
      src="$CONFIG_FROM/$file"
      if scp -q -p "$src" "$AGENT_DIR/$file" 2>/dev/null; then
        log "copied $src"
      else
        warn "missing or unreachable: $src"
      fi
    else
      src="${CONFIG_FROM%/}/$file"
      if [[ -f "$src" ]]; then
        cp -p -- "$src" "$AGENT_DIR/$file"
        log "copied $src"
      else
        warn "missing: $src"
      fi
    fi
  done
  # API keys live in models.json.
  if [[ -f "$AGENT_DIR/models.json" ]]; then
    chmod 600 "$AGENT_DIR/models.json"
  fi
  log "config seeded into $AGENT_DIR"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
main() {
  check_debian_family

  if (( UNINSTALL )); then
    uninstall
    return
  fi

  # Restarting the service from inside its own session kills this script.
  if (( ALLOW_FROM_SERVICE == 0 )) \
    && [[ -r /proc/self/cgroup ]] \
    && grep -qE '(^|/)pi-web\.service([/[:space:]]|$)' /proc/self/cgroup; then
    fail "run this installer from a separate terminal, not from Pi Web (a restart would terminate this session); override with --allow-from-service"
  fi

  ensure_base_tools
  require_node
  require_npm
  seed_config
  build_output
  swap_output
  write_launcher
  write_unit
  start_service

  cat <<EOF

Pi Web installed.

  URL            http://$HOST:$PORT/
  output         $DEPLOY_DIR
  launcher       $LAUNCHER
  unit           $UNIT_PATH
  logs           journalctl --user -u $UNIT_NAME -f

  restart        systemctl --user restart $UNIT_NAME
  stop           systemctl --user stop $UNIT_NAME
  status         systemctl --user status $UNIT_NAME
  uninstall      $REPO_DIR/scripts/install-debian.sh --uninstall

  redeploy       $REPO_DIR/scripts/install-debian.sh
                 (or scripts/deploy-local.sh for a build-only swap)
EOF
}

main "$@"
