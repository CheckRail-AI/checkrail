#!/usr/bin/env bash
# Agent Client allowlist and verified attribution smoke (ADR-0019 §4-5).
#
# New org (allowlist on with defaults) → hosted client allowed by its callback →
# unknown client → Not approved page + pending → the Member asks → Approve for
# Teams (outsider refused, leaving the Team ends it at refresh) → Block → removing
# a client revokes its grants (refresh invalid_grant, gateway 401) → device path:
# loopback client token forwarded to the gateway is attributed, a forged one is
# not → local_proxy events keep only grants of this device → Usage client filter.
# Needs the API and the gateway (GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1 for the mock).
# SMOKE_LOGS="api.log gateway.log" DATABASE_URL=… also greps logs and AuditLog for leaks
# and checks the attribution columns.
set -euo pipefail

API="${API:-http://localhost:3001}"
ORIGIN="${ORIGIN:-$API}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
GATEWAY="${GATEWAY:-http://localhost:3002}"
curl() { command curl --max-time 15 "$@"; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/smoke-lib.sh
. "$ROOT/scripts/smoke-lib.sh"
SUFFIX=$(date +%s)
PASS="Sup3rSecret!Pass"
JAR_ADMIN=$(mktemp); JAR_EMPLOYEE=$(mktemp); JAR_SECURITY=$(mktemp); OUT=$(mktemp)
MOCK_PID=""
trap 'rm -f "$JAR_ADMIN" "$JAR_EMPLOYEE" "$JAR_SECURITY" "$OUT"; [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null || true' EXIT
uri() { jq -rn --arg u "$1" '$u|@uri'; }
param() { node -e 'const u=new URL(process.argv[1]);console.log(u.searchParams.get(process.argv[2])??"")' "$1" "$2"; }
claim() { node -e 'console.log(JSON.parse(Buffer.from(process.argv[1].split(".")[1],"base64url"))[process.argv[2]]??"")' "$1" "$2"; }
db() { psql "${DATABASE_URL%%\?*}" -At -F '|' -c "$1"; }
have_db() { [ -n "${DATABASE_URL:-}" ] && command -v psql >/dev/null; }

curl -sf "$API/health" >/dev/null || fail "API not reachable at $API"
curl -sf "$GATEWAY/health" >/dev/null || fail "gateway not reachable at $GATEWAY"

step "new org starts with the allowlist on, built-ins and known hosted clients allowed"
signup "$JAR_ADMIN" Admin "admin-ac-$SUFFIX@acme.com" "$PASS"
ORG=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"AgentClients $SUFFIX\",\"slug\":\"agentc-$SUFFIX\"}")
ORG_ID=$(echo "$ORG" | jq -r .organizationId); ORG_SLUG=$(echo "$ORG" | jq -r .slug)
LIST=$(curl -sf -b "$JAR_ADMIN" "$API/v1/agent-client-allowlist")
echo "$LIST" | jq -e '.enabled == true and ([.entries[] | select(.kind=="client_target")] | length) == 6' >/dev/null || fail "defaults: $LIST"
echo "$LIST" | jq -e '[.entries[].value] | index("https://claude.ai/api/mcp/auth_callback")' >/dev/null || fail "claude.ai not allowed by default"
curl -s -o /dev/null -w '%{http_code}' -b "$JAR_ADMIN" -X POST "$API/v1/agent-client-allowlist/entries" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"kind":"redirect_uri","value":"https://global.consent.azure-apim.net/redirect/*"}' | grep -q 400 \
  || fail "a wildcard callback was accepted"
ok "enabled with defaults; patterns refused"

step "members, published bundle, cloud_gateway"
signup "$JAR_EMPLOYEE" Emp "emp-ac-$SUFFIX@acme.com" "$PASS"
signup "$JAR_SECURITY" Sec "sec-ac-$SUFFIX@acme.com" "$PASS"
for who in emp sec; do
  INV=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d "{\"csv\":\"email,role\\n$who-ac-$SUFFIX@acme.com,member\"}" | jq -r '.results[0].invitationId')
  JAR=$([ "$who" = emp ] && echo "$JAR_EMPLOYEE" || echo "$JAR_SECURITY")
  curl -sf -b "$JAR" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $ORIGIN" -H 'content-type: application/json' \
    -d "{\"invitationId\":\"$INV\"}" >/dev/null
done
SEC_ID=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members" | jq -r ".members[] | select(.email==\"sec-ac-$SUFFIX@acme.com\") | .id")
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$SEC_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"role":"security"}' >/dev/null
MOCK_URL="${MOCK_URL:-}"
if [ -z "$MOCK_URL" ]; then
  MOCK_PORT=$(node -e 'const n=require("net").createServer();n.listen(0,()=>{console.log(n.address().port);n.close()});')
  node "$ROOT/scripts/mock-http-mcp.mjs" "$MOCK_PORT" & MOCK_PID=$!
  sleep 0.3
  MOCK_URL="http://127.0.0.1:$MOCK_PORT/"
