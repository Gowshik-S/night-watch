#!/usr/bin/env bash
# `npm run night`: the demo shop and the trap in Docker, the agents on this machine with the Fixer on
# (it runs the `tirion` CLI, which is signed in here). Stop with Ctrl-C; Docker services keep
# running until `docker compose down`.
set -euo pipefail
cd "$(dirname "$0")/.."

# Settings come from NW_ENV_FILE (recommended: a file outside the repository) or ./.env. Tirion runs
# with your user's file access, so a .env inside the repository is readable by the code it writes;
# the Fixer passes git, gh, Tirion and the Judge's checks only the variables each needs.
ENV_FILE="${NW_ENV_FILE:-.env}"
case "$ENV_FILE" in
  /*) ;;
  *) ENV_FILE="./$ENV_FILE" ;;
esac
if [ -f "$ENV_FILE" ]; then
  case "$(cd "$(dirname "$ENV_FILE")" && pwd)" in
    "$PWD" | "$PWD"/*)
      echo "night: $ENV_FILE is inside the repository Tirion works on; consider NW_ENV_FILE=<path outside it>" >&2
      ;;
  esac
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

mkdir -p runs/night/logs runs/night/trap-logs
docker compose -f docker-compose.yml -f docker-compose.night.yml up -d --build --wait demo-shop trap

# The Fixer is on for night runs whatever .env says; NW_FIXER_ENABLED_NIGHT=false turns it off.
export NW_FIXER_ENABLED="${NW_FIXER_ENABLED_NIGHT:-true}"
export NW_LOG_DIR="${PWD}/runs/night/logs"
export NW_TRAP_LOG_DIR="${PWD}/runs/night/trap-logs"
export NW_DB_PATH="${PWD}/runs/night/night-watch.db"
export DEMO_SHOP_INTERNAL_URL="http://127.0.0.1:${NW_INTERNAL_HOST_PORT:-3100}"
export NW_REPO_DIR="${NW_REPO_DIR:-$PWD}"

if ! command -v tirion > /dev/null; then
  echo "night: tirion is not on PATH: fix attempts will fail and be recorded for the morning report" >&2
fi

npm run build --workspace @night-watch/shared --workspace @night-watch/demo-shop --workspace @night-watch/agents
exec node agents/dist/main.js
