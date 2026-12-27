#!/usr/bin/env bash
# Task 02 smoke test: exercises auth, RBAC, bundle review workflow, desktop
# PKCE, device registration, sync, telemetry, and tenant isolation against a
# locally running API (npm -w @checkrail-ai/api run start) + docker postgres.
set -euo pipefail

API="${API:-http://localhost:3001}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
# Never hang on a wedged server.
curl() { command curl --max-time 15 "$@"; }
JAR_ADMIN=$(mktemp); JAR_SECURITY=$(mktemp); JAR_EMPLOYEE=$(mktemp); JAR_OUTSIDER=$(mktemp)
SUFFIX=$(date +%s)
PASS="Sup3rSecret!Pass"

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

step "health"
curl -sf "$API/health" >/dev/null && ok "/health"

step "admin signs up + creates organization"
curl -sf -c "$JAR_ADMIN" -X POST "$API/api/auth/sign-up/email" -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"name\":\"IT Admin\",\"email\":\"admin-$SUFFIX@acme.com\",\"password\":\"$PASS\"}" >/dev/null
ORG=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Acme Corp $SUFFIX\",\"slug\":\"acme-$SUFFIX\"}")
ORG_ID=$(echo "$ORG" | jq -r .organizationId)
[ "$ORG_ID" != "null" ] || fail "org create: $ORG"
ok "org $ORG_ID"

ME=$(curl -sf -b "$JAR_ADMIN" "$API/v1/me")
echo "$ME" | jq -e '.productRoles | index("admin")' >/dev/null || fail "creator lacks product admin: $ME"
ok "/v1/me shows product admin"

step "team + employee & security users become members"
TEAM_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/teams" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"name":"Engineering"}' | jq -r .team.id)
ok "team $TEAM_ID"

# Invite flow: create users, invite, accept.
for ROLE in security employee; do
  JAR=$(eval echo "\$JAR_$(echo "$ROLE" | tr '[:lower:]' '[:upper:]')")
  curl -sf -c "$JAR" -X POST "$API/api/auth/sign-up/email" -H "Origin: $API" -H 'content-type: application/json' \
    -d "{\"name\":\"$ROLE\",\"email\":\"$ROLE-$SUFFIX@acme.com\",\"password\":\"$PASS\"}" >/dev/null
done

BULK=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role,team\\nsecurity-$SUFFIX@acme.com,member,Engineering\\nemployee-$SUFFIX@acme.com,member,Engineering\"}")
[ "$(echo "$BULK" | jq -r .invited)" = "2" ] || fail "bulk invite: $BULK"
ok "bulk CSV invite (2 rows)"

for ROLE in security employee; do
  JAR=$(eval echo "\$JAR_$(echo "$ROLE" | tr '[:lower:]' '[:upper:]')")
  INV_ID=$(echo "$BULK" | jq -r ".results[] | select(.email==\"$ROLE-$SUFFIX@acme.com\") | .invitationId")
  curl -sf -b "$JAR" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $API" \
    -H 'content-type: application/json' -d "{\"invitationId\":\"$INV_ID\"}" >/dev/null
  ok "$ROLE accepted invitation"
done

step "grant product roles (security reviewer + employee editor)"
MEMBERS=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members")
SEC_MEMBER_ID=$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"security-$SUFFIX@acme.com\") | .id")
EMP_MEMBER_ID=$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"employee-$SUFFIX@acme.com\") | .id")
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$SEC_MEMBER_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"role":"security"}' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$EMP_MEMBER_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"role":"editor"}' >/dev/null
ok "roles granted"

# Invitation already carried teamId -> accept auto-joined; 201 or 409 both fine.
TEAM_ADD=$(curl -s -b "$JAR_ADMIN" -o /dev/null -w '%{http_code}' -X POST "$API/v1/teams/$TEAM_ID/members" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d "{\"memberId\":\"$EMP_MEMBER_ID\"}")
[ "$TEAM_ADD" = "201" ] || [ "$TEAM_ADD" = "409" ] || fail "team add ($TEAM_ADD)"
ok "employee in Engineering ($TEAM_ADD)"

step "bundle draft -> version -> review -> approve -> publish"
BUNDLE_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"slug":"eng-baseline","displayName":"Engineering baseline"}' | jq -r .bundle.id)
MANIFEST='{"apiVersion":"checkrail/v1","kind":"Bundle","metadata":{"name":"eng-baseline"},"spec":{"clientTargets":["cursor"],"mcpServers":[{"id":"github","transport":"stdio","command":"npx","args":["-y","@modelcontextprotocol/server-github"],"env":{"GITHUB_PERSONAL_ACCESS_TOKEN":"${KEYCHAIN:github_pat}"}}]}}'
VERSION_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d "{\"manifest\":$MANIFEST}" | jq -r .bundleVersion.id)
ok "draft version $VERSION_ID"

