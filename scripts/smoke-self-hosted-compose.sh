#!/usr/bin/env bash
# Build self-hosted compose images.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/deploy/self-hosted"

if [[ -f .env ]]; then
  docker compose --env-file .env build
else
  # Build-only placeholders — never use for `docker compose up`.
  POSTGRES_PASSWORD=smoke-build-only-not-for-production \
  BETTER_AUTH_SECRET=smoke-build-only-not-for-production-use-xx \
  DEVICE_JWT_SECRET=smoke-build-only-not-for-production-use-xx \
  BETTER_AUTH_URL=http://localhost:3001 \
  MCP_OAUTH_KID=smoke-build-only \
  MCP_OAUTH_PRIVATE_KEY=smoke-build-only-not-for-production \
  CHECKRAIL_ORG_SLUG=smoke-build-only \
  docker compose build
fi

echo "[smoke-self-hosted-compose] OK — images built"
