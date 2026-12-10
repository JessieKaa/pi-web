#!/usr/bin/env bash
# One-shot installer for Pi Web on macOS.
#
# Builds the standalone TanStack/Nitro output, installs it into
# ~/.local/share/pi-web, and registers a user LaunchAgent (no sudo) managed by
# launchctl. Node comes from Homebrew (node@22) when it is not already present.
#
#   ./scripts/install-macos.sh
#   ./scripts/install-macos.sh --config-from user@host:.pi/agent
#   ./scripts/install-macos.sh --port 8080 --host 127.0.0.1
#   ./scripts/install-macos.sh --skip-build          # service files only
#   ./scripts/install-macos.sh --uninstall
set -euo pipefail

REPO_DIR=""
DEPLOY_DIR="${PI_WEB_DEPLOY_DIR:-$HOME/.local/share/pi-web}"
LAUNCHER="${PI_WEB_LAUNCHER:-$HOME/.local/bin/pi-web-launcher.sh}"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
PLIST_DIR="$HOME/Library/LaunchAgents"
LABEL="${PI_WEB_LAUNCHD_LABEL:-com.jessiek.pi-web}"
PLIST="$PLIST_DIR/$LABEL.plist"
LOG_DIR="${PI_WEB_LOG_DIR:-$HOME/Library/Logs/pi-web}"

PORT="${PI_WEB_PORT:-30141}"
HOST="${PI_WEB_HOST:-127.0.0.1}"
IDLE_TIMEOUT_MS="${PI_WEB_IDLE_TIMEOUT_MS:-0}"
MAX_IDLE_SESSIONS="${PI_WEB_MAX_IDLE_SESSIONS:-8}"
NODE_BIN_OVERRIDE="${PI_WEB_NODE_BIN:-}"

CONFIG_FROM=""
CONFIG_FORCE=0
SKIP_BUILD=0
SKIP_INSTALL=0
NO_START=0
UNINSTALL=0

CONFIG_FILES=(
  settings.json
  models.json
  models-store.json
  ui-locale
  adaptive-compaction.json
  codebuddy-sdk.json
  mcp.json
  imagegen.env
)
CONFIG_DIRS=(agents skills extensions)

log() { printf 'install-macos: %s\n' "$*"; }
warn() { printf 'install-macos: warning: %s\n' "$*" >&2; }
fail() { printf 'install-macos: error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: scripts/install-macos.sh [options]

  --repo DIR             Build from DIR (default: the checkout containing this script)
  --deploy-dir DIR       Install output to DIR (default: ~/.local/share/pi-web)
  --port N               Listen port (default: 30141)
  --host ADDR            Bind address (default: 127.0.0.1)
  --idle-timeout MS      Idle session shutdown, 0 disables (default: 0)
  --max-idle-sessions N  Warm sessions kept at most, 0 disables (default: 8)
  --node-bin PATH        Node executable for the service (default: auto-detect)
  --config-from SRC      Seed pi config from a local dir or user@host:path
  --force-config         Overwrite existing pi config files
  --skip-build           Do not rebuild; reuse the current deploy dir
  --skip-install         Do not run npm ci for missing dependencies
  --no-start             Install the LaunchAgent but do not start it
  --uninstall            Stop the agent and remove the plist, launcher, and deploy dir
  -h, --help             Show this help
EOF
}

while (( $# > 0 )); do
  case "$1" in
    --repo) REPO_DIR="${2:?--repo needs a path}"; shift 2 ;;
    --deploy-dir) DEPLOY_DIR="${2:?--deploy-dir needs a path}"; shift 2 ;;
    --port) PORT="${2:?--port needs a number}"; shift 2 ;;
    --host) HOST="${2:?--host needs an address}"; shift 2 ;;
    --idle-timeout) IDLE_TIMEOUT_MS="${2:?--idle-timeout needs milliseconds}"; shift 2 ;;
    --max-idle-sessions) MAX_IDLE_SESSIONS="${2:?--max-idle-sessions needs a count}"; shift 2 ;;
    --node-bin) NODE_BIN_OVERRIDE="${2:?--node-bin needs a path}"; shift 2 ;;
    --config-from) CONFIG_FROM="${2:?--config-from needs a source}"; shift 2 ;;
    --force-config) CONFIG_FORCE=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    --no-start) NO_START=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; fail "unknown argument: $1" ;;
  esac
