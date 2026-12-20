#!/bin/sh
set -e
if [ -d /app ]; then
  cd /app
fi

# Build DATABASE_URL from POSTGRES_* when DATABASE_URL is not explicitly supplied.
# URL-encode user/password/db so URL-reserved chars (@, /, #, …) do not break the DSN.
# DATABASE_URL_EXPLICIT="" is passed by Compose alongside a fallback DSN so pre-entrypoint
# release images still boot; outside Compose it is unset and defaults to "1".
if [ -n "${POSTGRES_PASSWORD:-}" ] && { [ -z "${DATABASE_URL:-}" ] || [ "${DATABASE_URL_EXPLICIT-1}" != "1" ]; }; then
  DATABASE_URL="$(node -e 'const e = encodeURIComponent; process.stdout.write(`postgresql://${e(process.env.POSTGRES_USER || "mcpe")}:${e(process.env.POSTGRES_PASSWORD || "")}@postgres:5432/${e(process.env.POSTGRES_DB || "mcpe")}?schema=public`)')"
  export DATABASE_URL
fi

exec "$@"