# Manifest with a raw secret must be rejected (ADR-0003).
BAD=$(curl -s -b "$JAR_ADMIN" -o /dev/null -w '%{http_code}' -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d '{"manifest":{"apiVersion":"checkrail/v1","kind":"Bundle","metadata":{"name":"x"},"spec":{"clientTargets":["cursor"],"mcpServers":[{"id":"gh","transport":"stdio","command":"npx","args":["ghp_0123456789abcdefghij"]}]}}}')
[ "$BAD" = "422" ] || fail "raw secret manifest accepted ($BAD)"
ok "raw secret manifest rejected (422)"

REVIEW_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/review-requests" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\"}" | jq -r .reviewRequest.id)
# Self-review must be blocked.
SELF=$(curl -s -b "$JAR_ADMIN" -o /dev/null -w '%{http_code}' -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json')
[ "$SELF" = "403" ] || fail "self-review allowed ($SELF)"
ok "self-review blocked (403)"
curl -sf -b "$JAR_SECURITY" -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
ok "security approved"
# Editor cannot publish.
EDPUB=$(curl -s -b "$JAR_SECURITY" -o /dev/null -w '%{http_code}' -X POST "$API/v1/bundle-versions/$VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json')
[ "$EDPUB" = "403" ] || fail "non-admin publish allowed ($EDPUB)"
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundle-versions/$VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
ok "admin published"

curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/sync-assignments" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\",\"targetType\":\"team\",\"targetId\":\"$TEAM_ID\"}" >/dev/null
ok "assigned to Engineering"

step "tenant isolation"
curl -sf -c "$JAR_OUTSIDER" -X POST "$API/api/auth/sign-up/email" -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"name\":\"Mallory\",\"email\":\"mallory-$SUFFIX@other.com\",\"password\":\"$PASS\"}" >/dev/null
curl -sf -b "$JAR_OUTSIDER" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Other Org $SUFFIX\",\"slug\":\"other-$SUFFIX\"}" >/dev/null
CROSS=$(curl -s -b "$JAR_OUTSIDER" -o /dev/null -w '%{http_code}' "$API/v1/bundles/$BUNDLE_ID")
[ "$CROSS" = "404" ] || fail "cross-tenant bundle read ($CROSS)"
ok "org B cannot read org A bundle (404)"

step "desktop PKCE flow (employee)"
VERIFIER=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')
CHALLENGE=$(node -e "console.log(require('crypto').createHash('sha256').update('$VERIFIER').digest('base64url'))")
REDIRECT="http://127.0.0.1:51723/callback"
AUTHZ_QUERY="client_id=desktop&code_challenge=$CHALLENGE&code_challenge_method=S256&redirect_uri=$(node -e "console.log(encodeURIComponent('$REDIRECT'))")&state=xyz"
# A browser session alone must not issue a code: GET shows "Continue as", a POST without our Origin is refused.
CONFIRM=$(curl -s -b "$JAR_EMPLOYEE" -w '\n%{http_code}' "$API/device/authorize?$AUTHZ_QUERY")
[ "$(echo "$CONFIRM" | tail -1)" = "200" ] && echo "$CONFIRM" | grep -q 'Continue as' || fail "signed-in GET did not show the confirm page"
FORGED=$(curl -s -b "$JAR_EMPLOYEE" -o /dev/null -w '%{http_code}' -X POST -d "$AUTHZ_QUERY" "$API/device/authorize")
[ "$FORGED" = "403" ] || fail "POST without Origin was not refused ($FORGED)"
ok "device authorize asks before issuing a code"
LOCATION=$(curl -s -b "$JAR_EMPLOYEE" -o /dev/null -w '%{redirect_url}' \
  -X POST -H "Origin: $API" -d "client_id=desktop&code_challenge=$CHALLENGE&code_challenge_method=S256&redirect_uri=$(node -e "console.log(encodeURIComponent('$REDIRECT'))")&state=xyz" "$API/device/authorize")
CODE=$(node -e "console.log(new URL('$LOCATION').searchParams.get('code'))")
[ -n "$CODE" ] && [ "$CODE" != "null" ] || fail "no auth code in redirect: $LOCATION"
ok "authorization code issued"

TOKENS=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"authorization_code\",\"code\":\"$CODE\",\"code_verifier\":\"$VERIFIER\",\"redirect_uri\":\"$REDIRECT\"}")
ACCESS=$(echo "$TOKENS" | jq -r .access_token)
REFRESH=$(echo "$TOKENS" | jq -r .refresh_token)
[ "$ACCESS" != "null" ] || fail "token exchange: $TOKENS"
ok "code exchanged for tokens"

# Code replay must fail.
REPLAY=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"authorization_code\",\"code\":\"$CODE\",\"code_verifier\":\"$VERIFIER\",\"redirect_uri\":\"$REDIRECT\"}")
[ "$REPLAY" = "400" ] || fail "auth code replay accepted ($REPLAY)"
ok "auth code replay rejected"

