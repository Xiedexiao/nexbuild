#!/usr/bin/env bash
# Stop the local dev infrastructure started by scripts/dev-up.sh.
# Data volumes are kept; pass -v to delete postgres/redis data as well.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ "${1:-}" = "-v" ]; then
	docker compose -f deploy/docker-compose.infra.yml down --volumes
else
	docker compose -f deploy/docker-compose.infra.yml down
fi
