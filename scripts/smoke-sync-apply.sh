#!/usr/bin/env bash
# Task 07 smoke: device sync mergedManifest + desktop engine writes managed MCP config.
set -euo pipefail

API="${API:-http://localhost:3001}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
# Better Auth checks Origin against trustedOrigins = [ADMIN_ORIGIN]. Locally the API and
# the admin share an origin, so $API works.
ORIGIN="${ORIGIN:-$API}"
# Only rendered into the isolated home; nothing is dialled. cloud_gateway render
# refuses to run without a gateway origin rather than invent one.
GATEWAY="${GATEWAY:-http://localhost:3002}"
curl() { command curl --max-time 15 "$@"; }

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/smoke-lib.sh
. "$ROOT/scripts/smoke-lib.sh"
APPLY_HOME=$(mktemp -d)
trap 'rm -rf "$APPLY_HOME"' EXIT

SUFFIX=$(date +%s)
PASS="Sup3rSecret!Pass"
JAR_ADMIN=$(mktemp)
JAR_SECURITY=$(mktemp)
JAR_EMPLOYEE=$(mktemp)

step "admin org + published bundle + team assignment"
signup "$JAR_ADMIN" Admin "admin07-$SUFFIX@acme.com" "$PASS"
ORG=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Task07 $SUFFIX\",\"slug\":\"task07-$SUFFIX\"}")
ORG_ID=$(echo "$ORG" | jq -r .organizationId)
ORG_SLUG=$(echo "$ORG" | jq -r .slug)

signup "$JAR_SECURITY" Security "sec07-$SUFFIX@acme.com" "$PASS"
BULK=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role\\nsec07-$SUFFIX@acme.com,member\"}")
INV_ID=$(echo "$BULK" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_SECURITY" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $ORIGIN" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$INV_ID\"}" >/dev/null
SEC_MEMBER_ID=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members" | jq -r ".members[] | select(.email==\"sec07-$SUFFIX@acme.com\") | .id")
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$SEC_MEMBER_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"role":"security"}' >/dev/null

TEAM_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/teams" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"name":"Eng"}' | jq -r .team.id)

MANIFEST='{"apiVersion":"checkrail/v1","kind":"Bundle","metadata":{"name":"baseline"},"spec":{"clientTargets":["cursor"],"mcpServers":[{"id":"github","transport":"stdio","command":"npx","args":["-y","@modelcontextprotocol/server-github"]}]}}'
BUNDLE_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"slug":"baseline","displayName":"Baseline"}' | jq -r .bundle.id)
VERSION_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d "{\"manifest\":$MANIFEST}" | jq -r .bundleVersion.id)
REVIEW_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/review-requests" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\"}" | jq -r .reviewRequest.id)
curl -sf -b "$JAR_SECURITY" -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundle-versions/$VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/sync-assignments" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\",\"targetType\":\"team\",\"targetId\":\"$TEAM_ID\"}" >/dev/null
ok "published + assigned to team"

step "employee invite + PKCE device"
signup "$JAR_EMPLOYEE" Emp "emp07-$SUFFIX@acme.com" "$PASS"
INV=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role,team\\nemp07-$SUFFIX@acme.com,member,Eng\"}")
INV_ID=$(echo "$INV" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_EMPLOYEE" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $ORIGIN" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$INV_ID\"}" >/dev/null

VERIFIER=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')
CHALLENGE=$(node -e "console.log(require('crypto').createHash('sha256').update('$VERIFIER').digest('base64url'))")
REDIRECT="http://127.0.0.1:51723/callback"
LOCATION=$(curl -s -b "$JAR_EMPLOYEE" -o /dev/null -w '%{redirect_url}' \
  -X POST -H "Origin: $API" -d "client_id=desktop&code_challenge=$CHALLENGE&code_challenge_method=S256&redirect_uri=$(node -e "console.log(encodeURIComponent('$REDIRECT'))")&state=xyz" "$API/device/authorize")
CODE=$(node -e "console.log(new URL('$LOCATION').searchParams.get('code'))")
TOKENS=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"authorization_code\",\"code\":\"$CODE\",\"code_verifier\":\"$VERIFIER\",\"redirect_uri\":\"$REDIRECT\"}")
ACCESS=$(echo "$TOKENS" | jq -r .access_token)
REFRESH=$(echo "$TOKENS" | jq -r .refresh_token)
curl -sf -X POST "$API/v1/devices/register" -H "authorization: Bearer $ACCESS" -H 'content-type: application/json' \
  -d '{"hostname":"task07","os":"macos","agentVersion":"0.1.0","consentVersion":"2026-06-01","consentAccepted":true}' >/dev/null
TOKENS2=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"refresh_token\",\"refresh_token\":\"$REFRESH\"}")
ACCESS2=$(echo "$TOKENS2" | jq -r .access_token)

SYNC=$(curl -sf -H "authorization: Bearer $ACCESS2" "$API/v1/devices/me/sync")
echo "$SYNC" | jq -e '.mergedManifest.spec.mcpServers[] | select(.id=="github")' >/dev/null || fail "sync missing github MCP"
ok "device sync returns mergedManifest"

step "desktop engine writes cursor mcp.json"
BACKUP="$APPLY_HOME/backups/t1"
APPLY_REQUEST=$(echo "$SYNC" | jq -c \
  --arg org "$ORG_SLUG" --arg home "$APPLY_HOME" --arg backup "$BACKUP" --arg gw "$GATEWAY" \
  '{id:"apply-1",command:"apply",params:{orgSlug:$org,os:"macos",home:$home,proxyMode:"cloud_gateway",gatewayBaseUrl:$gw,mergedManifest:.mergedManifest,skillPacks:[],keychainSecrets:{},backupDir:$backup}}')
APPLY_OUT=$(printf '%s\n' "$APPLY_REQUEST" | node --import tsx "$ROOT/packages/desktop-engine/bin/desktop-engine.mjs")
echo "$APPLY_OUT" | jq -e '.id == "apply-1" and .ok == true and .result.ok == true and (.result.applied | length >= 1)' >/dev/null || fail "desktop engine apply failed: $APPLY_OUT"
ok "desktop engine wrote managed config"

test -f "$APPLY_HOME/.cursor/mcp.json" || fail "mcp.json missing"
grep -q '"github"' "$APPLY_HOME/.cursor/mcp.json" || fail "github MCP not in mcp.json"
ok "github MCP present in isolated home"

printf '\n\033[32mAll task 07 smoke checks passed.\033[0m\n'
