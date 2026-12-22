#!/usr/bin/env bash
# Task 09 smoke: analytics APIs + RBAC over InvocationEvents.
set -euo pipefail

API="${API:-http://localhost:3001}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
curl() { command curl --max-time 15 "$@"; }

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

SUFFIX=$(date +%s)
PASS="Sup3rSecret!Pass"
JAR_ADMIN=$(mktemp)
JAR_EDITOR=$(mktemp)

step "health"
curl -sf "$API/health" >/dev/null || fail "API not reachable at $API"
ok "$API/health"

step "org + published github bundle"
curl -sf -c "$JAR_ADMIN" -X POST "$API/api/auth/sign-up/email" -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"name\":\"Admin\",\"email\":\"admin09-$SUFFIX@acme.com\",\"password\":\"$PASS\"}" >/dev/null
ORG=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Task09 $SUFFIX\",\"slug\":\"task09-$SUFFIX\"}")
ORG_ID=$(echo "$ORG" | jq -r .organizationId)
ORG_SLUG=$(echo "$ORG" | jq -r .slug)

MANIFEST='{"apiVersion":"checkrail/v1","kind":"Bundle","metadata":{"name":"eng"},"spec":{"clientTargets":["cursor"],"mcpServers":[{"id":"github","transport":"stdio","command":"echo"}]}}'
BUNDLE_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"slug":"eng-baseline","displayName":"Eng baseline"}' | jq -r .bundle.id)
VERSION_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d "{\"manifest\":$MANIFEST}" | jq -r .bundleVersion.id)

JAR_SEC=$(mktemp)
curl -sf -c "$JAR_SEC" -X POST "$API/api/auth/sign-up/email" -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"name\":\"Security\",\"email\":\"sec09-$SUFFIX@acme.com\",\"password\":\"$PASS\"}" >/dev/null
SEC_BULK=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role\\nsec09-$SUFFIX@acme.com,member\"}")
SEC_INV=$(echo "$SEC_BULK" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_SEC" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $API" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$SEC_INV\"}" >/dev/null
SEC_MEMBER=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members" | jq -r ".members[] | select(.email==\"sec09-$SUFFIX@acme.com\") | .id")
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$SEC_MEMBER/product-roles" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"role":"security"}' >/dev/null
REVIEW_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/review-requests" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\"}" | jq -r .reviewRequest.id)
curl -sf -b "$JAR_SEC" -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundle-versions/$VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
ok "published bundle with github MCP"

step "employee device + 10 invocation events"
JAR_EMP=$(mktemp)
curl -sf -c "$JAR_EMP" -X POST "$API/api/auth/sign-up/email" -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"name\":\"Emp\",\"email\":\"emp09-$SUFFIX@acme.com\",\"password\":\"$PASS\"}" >/dev/null
INV=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role\\nemp09-$SUFFIX@acme.com,member\"}")
INV_ID=$(echo "$INV" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_EMP" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $API" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$INV_ID\"}" >/dev/null
EMP_MEMBER_ID=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members" | jq -r ".members[] | select(.email==\"emp09-$SUFFIX@acme.com\") | .id")

VERIFIER=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')
CHALLENGE=$(node -e "console.log(require('crypto').createHash('sha256').update('$VERIFIER').digest('base64url'))")
REDIRECT="http://127.0.0.1:51724/callback"
LOCATION=$(curl -s -b "$JAR_EMP" -o /dev/null -w '%{redirect_url}' \
  -X POST -H "Origin: $API" -d "client_id=desktop&code_challenge=$CHALLENGE&code_challenge_method=S256&redirect_uri=$(node -e "console.log(encodeURIComponent('$REDIRECT'))")&state=xyz" "$API/device/authorize")
CODE=$(node -e "console.log(new URL('$LOCATION').searchParams.get('code'))")
TOKENS=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"authorization_code\",\"code\":\"$CODE\",\"code_verifier\":\"$VERIFIER\",\"redirect_uri\":\"$REDIRECT\"}")
ACCESS=$(echo "$TOKENS" | jq -r .access_token)
REFRESH=$(echo "$TOKENS" | jq -r .refresh_token)
curl -sf -X POST "$API/v1/devices/register" -H "authorization: Bearer $ACCESS" \
  -H 'content-type: application/json' \
  -d '{"hostname":"smoke-mbp","os":"macos","agentVersion":"0.1.0","consentVersion":"2026-06-01","consentAccepted":true}' >/dev/null
TOKENS2=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"refresh_token\",\"refresh_token\":\"$REFRESH\"}")
ACCESS2=$(echo "$TOKENS2" | jq -r .access_token)

