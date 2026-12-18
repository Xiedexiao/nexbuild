#!/usr/bin/env bash
# NexBuild one-command local development.
#
#   scripts/dev-platform.sh             start infra + api + worker + web (Ctrl-C stops the three processes)
#   scripts/dev-platform.sh --down      additionally stop the postgres/redis containers on exit
#   scripts/dev-platform.sh --deployer  also run platform-deployer on the host (Docker Engine API
#                                       through /var/run/docker.sock; needs the fixed networks, which
#                                       this script creates idempotently)
#
# What it does:
#   1. docker compose (deploy/docker-compose.yml) up postgres + redis, wait for healthy
#   1b. ensure the fixed platform networks exist (nexbuild_internal 172.31.240.0/24 internal,
#       nexbuild_runtime 172.31.241.0/24) so docker-mode publishing works in dev too
#      - postgres on 127.0.0.1:5433, redis on 127.0.0.1:6380 (loopback only)
#   2. build @nexbuild/platform-shared (tsgo) so contract breakage surfaces early
#   3. run in parallel, with [api]/[worker]/[web] log prefixes:
#      - api:    node --import tsx packages/platform-server/src/index.ts   (PORT 8080)
#      - worker: node --import tsx packages/platform-worker/src/index.ts
#      - web:    vite dev server on http://localhost:5173 (proxies /api,/preview,/apps -> 8080)
#      - deployer (--deployer): node --import tsx packages/platform-deployer/src/index.ts
#
# Data dirs: .data/workspaces and .data/releases under the repo root (gitignored runtime data).
# Note: api/worker run the TypeScript sources directly via tsx; no dist build needed for them.
# Generation additionally needs the pi bundle (packages/coding-agent/dist/bundle/cli.js) —
# run the root `npm run build` once if it is missing (warned below, not fatal).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

DOWN_INFRA=0
RUN_DEPLOYER=0
for arg in "$@"; do
  case "$arg" in
    --down) DOWN_INFRA=1 ;;
    --deployer) RUN_DEPLOYER=1 ;;
    *) echo "[dev] unknown argument: $arg" >&2; exit 2 ;;
  esac
done
# Dev publishing: default to the v1 in-worker process runtime unless a deployer is started here or
# RUNTIME_MODE is set explicitly (compose default is docker).
export RUNTIME_MODE="${RUNTIME_MODE:-$([ "$RUN_DEPLOYER" = "1" ] && echo docker || echo process)}"

COMPOSE=(docker compose -f deploy/docker-compose.yml)

# compose interpolates the WHOLE file (including api/worker's JWT_SECRET :? check) even
# when only starting postgres/redis; provide a dev fallback so deploy/.env is not required.
export JWT_SECRET="${JWT_SECRET:-dev-secret}"

# --- toolchain checks -------------------------------------------------------
# engines require node >= 22.19; prefer the known-good nvm install when present.
NVM_NODE_BIN="$HOME/.nvm/versions/node/v24.15.0/bin"
if [ -x "$NVM_NODE_BIN/node" ]; then
  export PATH="$NVM_NODE_BIN:$PATH"
fi
if ! command -v node >/dev/null 2>&1 \
  || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
  echo "[dev] ERROR: node >= 22.19 required, found: $(node -v 2>/dev/null || echo none)" >&2
  echo "[dev] hint: export PATH=$NVM_NODE_BIN:\$PATH" >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "[dev] ERROR: docker daemon not reachable" >&2
  exit 1
fi

# --- infra: postgres + redis -------------------------------------------------
echo "[dev] starting postgres + redis via ${COMPOSE[*]}"
"${COMPOSE[@]}" up -d postgres redis

wait_healthy() {
  local service="$1" deadline cid status
  deadline=$(( $(date +%s) + 120 ))
  while :; do
    cid="$("${COMPOSE[@]}" ps -q "$service" 2>/dev/null || true)"
    if [ -n "$cid" ]; then
      status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo unknown)"
      if [ "$status" = "healthy" ]; then
        echo "[dev] $service is healthy"
        return 0
      fi
      if [ "$status" = "exited" ] || [ "$status" = "dead" ]; then
        echo "[dev] ERROR: $service container $status" >&2
        return 1
      fi
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "[dev] ERROR: $service not healthy after 120s (last status: ${status:-none})" >&2
      return 1
    fi
    sleep 1
  done
}
wait_healthy postgres
wait_healthy redis

