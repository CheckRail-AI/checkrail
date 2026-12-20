#!/bin/sh
set -e
cd /app

# Build DATABASE_URL from POSTGRES_* only when DATABASE_URL is not already supplied.
# URL-encode POSTGRES_PASSWORD so URL-reserved chars (@, /, #, …) do not break the DSN.
if [ -z "${DATABASE_URL:-}" ] && [ -n "${POSTGRES_PASSWORD:-}" ]; then
  ENC_PW="$(node -e 'process.stdout.write(encodeURIComponent(process.env.POSTGRES_PASSWORD || ""))')"
  export DATABASE_URL="postgresql://${POSTGRES_USER:-mcpe}:${ENC_PW}@postgres:5432/${POSTGRES_DB:-mcpe}?schema=public"
fi

echo "[api] prisma migrate deploy…"
# Prisma 7: datasource URL lives in prisma.config.ts (not schema.prisma).
# Must pass --config; --schema alone skips the config and fails migrate deploy.
node node_modules/prisma/build/index.js migrate deploy --config apps/api/prisma.config.ts
echo "[api] starting…"
exec node --import tsx apps/api/src/index.ts