EVENTS='{"events":[
  {"mcpServerId":"github","toolName":"create_pr","startedAt":"2026-07-01T10:00:00.000Z","durationMs":100,"status":"ok","proxyMode":"local_proxy"},
  {"mcpServerId":"github","toolName":"create_pr","startedAt":"2026-07-01T11:00:00.000Z","durationMs":200,"status":"ok","proxyMode":"local_proxy"},
  {"mcpServerId":"github","toolName":"create_pr","startedAt":"2026-07-01T12:00:00.000Z","durationMs":50,"status":"error","proxyMode":"local_proxy"},
  {"mcpServerId":"github","toolName":"list_repos","startedAt":"2026-07-02T10:00:00.000Z","durationMs":300,"status":"ok","proxyMode":"local_proxy"},
  {"mcpServerId":"github","toolName":"list_repos","startedAt":"2026-07-02T11:00:00.000Z","durationMs":150,"status":"ok","proxyMode":"local_proxy"},
  {"mcpServerId":"github","toolName":"search","startedAt":"2026-07-03T10:00:00.000Z","durationMs":80,"status":"ok","proxyMode":"local_proxy"},
  {"mcpServerId":"github","toolName":"search","startedAt":"2026-07-03T11:00:00.000Z","durationMs":90,"status":"ok","proxyMode":"local_proxy"},
  {"mcpServerId":"github","toolName":"search","startedAt":"2026-07-03T12:00:00.000Z","durationMs":40,"status":"error","proxyMode":"local_proxy"},
  {"mcpServerId":"github","toolName":"merge","startedAt":"2026-07-04T10:00:00.000Z","durationMs":500,"status":"ok","proxyMode":"local_proxy"},
  {"mcpServerId":"github","toolName":"merge","startedAt":"2026-07-04T11:00:00.000Z","durationMs":600,"status":"ok","proxyMode":"local_proxy"}
]}'
curl -sf -X POST -H "authorization: Bearer $ACCESS2" "$API/v1/events/invocations" \
  -H 'content-type: application/json' -d "$EVENTS" >/dev/null
ok "10 invocation events ingested"

step "analytics APIs (admin)"
SUMMARY=$(curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/usage/summary?preset=30d")
echo "$SUMMARY" | jq -e '.totalInvocations == 10' >/dev/null || fail "summary total: $SUMMARY"
echo "$SUMMARY" | jq -e '.topTools | length >= 1' >/dev/null || fail "summary topTools: $SUMMARY"
ok "summary totalInvocations=10"

BY_USER=$(curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/usage/by-user?preset=30d")
echo "$BY_USER" | jq -e '.users | length >= 1' >/dev/null || fail "by-user: $BY_USER"
ok "by-user returns rows"

DETAIL=$(curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/usage/by-user/$EMP_MEMBER_ID?preset=30d")
echo "$DETAIL" | jq -e '.totalInvocations == 10' >/dev/null || fail "user detail: $DETAIL"
echo "$DETAIL" | jq -e '[.tools[] | select(.toolName=="create_pr")][0].count == 3' >/dev/null || fail "create_pr count: $DETAIL"
ok "user detail create_pr count=3"

BY_TOOL=$(curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/usage/by-tool?preset=30d&mcpServerId=github&toolName=create_pr&expand=users")
echo "$BY_TOOL" | jq -e '.users | length >= 1' >/dev/null || fail "by-tool expand users: $BY_TOOL"
ok "by-tool drill-down users"

UNUSED=$(curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/usage/unused-mcp?preset=30d")
echo "$UNUSED" | jq -e '.unused | type == "array"' >/dev/null || fail "unused-mcp: $UNUSED"
ok "unused-mcp report"

TEAMS=$(curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/usage/by-team?preset=30d")
echo "$TEAMS" | jq -e '.teams | type == "array"' >/dev/null || fail "by-team: $TEAMS"
ok "by-team rollup"

CSV=$(curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/usage/export.csv?preset=30d&type=by-user")
echo "$CSV" | grep -q 'member_id,email' || fail "csv export missing header"
ok "csv export"

step "non-admin forbidden"
curl -sf -c "$JAR_EDITOR" -X POST "$API/api/auth/sign-up/email" -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"name\":\"Editor\",\"email\":\"editor09-$SUFFIX@acme.com\",\"password\":\"$PASS\"}" >/dev/null
ED_BULK=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role\\neditor09-$SUFFIX@acme.com,member\"}")
ED_INV=$(echo "$ED_BULK" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_EDITOR" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $API" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$ED_INV\"}" >/dev/null
ED_MEMBER=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members" | jq -r ".members[] | select(.email==\"editor09-$SUFFIX@acme.com\") | .id")
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$ED_MEMBER/product-roles" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"role":"editor"}' >/dev/null
FORBIDDEN=$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR_EDITOR" "$API/v1/analytics/usage/summary?preset=7d")
[ "$FORBIDDEN" = "403" ] || fail "editor accessed analytics ($FORBIDDEN)"
ok "editor gets 403 on analytics"

printf '\n\033[32mAll task 09 smoke checks passed.\033[0m\n'
