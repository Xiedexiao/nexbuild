#!/usr/bin/env bash
# Start local dev infrastructure ONLY (postgres on 127.0.0.1:5433, redis on 127.0.0.1:6379)
# and print how to run api / worker / web directly on the host.
#
# Recommended instead: scripts/dev-platform.sh — one command that starts infra
# (via the main compose, redis :6380), builds and runs api/worker/web for you.
# Do not run both flows at once: they share host port 5433.
# Full-Docker deployment: see deploy/README.md.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

COMPOSE="docker compose -f deploy/docker-compose.infra.yml"

if ! docker info >/dev/null 2>&1; then
	echo "error: docker daemon is not running / not reachable." >&2
	exit 1
fi

$COMPOSE up -d

echo "waiting for postgres to become healthy ..."
for _ in $(seq 1 60); do
	pg_id="$($COMPOSE ps -q postgres)"
	status="$(docker inspect -f '{{.State.Health.Status}}' "$pg_id" 2>/dev/null || echo starting)"
	[ "$status" = "healthy" ] && break
	sleep 1
done
$COMPOSE ps

cat <<EOF

infra is up: postgres 127.0.0.1:5433 (nexbuild/nexbuild/nexbuild), redis 127.0.0.1:6379
stop it with: scripts/dev-infra-down.sh   (add -v to also delete pg/redis data)

--- run the platform on the host (node 24) -------------------------------------
# (or just use: scripts/dev-platform.sh — automates everything below)
export PATH="\$HOME/.nvm/versions/node/v24.15.0/bin:\$PATH"

# one-time (and after pi code changes): build everything
npm ci --ignore-scripts          # only if node_modules is missing/stale
npm run build                    # pi chain incl. packages/coding-agent/dist/bundle/cli.js (needs network)
npm run build --workspace @nexbuild/platform-shared
npm run build --workspace @nexbuild/platform-server
npm run build --workspace @nexbuild/platform-worker

# shared env for api + worker (put in a .envrc / export in each terminal)
export DATABASE_URL="postgres://nexbuild:nexbuild@127.0.0.1:5433/nexbuild"
export REDIS_URL="redis://127.0.0.1:6379"
export JWT_SECRET="dev-only-jwt-secret-change-me"
export PI_CLI_PATH="$ROOT/packages/coding-agent/dist/bundle/cli.js"
export PLATFORM_EXT_PATH="$ROOT/packages/platform-worker/src/engine/platform-ext.ts"
export WORKSPACES_DIR="$ROOT/.data/workspaces"
export RELEASES_DIR="$ROOT/.data/releases"
export PUBLIC_BASE_URL="http://localhost:5173"
export WORKER_HOST="127.0.0.1"
export BOOTSTRAP_ADMIN_USERNAME="admin"
export BOOTSTRAP_ADMIN_PASSWORD="pick-a-dev-password"
mkdir -p "$ROOT/.data/workspaces" "$ROOT/.data/releases"

# terminal 1 — api (Fastify on :8080)
PORT=8080 ./node_modules/.bin/tsx packages/platform-server/src/index.ts

# terminal 2 — worker (BullMQ consumer + pi engine)
WORKER_CONCURRENCY=2 PREVIEW_HOST=127.0.0.1 PREVIEW_PORT_MIN=4100 PREVIEW_PORT_MAX=4199 \\
  ./node_modules/.bin/tsx packages/platform-worker/src/index.ts

# terminal 3 — web (vite dev server on :5173, proxies /api,/preview,/apps to 127.0.0.1:8080)
npm run dev --workspace @nexbuild/platform-web
# then open http://localhost:5173

# optional — deterministic mock LLM for e2e without real API keys (terminal 4)
node scripts/mock-provider.mjs 18099
# admin provider config: baseUrl http://127.0.0.1:18099/v1, apiKey "mock", model id "mock-model"
EOF