# --- fixed platform networks (specs/zhida/20-deployment.md §1) -----------------
# Same names/subnets as deploy/docker-compose.yml; idempotent so re-running is safe. Without them a
# docker-mode deployer cannot attach published app containers.
ensure_network() {
  local name="$1" subnet="$2" internal="$3"
  if docker network inspect "$name" >/dev/null 2>&1; then
    echo "[dev] network $name already exists"
    return 0
  fi
  if [ "$internal" = "internal" ]; then
    docker network create --subnet "$subnet" --internal "$name" >/dev/null
  else
    docker network create --subnet "$subnet" "$name" >/dev/null
  fi
  echo "[dev] network $name ($subnet${internal:+, internal}) created"
}
ensure_network nexbuild_internal 172.31.240.0/24 internal
ensure_network nexbuild_runtime 172.31.241.0/24 ""

# --- shared contracts build ---------------------------------------------------
echo "[dev] building @nexbuild/platform-shared (tsgo)"
npm run build --workspace @nexbuild/platform-shared

# --- runtime dirs + env -------------------------------------------------------
mkdir -p .data/workspaces .data/releases

export DATABASE_URL="postgres://nexbuild:nexbuild@127.0.0.1:5433/nexbuild"
export REDIS_URL="redis://127.0.0.1:6380"
# JWT_SECRET already exported above (dev fallback "dev-secret"); worker derives the
# provider api_key decryption key from it (platform-shared/crypto)
export PORT=8080
export WORKSPACES_DIR="$PWD/.data/workspaces"
export RELEASES_DIR="$PWD/.data/releases"
export BOOTSTRAP_ADMIN_USERNAME=admin
export BOOTSTRAP_ADMIN_PASSWORD=admin123456
# dev runs api+worker on the host, so previews are reachable via loopback
export WORKER_HOST=127.0.0.1
export PI_CLI_PATH="$PWD/packages/coding-agent/dist/bundle/cli.js"
# actual extension location (src/engine/); worker code currently auto-resolves it,
# the env var is exported for forward compatibility
export PLATFORM_EXT_PATH="$PWD/packages/platform-worker/src/engine/platform-ext.ts"

# deployer (--deployer): same DB/redis as the host processes; it talks to Docker through the host
# socket (the dev user is in the docker group) and reads/writes the host .data/releases tree.
export DOCKER_SOCKET=/var/run/docker.sock
export APP_RUNTIME_IMAGE="${APP_RUNTIME_IMAGE:-nexbuild-app-runtime:1}"
export APP_RUNTIME_SRC_DIR="$PWD/deploy"
export NB_DEPLOYER_HTTP_PORT="${NB_DEPLOYER_HTTP_PORT:-8090}"
export NB_BACKUPS_DIR="$PWD/.data/releases/.backups"

if [ ! -f "$PI_CLI_PATH" ]; then
  echo "[dev] WARN: pi bundle not found at $PI_CLI_PATH" >&2
  echo "[dev] WARN: run the root \`npm run build\` once; generation turns will fail until then" >&2
fi

# --- parallel processes with prefixed logs ------------------------------------
# job control: every pipeline becomes its own process group, so the trap can kill
# the node/vite process together with its prefixing sed.
set -m

prefix() {
  sed -u "s/^/[$1] /"
}

cleanup() {
  trap - EXIT INT TERM
  echo
  echo "[dev] stopping api/worker/web..."
  local pid
  for pid in $(jobs -p 2>/dev/null || true); do
    kill -TERM "--" "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
  if [ "$DOWN_INFRA" = "1" ]; then
    echo "[dev] stopping postgres/redis containers"
    "${COMPOSE[@]}" stop postgres redis || true
  else
    echo "[dev] postgres/redis left running (stop: ${COMPOSE[*]} stop postgres redis)"
  fi
}
trap cleanup EXIT INT TERM

echo "[dev] starting api (:8080), worker, web (:5173)"
node --import tsx packages/platform-server/src/index.ts 2>&1 | prefix api &
node --import tsx packages/platform-worker/src/index.ts 2>&1 | prefix worker &
npm run dev --workspace @nexbuild/platform-web 2>&1 | prefix web &
if [ "$RUN_DEPLOYER" = "1" ]; then
  echo "[dev] starting deployer (runtime mode: docker, api :8090)"
  node --import tsx packages/platform-deployer/src/index.ts 2>&1 | prefix deployer &
fi

echo "[dev] web:    http://localhost:5173  (admin bootstrap: $BOOTSTRAP_ADMIN_USERNAME / $BOOTSTRAP_ADMIN_PASSWORD)"
echo "[dev] api:    http://localhost:8080"
echo "[dev] pg:     127.0.0.1:5433   redis: 127.0.0.1:6380"
echo "[dev] RUNTIME_MODE=$RUNTIME_MODE${RUN_DEPLOYER:+ (deployer on host, apps land on nexbuild_runtime)}"
echo "[dev] Ctrl-C to stop"

# exit as soon as any one process dies, so failures are visible; trap cleans up the rest
wait -n || true
echo "[dev] one process exited; shutting down" >&2