step "device register + sync + heartbeat + inventory + events"
DEVICE_ID=$(curl -sf -X POST "$API/v1/devices/register" -H "authorization: Bearer $ACCESS" \
  -H 'content-type: application/json' \
  -d '{"hostname":"smoke-mbp","os":"macos","agentVersion":"0.1.0","consentVersion":"2026-06-01","consentAccepted":true}' | jq -r .deviceId)
[ "$DEVICE_ID" != "null" ] || fail "device register"
ok "device $DEVICE_ID"

# Rotate refresh so the access token carries deviceId.
TOKENS2=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"refresh_token\",\"refresh_token\":\"$REFRESH\"}")
ACCESS2=$(echo "$TOKENS2" | jq -r .access_token)
REFRESH2=$(echo "$TOKENS2" | jq -r .refresh_token)
ok "refresh rotation"

SYNC=$(curl -sf -H "authorization: Bearer $ACCESS2" "$API/v1/devices/me/sync")
echo "$SYNC" | jq -e '.bundles | length == 1' >/dev/null || fail "sync missing bundle: $SYNC"
echo "$SYNC" | jq -e '.proxyMode == "cloud_gateway"' >/dev/null || fail "wrong proxyMode: $SYNC"
echo "$SYNC" | jq -e '.mergedManifest.spec.mcpServers | length >= 1' >/dev/null || fail "missing mergedManifest: $SYNC"
echo "$SYNC" | jq -e '.organization.slug != null' >/dev/null || fail "missing organization: $SYNC"
ok "sync returns published bundle + mergedManifest + cloud_gateway default"

curl -sf -X POST -H "authorization: Bearer $ACCESS2" "$API/v1/devices/me/heartbeat" -H 'content-type: application/json' -d '{}' >/dev/null
# The snapshot schema wants an entry for every Client Target, so list them from the source.
INVENTORY=$(DEVICE_ID="$DEVICE_ID" node --input-type=module -e '
  import { pathToFileURL } from "node:url"
  const { CLIENT_TARGET_IDS } = await import(pathToFileURL(process.argv[1]).href)
  const clientTargets = Object.fromEntries(CLIENT_TARGET_IDS.map((id) => [id, { sources: [] }]))
  console.log(JSON.stringify({ payload: { deviceId: process.env.DEVICE_ID, capturedAt: new Date().toISOString(), agentVersion: "0.1.0", clientTargets, drift: [] } }))
' "$(cd "$(dirname "$0")/.." && pwd)/packages/manifest-schema/src/client-targets.ts")
curl -sf -X POST -H "authorization: Bearer $ACCESS2" "$API/v1/devices/me/inventory" -H 'content-type: application/json' \
  -d "$INVENTORY" >/dev/null
curl -sf -X POST -H "authorization: Bearer $ACCESS2" "$API/v1/events/invocations" -H 'content-type: application/json' \
  -d '{"events":[{"mcpServerId":"github","toolName":"create_issue","startedAt":"2026-06-09T12:00:00Z","durationMs":420,"status":"ok","proxyMode":"local_proxy"}]}' >/dev/null
ok "heartbeat + inventory + invocation events accepted"

step "offboarding: inactive member cannot refresh"
curl -sf -b "$JAR_ADMIN" -X PATCH "$API/v1/members/$EMP_MEMBER_ID/active" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"active":false}' >/dev/null
# Deactivation revokes the member's device tokens, so refresh sees a dead token: 400 invalid_grant.
# Check the error too: a malformed request is also a 400.
DENIED=$(curl -s -w ' %{http_code}' -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"refresh_token\",\"refresh_token\":\"$REFRESH2\"}")
# Print only the status and error on failure: a 200 body holds live tokens.
DENIED="${DENIED##* } $(jq -r '.error? // "no error"' <<<"${DENIED% *}" 2>/dev/null || true)"
[ "$DENIED" = "400 invalid_grant" ] || fail "inactive member not refused as expected ($DENIED)"
API_DENIED=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $ACCESS2" "$API/v1/devices/me/sync")
[ "$API_DENIED" = "401" ] || fail "inactive member still syncing ($API_DENIED)"
ok "refresh 400 invalid_grant + sync 401 after member.active=false"

printf '\n\033[32mAll task 02 smoke checks passed.\033[0m\n'