fi
MANIFEST=$(jq -n --arg url "$MOCK_URL" '{apiVersion:"checkrail/v1",kind:"Bundle",metadata:{name:"ac"},spec:{clientTargets:["cursor"],mcpServers:[{id:"mock",transport:"http",url:$url}]}}')
BUNDLE_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"slug":"ac","displayName":"AC"}' | jq -r .bundle.id)
VERSION_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d "{\"manifest\":$MANIFEST}" | jq -r .bundleVersion.id)
REVIEW_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/review-requests" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d "{\"bundleVersionId\":\"$VERSION_ID\"}" | jq -r .reviewRequest.id)
curl -sf -b "$JAR_SECURITY" -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundle-versions/$VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/sync-assignments" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\",\"targetType\":\"all_members\"}" >/dev/null
curl -sf -b "$JAR_ADMIN" -X PATCH "$API/v1/organization-settings" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"proxyMode":"cloud_gateway"}' >/dev/null
ok "bundle with mock upstream $MOCK_URL"

VERIFIER=$(openssl rand -base64 48 | tr -d '\n=+/' | cut -c1-64)
CHALLENGE=$(printf '%s' "$VERIFIER" | openssl dgst -binary -sha256 | openssl base64 -A | tr '+/' '-_' | tr -d '=')
# authorize JAR CLIENT REDIRECT RESOURCE → Location after Allow
authorize() {
  curl -s -o /dev/null -w '%{redirect_url}' -b "$1" -X POST "$API/oauth/mcp/authorize" -H "Origin: $API" \
    --data-urlencode "response_type=code" --data-urlencode "client_id=$2" --data-urlencode "redirect_uri=$3" \
    --data-urlencode "resource=$4" --data-urlencode "scope=mcp" --data-urlencode "code_challenge=$CHALLENGE" \
    --data-urlencode "code_challenge_method=S256" --data-urlencode "decision=approve"
}
token() {
  curl -s -X POST "$API/oauth/mcp/token" --data-urlencode "grant_type=authorization_code" --data-urlencode "code=$(param "$1" code)" \
    --data-urlencode "code_verifier=$VERIFIER" --data-urlencode "redirect_uri=$2" --data-urlencode "client_id=$3"
}
register() {
  curl -sf -X POST "$API/oauth/mcp/register" -H 'content-type: application/json' \
    -d "{\"client_name\":\"$1\",\"redirect_uris\":[\"$2\"]}" | jq -r .client_id
}
LIST_RPC='{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
gw() { curl -s -o "$OUT" -w '%{http_code}' -X POST "$1" -H "authorization: Bearer $2" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' ${3:+-H "x-checkrail-client-token: $3"} -d "${4:-$LIST_RPC}"; }
ENDPOINT="$GATEWAY/org/$ORG_SLUG/mcp"

step "hosted client allowed by its fixed callback"
CLAUDE_CB="https://claude.ai/api/mcp/auth_callback"
CLAUDE=$(register "Claude" "$CLAUDE_CB")
TOKENS=$(token "$(authorize "$JAR_EMPLOYEE" "$CLAUDE" "$CLAUDE_CB" "$ENDPOINT")" "$CLAUDE_CB" "$CLAUDE")
CLAUDE_ACCESS=$(echo "$TOKENS" | jq -r .access_token); CLAUDE_REFRESH=$(echo "$TOKENS" | jq -r .refresh_token)
[ "$(gw "$ENDPOINT" "$CLAUDE_ACCESS")" = 200 ] || fail "allowed client refused: $(head -c 300 "$OUT")"
ok "claude.ai-style client connected"

step "unknown client → Not approved page and pending; the Member asks; Approve for Teams"
GPT_CB="https://chatgpt.com/connector_platform_oauth_redirect"
GPT_ENTRY=$(echo "$LIST" | jq -r --arg v "$GPT_CB" '.entries[] | select(.value==$v) | .id')
curl -sf -b "$JAR_ADMIN" -X DELETE "$API/v1/agent-client-allowlist/entries/$GPT_ENTRY" -H "Origin: $ADMIN_ORIGIN" >/dev/null
GPT=$(register "ChatGPT" "$GPT_CB")
# authorize_page JAR CLIENT REDIRECT → HTTP status, body in $OUT
authorize_page() {
  curl -s -o "$OUT" -w '%{http_code}' -b "$1" -X POST "$API/oauth/mcp/authorize" -H "Origin: $API" \
    --data-urlencode "response_type=code" --data-urlencode "client_id=$2" --data-urlencode "redirect_uri=$3" \
    --data-urlencode "resource=$ENDPOINT" --data-urlencode "scope=mcp" --data-urlencode "code_challenge=$CHALLENGE" \
    --data-urlencode "code_challenge_method=S256" --data-urlencode "decision=approve"
}
ask() {
  curl -s -o "$OUT" -w '%{http_code}' -b "$1" -X POST "$API/oauth/mcp/access-requests" -H "Origin: $API" \
    --data-urlencode "response_type=code" --data-urlencode "client_id=$GPT" --data-urlencode "redirect_uri=$GPT_CB" \
    --data-urlencode "resource=$ENDPOINT" --data-urlencode "scope=mcp" --data-urlencode "code_challenge=$CHALLENGE" \
    --data-urlencode "code_challenge_method=S256" --data-urlencode "reason=$2"
}
[ "$(authorize_page "$JAR_EMPLOYEE" "$GPT" "$GPT_CB")" = 403 ] && grep -q "approved at .* yet" "$OUT" \
  && grep -q 'name="reason"' "$OUT" && grep -q "error=access_denied" "$OUT" || fail "expected the Not approved page: $(head -c 400 "$OUT")"
PENDING=$(curl -sf -b "$JAR_ADMIN" "$API/v1/agent-client-allowlist" | jq -r --arg c "$GPT" '.entries[] | select(.value==$c and .status=="pending") | .id')
[ -n "$PENDING" ] || fail "unknown client not queued as pending"
curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/activity?outcome=not_approved" | jq -e --arg e "emp-ac-$SUFFIX@acme.com" '.rows[0].member.email == $e' >/dev/null \
  || fail "the refusal is not in Activity as not_approved"
[ "$(ask "$JAR_EMPLOYEE" "<b>triage</b> tickets")" = 200 ] && grep -q "Request sent" "$OUT" || fail "request: $(head -c 300 "$OUT")"
grep -q "<b>triage" "$OUT" && fail "the reason was echoed as HTML"
[ "$(ask "$JAR_EMPLOYEE" "triage support tickets")" = 200 ] || fail "second ask"
REQS=$(curl -sf -b "$JAR_ADMIN" "$API/v1/agent-client-allowlist/requests")
echo "$REQS" | jq -e --arg e "emp-ac-$SUFFIX@acme.com" '.openCount == 1 and .requests[0].member.email == $e and .requests[0].reason == "triage support tickets"' >/dev/null \
  || fail "one open request with the latest reason: $REQS"
REQ_ID=$(echo "$REQS" | jq -r '.requests[0].id')
if have_db; then
  [ -z "$(db "SELECT id FROM \"auditLog\" WHERE \"organizationId\"='$ORG_ID' AND metadata::text LIKE '%triage%'")" ] || fail "the request reason reached AuditLog"
fi
curl -sf -b "$JAR_EMPLOYEE" "$API/v1/me/agent-client-requests" | jq -e '.requests[0].status == "open"' >/dev/null || fail "My requests"
EMP_ID=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members" | jq -r ".members[] | select(.email==\"emp-ac-$SUFFIX@acme.com\") | .id")
PLATFORM=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/teams" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"name":"Platform"}' | jq -r .team.id)
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/teams/$PLATFORM/members" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d "{\"memberId\":\"$EMP_ID\"}" >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/agent-client-allowlist/requests/$REQ_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"teamIds\":[\"$PLATFORM\"]}" | jq -e '.closed == 1' >/dev/null || fail "approve for Teams"
curl -sf -b "$JAR_EMPLOYEE" "$API/v1/me/agent-client-requests" | jq -e '.requests[0].status == "approved_for_teams"' >/dev/null || fail "My requests after approval"
GPT_TOKENS=$(token "$(authorize "$JAR_EMPLOYEE" "$GPT" "$GPT_CB" "$ENDPOINT")" "$GPT_CB" "$GPT")
GPT_REFRESH=$(echo "$GPT_TOKENS" | jq -r .refresh_token)
[ -n "$GPT_REFRESH" ] && [ "$GPT_REFRESH" != null ] || fail "Platform member refused after Approve for Teams: $GPT_TOKENS"
[ "$(authorize_page "$JAR_SECURITY" "$GPT" "$GPT_CB")" = 403 ] && grep -q 'name="reason"' "$OUT" || fail "a Member outside Platform was let in"
curl -sf -b "$JAR_ADMIN" -X DELETE "$API/v1/teams/$PLATFORM/members/$EMP_ID" -H "Origin: $ADMIN_ORIGIN" >/dev/null
STATUS=$(curl -s -o "$OUT" -w '%{http_code}' -X POST "$API/oauth/mcp/token" --data-urlencode "grant_type=refresh_token" \
  --data-urlencode "refresh_token=$GPT_REFRESH" --data-urlencode "client_id=$GPT")
[ "$STATUS" = 400 ] && grep -q invalid_grant "$OUT" || fail "refresh after leaving Platform: $STATUS $(cat "$OUT")"
ok "asked once (reason kept as text), approved for Platform, outsider refused, leaving the Team ends it at refresh"

step "Block: live grants revoked, no request option"
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/teams/$PLATFORM/members" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d "{\"memberId\":\"$EMP_ID\"}" >/dev/null
GPT_REFRESH=$(token "$(authorize "$JAR_EMPLOYEE" "$GPT" "$GPT_CB" "$ENDPOINT")" "$GPT_CB" "$GPT" | jq -r .refresh_token)
BLOCKED=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/agent-client-allowlist/entries/$PENDING/block" -H 'content-type: application/json' -H "Origin: $ADMIN_ORIGIN")
[ "$(echo "$BLOCKED" | jq -r .revokedGrants)" -ge 1 ] || fail "block revoked nothing: $BLOCKED"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/oauth/mcp/token" --data-urlencode "grant_type=refresh_token" \
  --data-urlencode "refresh_token=$GPT_REFRESH" --data-urlencode "client_id=$GPT")" = 400 ] || fail "blocked client refreshed"
[ "$(authorize_page "$JAR_EMPLOYEE" "$GPT" "$GPT_CB")" = 403 ] && grep -q "has blocked" "$OUT" && ! grep -q 'name="reason"' "$OUT" \
  || fail "blocked page: $(head -c 300 "$OUT")"
[ "$(ask "$JAR_EMPLOYEE" "please")" = 403 ] || fail "a blocked client could be requested"
ok "blocked: grants revoked, page offers no request"

step "turning the list off and on again keeps removed defaults removed"
for enabled in false true; do
  curl -sf -b "$JAR_ADMIN" -X PATCH "$API/v1/agent-client-allowlist" -H "Origin: $ADMIN_ORIGIN" \
    -H 'content-type: application/json' -d "{\"enabled\":$enabled}" >/dev/null
done
curl -sf -b "$JAR_ADMIN" "$API/v1/agent-client-allowlist" | jq -e --arg v "$GPT_CB" '.enabled and ([.entries[] | select(.value == $v)] | length == 0)' >/dev/null \
  || fail "re-enabling re-added the removed ChatGPT default"
ok "removed default stays removed"

step "removing a client revokes its grants: refresh fails, the gateway refuses"
CLAUDE_ENTRY=$(curl -sf -b "$JAR_ADMIN" "$API/v1/agent-client-allowlist" | jq -r --arg v "$CLAUDE_CB" '.entries[] | select(.value==$v) | .id')
REMOVED=$(curl -sf -b "$JAR_ADMIN" -X DELETE "$API/v1/agent-client-allowlist/entries/$CLAUDE_ENTRY" -H "Origin: $ADMIN_ORIGIN")
[ "$(echo "$REMOVED" | jq -r .revokedGrants)" -ge 1 ] || fail "no grants revoked: $REMOVED"
STATUS=$(curl -s -o "$OUT" -w '%{http_code}' -X POST "$API/oauth/mcp/token" --data-urlencode "grant_type=refresh_token" \
  --data-urlencode "refresh_token=$CLAUDE_REFRESH" --data-urlencode "client_id=$CLAUDE")
[ "$STATUS" = 400 ] && grep -q invalid_grant "$OUT" || fail "refresh after removal: $STATUS $(cat "$OUT")"
[ "$(gw "$ENDPOINT" "$CLAUDE_ACCESS")" = 401 ] || fail "removed client still served"
ok "removed → refresh invalid_grant, gateway 401"

step "device path: forwarded loopback client token is attributed, a forged one is not"
DV=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')
DC=$(node -e "console.log(require('crypto').createHash('sha256').update('$DV').digest('base64url'))")
DR="http://127.0.0.1:51725/callback"
LOC=$(curl -s -b "$JAR_EMPLOYEE" -o /dev/null -w '%{redirect_url}' \
  -X POST -H "Origin: $API" -d "client_id=desktop&code_challenge=$DC&code_challenge_method=S256&redirect_uri=$(uri "$DR")&state=s" "$API/device/authorize")
DEVICE_ACCESS=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"authorization_code\",\"code\":\"$(param "$LOC" code)\",\"code_verifier\":\"$DV\",\"redirect_uri\":\"$DR\"}" | jq -r .access_token)
DEVICE_ID=$(curl -sf -X POST "$API/v1/devices/register" -H "authorization: Bearer $DEVICE_ACCESS" -H 'content-type: application/json' \
  -d '{"hostname":"ac-smoke","os":"macos","agentVersion":"0.1.0","consentVersion":"2026-06-01","consentAccepted":true}' | jq -r '.device.id // .deviceId // .id')
[ -n "$DEVICE_ID" ] && [ "$DEVICE_ID" != null ] || fail "device not registered"
LOOPBACK="http://127.0.0.1:37621/mcp/$DEVICE_ID/cursor/mock"
CURSOR_CB="http://127.0.0.1:8787/callback"
CLIENT_TOKEN=$(token "$(authorize "$JAR_EMPLOYEE" cursor "$CURSOR_CB" "$LOOPBACK")" "$CURSOR_CB" cursor | jq -r .access_token)
[ -n "$CLIENT_TOKEN" ] && [ "$CLIENT_TOKEN" != null ] || fail "no loopback token"
LOOPBACK_GRANT=$(claim "$CLIENT_TOKEN" gid)
CALL='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{}}}'
[ "$(gw "$GATEWAY/mock" "$DEVICE_ACCESS" "$CLIENT_TOKEN" "$CALL")" = 200 ] || fail "device call: $(head -c 300 "$OUT")"
[ "$(gw "$GATEWAY/mock" "$DEVICE_ACCESS" "$CLAUDE_ACCESS" "$CALL")" = 200 ] || fail "device call with a foreign token should still run"
[ "$(gw "$GATEWAY/mock" "$DEVICE_ACCESS" "forged.token.value" "$CALL")" = 200 ] || fail "device call with a forged token should still run"
ok "calls served"

step "local_proxy events keep only this device's grants"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EVENT() { jq -nc --arg g "$1" --arg c "$2" --arg t "$NOW" '{mcpServerId:"mock",toolName:"local_echo",startedAt:$t,durationMs:3,status:"ok",proxyMode:"local_proxy",oauthClientId:$c,grantId:$g}'; }
curl -sf -X POST "$API/v1/events/invocations" -H "authorization: Bearer $DEVICE_ACCESS" -H 'content-type: application/json' \
  -d "{\"events\":[$(EVENT "$LOOPBACK_GRANT" cursor),$(EVENT "$LOOPBACK_GRANT" claude-code),$(EVENT not-my-grant cursor)]}" >/dev/null
ok "accepted"

step "Usage: client filter and per-client breakdown"
SUMMARY=$(curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/usage/summary?client=cursor")
ALL=$(curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/usage/summary" | jq .totalInvocations)
# The filter narrows the totals; the breakdown (the picker's list) always shows every client.
echo "$SUMMARY" | jq -e --argjson all "$ALL" '.totalInvocations == 2 and $all > 2 and ([.byClient[] | select(.client == "cursor" and .verified)] | length == 1) and (.byClient | length) >= 2' >/dev/null \
  || fail "client filter: $SUMMARY"
ok "cursor calls attributed and filterable"

if have_db; then
  step "attribution columns"
  ROWS=$(db "SELECT \"toolName\", coalesce(\"oauthClientId\",'∅'), coalesce(\"grantId\",'∅') FROM \"invocationEvent\" WHERE \"organizationId\"='$ORG_ID' AND \"deviceId\"='$DEVICE_ID' ORDER BY \"toolName\", \"oauthClientId\" NULLS LAST")
  EXPECTED="echo|cursor|$LOOPBACK_GRANT
echo|∅|∅
echo|∅|∅
local_echo|cursor|$LOOPBACK_GRANT
local_echo|∅|∅
local_echo|∅|∅"
  [ "$ROWS" = "$EXPECTED" ] || fail "attribution rows:
$ROWS"
  ok "verified token attributed; forged and foreign tokens/grants never recorded"
fi

step "no secret or token in logs or audit metadata"
assert_no_leak "$ORG_ID" "$CLAUDE_ACCESS" "$CLAUDE_REFRESH" "$CLIENT_TOKEN" "$DEVICE_ACCESS" || fail "leak"
ok "no leaks"

printf '\n\033[32mAgent Client allowlist smoke passed.\033[0m\n'