done

[[ "$(uname -s)" == "Darwin" ]] || fail "this installer targets macOS"
[[ "$PORT" =~ ^[0-9]+$ ]] || fail "--port must be numeric: $PORT"
[[ "$IDLE_TIMEOUT_MS" =~ ^[0-9]+$ ]] || fail "--idle-timeout must be numeric: $IDLE_TIMEOUT_MS"
[[ "$MAX_IDLE_SESSIONS" =~ ^[0-9]+$ ]] || fail "--max-idle-sessions must be numeric: $MAX_IDLE_SESSIONS"
[[ -n "$REPO_DIR" ]] || REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_DIR="$(cd -- "$REPO_DIR" && pwd)"
[[ -f "$REPO_DIR/package.json" ]] || fail "no package.json in $REPO_DIR"

DOMAIN="gui/$(id -u)"

# ---------------------------------------------------------------------------
# Uninstall
# ---------------------------------------------------------------------------
uninstall() {
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f -- "$PLIST" "$LAUNCHER"
  if [[ -e "$DEPLOY_DIR" ]]; then
    rm -rf -- "$DEPLOY_DIR"
    log "removed $DEPLOY_DIR"
  fi
  log "uninstalled $LABEL; pi config in $AGENT_DIR was left untouched"
}

# ---------------------------------------------------------------------------
# Node
# ---------------------------------------------------------------------------
find_node() {
  local candidate
  if [[ -n "$NODE_BIN_OVERRIDE" ]]; then
    [[ -x "$NODE_BIN_OVERRIDE" ]] || fail "--node-bin is not executable: $NODE_BIN_OVERRIDE"
    printf '%s\n' "$NODE_BIN_OVERRIDE"
    return
  fi
  candidate="$(command -v node 2>/dev/null || true)"
  if [[ -n "$candidate" ]]; then printf '%s\n' "$candidate"; return; fi
  for candidate in \
    /opt/homebrew/opt/node@22/bin/node \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "$HOME"/.nvm/versions/node/*/bin/node; do
    [[ -x "$candidate" ]] && { printf '%s\n' "$candidate"; return; }
  done
  return 1
}

resolve_node() {
  local node
  if node="$(find_node)"; then printf '%s\n' "$node"; return; fi
  local brew=""
  for candidate in /opt/homebrew/bin/brew /usr/local/bin/brew; do
    [[ -x "$candidate" ]] && { brew="$candidate"; break; }
  done
  [[ -n "$brew" ]] || fail "node not found and Homebrew is missing; install Node.js 22+ first"
  log "node not found; installing node@22 with Homebrew (this can take a few minutes)"
  HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 "$brew" install node@22
  node="$(find_node)" || fail "node@22 installed but still not found"
  printf '%s\n' "$node"
}

# ---------------------------------------------------------------------------
# Config seeding
# ---------------------------------------------------------------------------
seed_config() {
  [[ -n "$CONFIG_FROM" ]] || return 0
  mkdir -p -- "$AGENT_DIR"
  local file src dir
  for file in "${CONFIG_FILES[@]}"; do
    if [[ -e "$AGENT_DIR/$file" && "$CONFIG_FORCE" == 0 ]]; then
      log "keeping existing $AGENT_DIR/$file"
      continue
    fi
    if [[ "$CONFIG_FROM" == *:* ]]; then
      scp -q -p "$CONFIG_FROM/$file" "$AGENT_DIR/$file" 2>/dev/null || warn "missing: $CONFIG_FROM/$file"
    else
      src="${CONFIG_FROM%/}/$file"
      if [[ -f "$src" ]]; then
        cp -p -- "$src" "$AGENT_DIR/$file"
      else
        warn "missing: $src"
      fi
    fi
  done
  for dir in "${CONFIG_DIRS[@]}"; do
    [[ -d "$AGENT_DIR/$dir" ]] && continue
    if [[ "$CONFIG_FROM" == *:* ]]; then
      scp -q -rp "$CONFIG_FROM/$dir" "$AGENT_DIR/" 2>/dev/null || true
    else
      src="${CONFIG_FROM%/}/$dir"
      [[ -d "$src" ]] && cp -Rp -- "$src" "$AGENT_DIR/$dir"
    fi
  done
  chmod 700 "$AGENT_DIR"
  for file in models.json models-store.json imagegen.env codebuddy-sdk.json mcp.json; do
    if [[ -f "$AGENT_DIR/$file" ]]; then
      chmod 600 "$AGENT_DIR/$file"
    fi
  done
  log "config seeded into $AGENT_DIR"
}

# ---------------------------------------------------------------------------
# Build and swap
# ---------------------------------------------------------------------------
install_deps() {
  local node="$1"
  [[ "$SKIP_INSTALL" == 1 ]] && return 0
  if [[ -d "$REPO_DIR/node_modules" ]]; then return 0; fi
  log "installing npm dependencies (npm ci)"
  ( cd "$REPO_DIR" && PATH="$(dirname "$node"):$PATH" npm ci )
}

build_output() {
  local node="$1"
  local stage="$DEPLOY_DIR.stage.$$"
  rm -rf -- "$stage"
  mkdir -p -- "$(dirname -- "$DEPLOY_DIR")"
  log "building standalone output into $stage"
  ( cd "$REPO_DIR" && \
    PATH="$(dirname "$node"):$PATH" \
    PI_WEB_TANSTACK_OUTPUT_DIR="$stage" \
    PI_WEB_TANSTACK_OUTPUT_MODE=standalone \
    npm run build:tanstack )
  [[ -f "$stage/server/index.mjs" ]] || fail "build did not produce $stage/server/index.mjs"

  local backup=""
  if [[ -e "$DEPLOY_DIR" ]]; then
    backup="$DEPLOY_DIR.backup.$(date +%Y%m%d-%H%M%S)-$$"
    log "keeping previous release at $backup"
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    mv -- "$DEPLOY_DIR" "$backup"
  fi
  mv -- "$stage" "$DEPLOY_DIR"
  log "installed output to $DEPLOY_DIR"
  if [[ -n "$backup" ]]; then
    log "rollback: launchctl bootout $DOMAIN/$LABEL; mv '$backup' '$DEPLOY_DIR'"
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Service files
# ---------------------------------------------------------------------------
write_launcher() {
  local node="$1"
  mkdir -p -- "$(dirname -- "$LAUNCHER")"
  cat > "$LAUNCHER" <<LAUNCHER_EOF
#!/usr/bin/env bash
# Pi Web launcher for the macOS LaunchAgent.
# Generated by scripts/install-macos.sh.
set -euo pipefail

output_dir="\${PI_WEB_TANSTACK_OUTPUT_DIR:-$DEPLOY_DIR}"
server_entry="\$output_dir/server/index.mjs"
node_bin="\${PI_WEB_NODE_BIN:-$node}"

if [[ ! -f "\$server_entry" ]]; then
  echo "pi-web server entry not found: \$server_entry" >&2
  echo "Rebuild with: $REPO_DIR/scripts/install-macos.sh" >&2
  exit 1
fi
if [[ ! -x "\$node_bin" ]]; then
  echo "node not found: \$node_bin; rerun scripts/install-macos.sh" >&2
  exit 1
fi

# Secrets such as OPENAI_API_KEY for the imagegen extension stay out of the plist.
if [[ -f "$AGENT_DIR/imagegen.env" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$AGENT_DIR/imagegen.env"
  set +a
fi

exec "\$node_bin" "\$server_entry"
LAUNCHER_EOF
  chmod 755 "$LAUNCHER"
  log "wrote launcher $LAUNCHER"
}

xml_escape() {
  local value="$1"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  value="${value//\"/&quot;}"
  printf '%s' "$value"
}

write_plist() {
  local node="$1"
  local service_path
  service_path="$(dirname "$node"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
  mkdir -p -- "$PLIST_DIR" "$LOG_DIR"

  local tmp="$PLIST.tmp.$$"
  cat > "$tmp" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$LAUNCHER")</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$REPO_DIR")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PI_WEB_NODE_BIN</key>
    <string>$(xml_escape "$node")</string>
    <key>PI_WEB_TANSTACK_OUTPUT_DIR</key>
    <string>$(xml_escape "$DEPLOY_DIR")</string>
    <key>PI_WEB_NO_OPEN</key>
    <string>1</string>
    <key>PI_WEB_IDLE_TIMEOUT_MS</key>
    <string>$IDLE_TIMEOUT_MS</string>
    <key>PI_WEB_MAX_IDLE_SESSIONS</key>
    <string>$MAX_IDLE_SESSIONS</string>
    <key>NITRO_HOST</key>
    <string>$(xml_escape "$HOST")</string>
    <key>NITRO_PORT</key>
    <string>$PORT</string>
    <key>SERVER_SHUTDOWN_TIMEOUT</key>
    <string>2</string>
    <key>PATH</key>
    <string>$(xml_escape "$service_path")</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$LOG_DIR/pi-web.out.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$LOG_DIR/pi-web.err.log")</string>
</dict>
</plist>
PLIST_EOF

  plutil -lint "$tmp" >/dev/null || { rm -f -- "$tmp"; fail "generated plist is invalid"; }
  if [[ -f "$PLIST" ]] && cmp -s "$tmp" "$PLIST"; then
    rm -f -- "$tmp"
    log "$LABEL plist unchanged"
  else
    mv -- "$tmp" "$PLIST"
    log "wrote $PLIST"
  fi
}

health_status() {
  curl --silent --max-time 2 --output /dev/null --write-out '%{http_code}' \
    "http://$HOST:$PORT/api/sessions" 2>/dev/null || true
}

start_agent() {
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  launchctl bootstrap "$DOMAIN" "$PLIST" || fail "launchctl bootstrap failed"
  launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
  launchctl kickstart -k "$DOMAIN/$LABEL" || fail "launchctl kickstart failed"

  local attempt status
  for ((attempt = 1; attempt <= 40; attempt++)); do
    status="$(health_status)"
    if [[ "$status" == "200" ]]; then
      log "healthy: http://$HOST:$PORT/"
      return 0
    fi
    sleep 1
  done
  warn "agent started but /api/sessions did not answer 200 within 40s"
  warn "inspect: launchctl print $DOMAIN/$LABEL; tail -50 $LOG_DIR/pi-web.err.log"
  return 1
}

main() {
  if (( UNINSTALL )); then uninstall; return; fi

  local node
  node="$(resolve_node)"
  log "using node $("$node" --version) at $node"

  seed_config
  install_deps "$node"
  if (( SKIP_BUILD == 0 )); then
    build_output "$node"
  elif [[ ! -f "$DEPLOY_DIR/server/index.mjs" ]]; then
    fail "--skip-build given but $DEPLOY_DIR/server/index.mjs is missing"
  fi

  write_launcher "$node"
  write_plist "$node"

  if (( NO_START )); then
    log "LaunchAgent written but not started (--no-start)"
  else
    start_agent
  fi

  cat <<EOF

Pi Web installed with launchctl.

  URL            http://$HOST:$PORT/
  output         $DEPLOY_DIR
  launcher       $LAUNCHER
  agent          $PLIST
  logs           $LOG_DIR/pi-web.out.log, $LOG_DIR/pi-web.err.log

  restart        launchctl kickstart -k $DOMAIN/$LABEL
  stop           launchctl bootout $DOMAIN/$LABEL
  start          launchctl bootstrap $DOMAIN $PLIST
  status         launchctl print $DOMAIN/$LABEL
  uninstall      $REPO_DIR/scripts/install-macos.sh --uninstall

  redeploy       $REPO_DIR/scripts/install-macos.sh
EOF
}

main "$@"
