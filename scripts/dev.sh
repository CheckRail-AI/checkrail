#!/usr/bin/env bash
# Start local dev: Postgres + API + Admin + Gateway (+ optional desktop agent).
#
# Usage:
#   ./scripts/dev.sh              # all apps (api, admin, gateway, connector-host, desktop)
#   ./scripts/dev.sh --control    # api + admin + gateway only (no Tauri/Rust)
#   ./scripts/dev.sh --no-infra   # skip docker / migrate (infra already up)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

CONTROL_ONLY=false
SKIP_INFRA=false

for arg in "$@"; do
  case "$arg" in
    --control) CONTROL_ONLY=true ;;
    --no-infra) SKIP_INFRA=true ;;
    -h|--help)
      sed -n '2,8p' "$0" | sed 's/^# \?//'
      exit 0
      ;;
    *)
      printf 'Unknown option: %s (try --help)\n' "$arg" >&2
      exit 1
      ;;
  esac
done

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

wait_for_postgres() {
  local i
  for i in $(seq 1 30); do
    if docker compose exec -T postgres pg_isready -U mcpe -d mcpe >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  printf 'Postgres did not become ready in 30s\n' >&2
  exit 1
}

if [ "$SKIP_INFRA" = false ]; then
  step "Postgres (docker compose)"
  docker compose up -d
  wait_for_postgres

  if [ ! -f apps/api/.env ]; then
    cp apps/api/.env.example apps/api/.env
    printf 'Created apps/api/.env from .env.example\n'
  fi

  if [ ! -f apps/gateway/.env ]; then
    cp apps/gateway/.env.example apps/gateway/.env
    printf 'Created apps/gateway/.env from .env.example\n'
  fi

  step "Database migrations"
  npm -w @checkrail-ai/api run db:deploy
  npm -w @checkrail-ai/api run db:generate
fi

step "Dev servers (turbo)"
# Only apps — the root `dev` script is this file. Without a filter turbo 2
# used to re-enter it (and packages have no `dev` script).
TURBO_ARGS=(run dev --filter='./apps/*')
if [ "$CONTROL_ONLY" = true ]; then
  TURBO_ARGS=(run dev --filter=@checkrail-ai/api --filter=@checkrail-ai/admin --filter=@checkrail-ai/gateway)
fi

exec npx turbo "${TURBO_ARGS[@]}"
