#!/usr/bin/env bash
# Task 08 smoke: local MCP proxy forwards tools/call and emits InvocationEvents.
set -euo pipefail

API="${API:-http://localhost:3001}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
# Better Auth checks Origin against trustedOrigins = [ADMIN_ORIGIN]. Locally the API and
# the admin share an origin, so $API works.
ORIGIN="${ORIGIN:-$API}"
curl() { command curl --max-time 15 "$@"; }

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/smoke-lib.sh
. "$ROOT/scripts/smoke-lib.sh"
SUFFIX=$(date +%s)
PASS="Sup3rSecret!Pass"
JAR_ADMIN=$(mktemp)
JAR_SECURITY=$(mktemp)
JAR_EMPLOYEE=$(mktemp)
MOCK_PID=""

cleanup() {
  [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null || true
}
trap cleanup EXIT

step "health"
curl -sf "$API/health" >/dev/null || fail "API not reachable at $API"
ok "$API/health"

step "mock HTTP MCP upstream"
MOCK_PORT=$(node -e 'const n=require("net").createServer();n.listen(0,()=>{console.log(n.address().port);n.close()});')
node "$ROOT/scripts/mock-http-mcp.mjs" "$MOCK_PORT" &
MOCK_PID=$!
sleep 0.3
ok "mock upstream on :$MOCK_PORT"

step "org + local_proxy + published http MCP bundle"
signup "$JAR_ADMIN" Admin "admin08-$SUFFIX@acme.com" "$PASS"
ORG=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Task08 $SUFFIX\",\"slug\":\"task08-$SUFFIX\"}")
ORG_ID=$(echo "$ORG" | jq -r .organizationId)
ORG_SLUG=$(echo "$ORG" | jq -r .slug)

curl -sf -b "$JAR_ADMIN" -X PATCH "$API/v1/organization-settings" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d '{"proxyMode":"local_proxy"}' >/dev/null

MANIFEST=$(jq -n --arg url "http://127.0.0.1:$MOCK_PORT/" \
  '{apiVersion:"checkrail/v1",kind:"Bundle",metadata:{name:"proxy-test"},spec:{clientTargets:["cursor"],mcpServers:[{id:"mock",transport:"http",url:$url}]}}')
BUNDLE_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"slug":"proxy-test","displayName":"Proxy test"}' | jq -r .bundle.id)
VERSION_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d "{\"manifest\":$MANIFEST}" | jq -r .bundleVersion.id)

signup "$JAR_SECURITY" Security "sec08-$SUFFIX@acme.com" "$PASS"
SEC_BULK=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role\\nsec08-$SUFFIX@acme.com,member\"}")
SEC_INV=$(echo "$SEC_BULK" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_SECURITY" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $ORIGIN" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$SEC_INV\"}" >/dev/null
SEC_MEMBER_ID=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members" | jq -r ".members[] | select(.email==\"sec08-$SUFFIX@acme.com\") | .id")
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$SEC_MEMBER_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"role":"security"}' >/dev/null
REVIEW_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/review-requests" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\"}" | jq -r .reviewRequest.id)
curl -sf -b "$JAR_SECURITY" -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundle-versions/$VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/sync-assignments" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\",\"targetType\":\"all_members\"}" >/dev/null
ok "published bundle + all_members assignment"

step "employee device token"
signup "$JAR_EMPLOYEE" Emp "emp08-$SUFFIX@acme.com" "$PASS"
INV=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role\\nemp08-$SUFFIX@acme.com,member\"}")
INV_ID=$(echo "$INV" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_EMPLOYEE" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $ORIGIN" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$INV_ID\"}" >/dev/null

VERIFIER=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')
CHALLENGE=$(node -e "console.log(require('crypto').createHash('sha256').update('$VERIFIER').digest('base64url'))")
REDIRECT="http://127.0.0.1:51724/callback"
LOCATION=$(curl -s -b "$JAR_EMPLOYEE" -o /dev/null -w '%{redirect_url}' \
  -X POST -H "Origin: $API" -d "client_id=desktop&code_challenge=$CHALLENGE&code_challenge_method=S256&redirect_uri=$(node -e "console.log(encodeURIComponent('$REDIRECT'))")&state=xyz" "$API/device/authorize")
CODE=$(node -e "console.log(new URL('$LOCATION').searchParams.get('code'))")
TOKENS=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"authorization_code\",\"code\":\"$CODE\",\"code_verifier\":\"$VERIFIER\",\"redirect_uri\":\"$REDIRECT\"}")
ACCESS=$(echo "$TOKENS" | jq -r .access_token)
curl -sf -X POST "$API/v1/devices/register" -H "authorization: Bearer $ACCESS" -H 'content-type: application/json' \
  -d '{"hostname":"task08","os":"macos","agentVersion":"0.1.0","consentVersion":"2026-06-01","consentAccepted":true}' >/dev/null
ok "device registered"

step "local proxy smoke binary"
SMOKE_CFG=$(jq -n \
  --arg org "$ORG_SLUG" \
  --arg api "$API" \
  --arg access "$ACCESS" \
  --argjson manifest "$MANIFEST" \
  '{orgSlug:$org,apiUrl:$api,accessToken:$access,mergedManifest:$manifest,envSecrets:{}}')
PROXY_PORT=$(cd "$ROOT/apps/desktop/src-tauri" && echo "$SMOKE_CFG" | cargo run --quiet --bin local-proxy-smoke)
ok "proxy on :$PROXY_PORT"

step "assert invocationEvent row"
# Read it back through the analytics API rather than psql: the old check ran
# `docker compose exec postgres` against the *local* dev database, which is the
# wrong database whenever $API is not localhost. The org is fresh and scoped to
# this run, so any mock/echo row in it came from the call above.
COUNT=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  COUNT=$(curl -sf -b "$JAR_ADMIN" \
    "$API/v1/analytics/usage/by-tool?mcpServerId=mock&toolName=echo" \
    | jq -r '[.tools[].count] | add // 0')
  [ "$COUNT" -ge 1 ] && break
  sleep 1
done
[ "$COUNT" -ge 1 ] || fail "expected invocationEvent for mock/echo in org $ORG_SLUG, got count=$COUNT"
ok "invocationEvent recorded (count=$COUNT)"

printf '\n\033[32mTask 08 local proxy smoke passed.\033[0m\n'
