#!/usr/bin/env bash
# `npm run server-night`: like `npm run night`, but on a public server. The demo shop (the
# QuillPrint test copy, in public mode), the trap, Caddy (HTTPS on ports 80 and 443) and the decoy
# SSH server (port 22) run in Docker; the agents run on this machine with the Fixer on. Move the
# real sshd to Tailscale first. Stop the agents with Ctrl-C, then stop everything with:
#   docker compose -f docker-compose.yml -f docker-compose.server.yml -f docker-compose.night.yml down
set -euo pipefail
cd "$(dirname "$0")/.."

# Settings come only from NW_ENV_FILE, a file outside the repository: the server's secrets must not
# sit where Tirion's fixes and the shop's code live.
if [ -z "${NW_ENV_FILE:-}" ]; then
  echo "server-night: set NW_ENV_FILE to a settings file outside the repository" >&2
  exit 1
fi
ENV_FILE="$NW_ENV_FILE"
if [ ! -f "$ENV_FILE" ]; then
  echo "server-night: $ENV_FILE does not exist" >&2
  exit 1
fi
case "$(cd "$(dirname "$ENV_FILE")" && pwd)" in
  "$PWD" | "$PWD"/*)
    echo "server-night: $ENV_FILE is inside the repository; move it outside" >&2
    exit 1
    ;;
esac
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

export NW_PUBLIC_MODE=true
if [ -z "${NW_PUBLIC_HOST:-}" ]; then
  echo "server-night: NW_PUBLIC_HOST is not set; Caddy uses shop.gowshik.in" >&2
fi
if [ -z "${NW_PUBLIC_ID_SALT:-}" ]; then
  echo "server-night: NW_PUBLIC_ID_SALT is not set; visitor IDs change on every shop restart" >&2
fi

# The night file goes last: it adds the ssh-trap's loopback control port after the server file
# replaced the ssh-trap's port list with port 22.
COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.server.yml -f docker-compose.night.yml)
mkdir -p runs/night/logs runs/night/trap-logs runs/night/ssh-trap-logs
"${COMPOSE[@]}" up -d --build --wait demo-shop trap caddy ssh-trap

# The same host agents as `npm run night`: the Fixer is on unless NW_FIXER_ENABLED_NIGHT=false.
export NW_FIXER_ENABLED="${NW_FIXER_ENABLED_NIGHT:-true}"
export NW_LOG_DIR="${PWD}/runs/night/logs"
export NW_TRAP_LOG_DIR="${PWD}/runs/night/trap-logs"
# The SSH watch: the decoy's log, its control API (loopback only) and, unless the env file sets
# one, the full default allowlist (Tailscale, loopback and the private ranges).
export NW_SSH_TRAP_LOG_DIR="${PWD}/runs/night/ssh-trap-logs"
export NW_SSH_TRAP_INTERNAL_URL="http://127.0.0.1:${NW_SSH_TRAP_CONTROL_HOST_PORT:-3200}"
export NW_DB_PATH="${PWD}/runs/night/night-watch.db"
export DEMO_SHOP_INTERNAL_URL="http://127.0.0.1:${NW_INTERNAL_HOST_PORT:-3100}"
export NW_REPO_DIR="${NW_REPO_DIR:-$PWD}"

if ! command -v tirion > /dev/null; then
  echo "server-night: tirion is not on PATH: fix attempts will fail and be recorded for the morning report" >&2
fi

echo "server-night: the QuillPrint test copy is live at https://${NW_PUBLIC_HOST:-shop.gowshik.in}" >&2
echo "server-night: the decoy SSH server is on ${NW_SSH_PUBLIC_BIND:-0.0.0.0}:22 (NW_SSH_PUBLIC_BIND); check its first lines for real client addresses:" >&2
echo "  ${COMPOSE[*]} logs ssh-trap; tail runs/night/ssh-trap-logs/*.jsonl" >&2
echo "server-night: stop everything with: ${COMPOSE[*]} down" >&2
npm run build --workspace @night-watch/shared --workspace @night-watch/demo-shop --workspace @night-watch/agents
exec node agents/dist/main.js
