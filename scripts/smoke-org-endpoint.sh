#!/usr/bin/env bash
# Org endpoint smoke (ADR-0019): hosted Agent Clients reach a Member's
# assigned remote MCP servers through the gateway, with no Device.
#
# Fresh org + published bundle (remote, stdio, keychain and oauth servers) →
# employee: DCR (public, hosted callback) → PKCE authorize → consent → code (+ iss) → token →
# gateway tools/list (union, prefixed) → tools/call → InvocationEvent with no
# device → per-server endpoint → wrong org / revoked grant / inactive member 401
# → a non-member is refused → admin-registered confidential client (Basic auth,
# no `resource`). Needs the API and the gateway (GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1
# for the local mock upstream).
# SMOKE_LOGS="/path/api.log" DATABASE_URL=… also greps logs and AuditLog for leaks.
set -euo pipefail

API="${API:-http://localhost:3001}"
ORIGIN="${ORIGIN:-$API}"
# Admin-only writes outside Better Auth check Origin against the API's ADMIN_ORIGIN.
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
# Must match the API's GATEWAY_URL (dev default http://localhost:3002).
GATEWAY="${GATEWAY:-http://localhost:3002}"
ISSUER="${ISSUER:-$API/oauth/mcp}"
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
JAR_EMPLOYEE=$(mktemp)
JAR_OUTSIDER=$(mktemp)
JAR_SECURITY=$(mktemp)
OUT=$(mktemp)
MOCK_PID=""
trap 'rm -f "$JAR_ADMIN" "$JAR_EMPLOYEE" "$JAR_OUTSIDER" "$JAR_SECURITY" "$OUT"; [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null || true' EXIT
uri() { jq -rn --arg u "$1" '$u|@uri'; }
param() { node -e 'const u=new URL(process.argv[1]);console.log(u.searchParams.get(process.argv[2])??"")' "$1" "$2"; }

curl -sf "$API/health" >/dev/null || fail "API not reachable at $API"
curl -sf "$GATEWAY/health" >/dev/null || fail "gateway not reachable at $GATEWAY (npm -w @checkrail-ai/gateway run start)"

step "AS metadata advertises RFC 9207 and confidential client auth"
META=$(curl -sf "$API/oauth/mcp/.well-known/oauth-authorization-server")
echo "$META" | jq -e '.authorization_response_iss_parameter_supported == true' >/dev/null || fail "no iss flag: $META"
echo "$META" | jq -e '.token_endpoint_auth_methods_supported | index("client_secret_basic") and index("none")' >/dev/null || fail "auth methods: $META"
ok "metadata"

step "org + employee + outsider"
signup "$JAR_ADMIN" Admin "admin-oe-$SUFFIX@acme.com" "$PASS"
ORG=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"OrgEndpoint $SUFFIX\",\"slug\":\"orgep-$SUFFIX\"}")
ORG_ID=$(echo "$ORG" | jq -r .organizationId)
ORG_SLUG=$(echo "$ORG" | jq -r .slug)
signup "$JAR_EMPLOYEE" Emp "emp-oe-$SUFFIX@acme.com" "$PASS"
INV_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role\\nemp-oe-$SUFFIX@acme.com,member\"}" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_EMPLOYEE" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $ORIGIN" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$INV_ID\"}" >/dev/null
signup "$JAR_OUTSIDER" Out "out-oe-$SUFFIX@acme.com" "$PASS"
ENDPOINT="$GATEWAY/org/$ORG_SLUG/mcp"
ok "org $ORG_SLUG, endpoint $ENDPOINT"

step "published bundle: one remote, one stdio, one keychain, one oauth server"
MOCK_URL="${MOCK_URL:-}"
if [ -z "$MOCK_URL" ]; then
  MOCK_PORT=$(node -e 'const n=require("net").createServer();n.listen(0,()=>{console.log(n.address().port);n.close()});')
  node "$ROOT/scripts/mock-http-mcp.mjs" "$MOCK_PORT" &
  MOCK_PID=$!
  sleep 0.3
  MOCK_URL="http://127.0.0.1:$MOCK_PORT/"
fi
MANIFEST=$(jq -n --arg url "$MOCK_URL" '{apiVersion:"checkrail/v1",kind:"Bundle",metadata:{name:"hosted"},spec:{clientTargets:["cursor"],mcpServers:[
  {id:"mock",transport:"http",url:$url},
  {id:"local-fs",transport:"stdio",command:"npx",args:["-y","@modelcontextprotocol/server-filesystem","/tmp"]},
  {id:"keyed",transport:"http",url:"https://mcp.example.com/mcp",auth:{type:"static_headers",headers:{Authorization:"${KEYCHAIN:keyed_token}"}}},
  {id:"github",transport:"http",url:"https://api.githubcopilot.com/mcp/",auth:{type:"oauth",scopes:["repo"]}}
]}}')
BUNDLE_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"slug":"hosted","displayName":"Hosted"}' | jq -r .bundle.id)
VERSION_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d "{\"manifest\":$MANIFEST}" | jq -r .bundleVersion.id)
[ -n "$VERSION_ID" ] && [ "$VERSION_ID" != null ] || fail "bundle version not created"
signup "$JAR_SECURITY" Sec "sec-oe-$SUFFIX@acme.com" "$PASS"
SEC_INV=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role\\nsec-oe-$SUFFIX@acme.com,member\"}" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_SECURITY" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $ORIGIN" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$SEC_INV\"}" >/dev/null
MEMBERS=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members")
SEC_MEMBER_ID=$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"sec-oe-$SUFFIX@acme.com\") | .id")
EMP_MEMBER_ID=$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"emp-oe-$SUFFIX@acme.com\") | .id")
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$SEC_MEMBER_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"role":"security"}' >/dev/null
REVIEW_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/review-requests" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\"}" | jq -r .reviewRequest.id)
curl -sf -b "$JAR_SECURITY" -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundle-versions/$VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/sync-assignments" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\",\"targetType\":\"all_members\"}" >/dev/null
ok "bundle published to all members (mock upstream $MOCK_URL)"

# authorize_as JAR CLIENT_ID REDIRECT RESOURCE → prints the redirect Location after Allow
VERIFIER=$(openssl rand -base64 48 | tr -d '\n=+/' | cut -c1-64)
CHALLENGE=$(printf '%s' "$VERIFIER" | openssl dgst -binary -sha256 | openssl base64 -A | tr '+/' '-_' | tr -d '=')
authorize_as() {
  local jar="$1" client="$2" redirect="$3" resource="$4"
  curl -s -o /dev/null -w '%{redirect_url}' -b "$jar" -X POST "$API/oauth/mcp/authorize" -H "Origin: $API" \
    --data-urlencode "response_type=code" --data-urlencode "client_id=$client" --data-urlencode "redirect_uri=$redirect" \
    --data-urlencode "resource=$resource" --data-urlencode "scope=mcp" --data-urlencode "code_challenge=$CHALLENGE" \
    --data-urlencode "code_challenge_method=S256" --data-urlencode "state=st-$SUFFIX" --data-urlencode "decision=${5:-approve}"
}

step "DCR (public, claude.ai callback) → consent names the org → code carries iss"
REDIRECT="https://claude.ai/api/mcp/auth_callback"
CLIENT_ID=$(curl -sf -X POST "$API/oauth/mcp/register" -H 'content-type: application/json' \
  -d "{\"client_name\":\"smoke-org-endpoint\",\"redirect_uris\":[\"$REDIRECT\"]}" | jq -r .client_id)
AUTHZ="response_type=code&client_id=$CLIENT_ID&redirect_uri=$(uri "$REDIRECT")&resource=$(uri "$ENDPOINT")&code_challenge=$CHALLENGE&code_challenge_method=S256"
curl -sf -b "$JAR_EMPLOYEE" "$API/oauth/mcp/authorize?$AUTHZ" | grep -q "OrgEndpoint $SUFFIX" || fail "consent page does not name the org"
LOCATION=$(authorize_as "$JAR_EMPLOYEE" "$CLIENT_ID" "$REDIRECT" "$ENDPOINT")
CODE=$(param "$LOCATION" code)
[ -n "$CODE" ] || fail "no code (redirect: $LOCATION)"
[ "$(param "$LOCATION" iss)" = "$ISSUER" ] || fail "iss missing or wrong in $LOCATION"
[ "$(param "$LOCATION" state)" = "st-$SUFFIX" ] || fail "state not echoed"
DENIED=$(authorize_as "$JAR_EMPLOYEE" "$CLIENT_ID" "$REDIRECT" "$ENDPOINT" deny)
[ "$(param "$DENIED" error)" = access_denied ] && [ "$(param "$DENIED" iss)" = "$ISSUER" ] || fail "deny redirect lacks iss: $DENIED"
ok "code + iss on success and on deny"

step "token for the gateway resource"
TOKENS=$(curl -sf -X POST "$API/oauth/mcp/token" \
  --data-urlencode "grant_type=authorization_code" --data-urlencode "code=$CODE" --data-urlencode "code_verifier=$VERIFIER" \
  --data-urlencode "redirect_uri=$REDIRECT" --data-urlencode "client_id=$CLIENT_ID" --data-urlencode "resource=$ENDPOINT")
ACCESS=$(echo "$TOKENS" | jq -r .access_token)
REFRESH=$(echo "$TOKENS" | jq -r .refresh_token)
[ "$(echo "$TOKENS" | jq -r .scope)" = mcp ] || fail "scope: $TOKENS"
CLAIMS=$(node -e 'console.log(Buffer.from(process.argv[1].split(".")[1],"base64url").toString())' "$ACCESS")
echo "$CLAIMS" | jq -e --arg aud "$ENDPOINT" --arg org "$ORG_ID" '.aud == $aud and .org == $org and (has("did")|not) and (has("tgt")|not)' >/dev/null \
  || fail "claims: $CLAIMS"
REFRESHED=$(curl -sf -X POST "$API/oauth/mcp/token" --data-urlencode "grant_type=refresh_token" \
  --data-urlencode "refresh_token=$REFRESH" --data-urlencode "client_id=$CLIENT_ID" | jq -r .access_token)
[ -n "$REFRESHED" ] && [ "$REFRESHED" != null ] || fail "refresh without resource failed"
ok "aud = Org endpoint, member-scoped, no device claims; refresh defaults resource"
ACCESS="$REFRESHED"

# gw URL TOKEN BODY → HTTP status; response body in $OUT (one-event SSE unwrapped by the gateway).
gw() {
  curl -s -o "$OUT" -w '%{http_code}' -X POST "$1" -H "authorization: Bearer $2" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d "$3"
}
LIST='{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
INIT='{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}'

step "gateway: 401 challenge, then tools/list is the union of remote servers"
curl -si -X POST "$ENDPOINT" -d '{}' | grep -qi "www-authenticate: Bearer resource_metadata=\"$GATEWAY/.well-known/oauth-protected-resource/org/$ORG_SLUG/mcp\"" \
  || fail "no RFC 9728 challenge"
curl -sf "$GATEWAY/.well-known/oauth-protected-resource/org/$ORG_SLUG/mcp" | jq -e --arg r "$ENDPOINT" --arg i "$ISSUER" \
  '.resource == $r and .authorization_servers[0] == $i' >/dev/null || fail "protected-resource metadata"
STATUS=$(gw "$ENDPOINT" "$ACCESS" "$INIT")
[ "$STATUS" = 200 ] || fail "initialize: HTTP $STATUS $(head -c 300 "$OUT")"
INSTRUCTIONS=$(jq -r .result.instructions "$OUT")
for gap in local-fs keyed; do echo "$INSTRUCTIONS" | grep -q "$gap" || fail "instructions do not name $gap: $INSTRUCTIONS"; done
STATUS=$(gw "$ENDPOINT" "$ACCESS" "$LIST")
[ "$STATUS" = 200 ] || fail "tools/list: HTTP $STATUS $(head -c 300 "$OUT")"
[ "$(jq -c '[.result.tools[].name] | sort' "$OUT")" = '["github__connect_account","mock__echo"]' ] \
  || fail "unexpected tools: $(jq -c '[.result.tools[].name]' "$OUT")"
ok "union = mock__echo (+ github__connect_account until linked); stdio and keychain servers named in instructions"

step "gateway: tools/call reaches the upstream and records a hosted InvocationEvent"
STATUS=$(gw "$ENDPOINT" "$ACCESS" '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"mock__echo","arguments":{}}}')
[ "$STATUS" = 200 ] && [ "$(jq -r '.result.content[0].text' "$OUT")" = ok ] || fail "tools/call: HTTP $STATUS $(head -c 300 "$OUT")"
STATUS=$(gw "$ENDPOINT" "$ACCESS" '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"github__connect_account","arguments":{}}}')
[ "$(jq -r '.result.isError' "$OUT")" = true ] || fail "not-linked tool should be a tool error: $(head -c 300 "$OUT")"
COUNT=0
for _ in 1 2 3 4 5; do
  COUNT=$(curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/usage/by-tool?mcpServerId=mock&toolName=echo" | jq -r '[.tools[].count] | add // 0')
  [ "$COUNT" -ge 1 ] && break
  sleep 1
done
[ "$COUNT" -ge 1 ] || fail "no InvocationEvent for mock/echo"
if [ -n "${DATABASE_URL:-}" ] && command -v psql >/dev/null; then
  ROW=$(psql "${DATABASE_URL%%\?*}" -At -F '|' -c "SELECT coalesce(\"deviceId\",'∅'), route, coalesce(\"proxyMode\"::text,'∅'), \"oauthClientId\", (\"grantId\" IS NOT NULL) FROM \"invocationEvent\" WHERE \"organizationId\"='$ORG_ID' AND \"toolName\"='echo' LIMIT 1")
  [ "$ROW" = "∅|hosted|∅|$CLIENT_ID|t" ] || fail "event row: $ROW"
  ok "event: deviceId null, route hosted, proxyMode null, oauthClientId + grantId set"
else
  ok "event recorded (set DATABASE_URL to check its columns)"
fi

step "per-server endpoint needs its own token"
STATUS=$(gw "$ENDPOINT/mock" "$ACCESS" "$LIST")
[ "$STATUS" = 401 ] || fail "aggregated token accepted on the per-server resource ($STATUS)"
LOCATION=$(authorize_as "$JAR_EMPLOYEE" "$CLIENT_ID" "$REDIRECT" "$ENDPOINT/mock")
PS_ACCESS=$(curl -sf -X POST "$API/oauth/mcp/token" --data-urlencode "grant_type=authorization_code" \
  --data-urlencode "code=$(param "$LOCATION" code)" --data-urlencode "code_verifier=$VERIFIER" \
  --data-urlencode "redirect_uri=$REDIRECT" --data-urlencode "client_id=$CLIENT_ID" | jq -r .access_token)
STATUS=$(gw "$ENDPOINT/mock" "$PS_ACCESS" "$LIST")
[ "$STATUS" = 200 ] && [ "$(jq -c '[.result.tools[].name]' "$OUT")" = '["echo"]' ] || fail "per-server tools/list: $STATUS $(head -c 300 "$OUT")"
[ "$(gw "$ENDPOINT/local-fs" "$PS_ACCESS" "$LIST")" = 401 ] || fail "per-server token accepted for another server"
ok "per-server endpoint serves unprefixed tools; tokens are bound to one resource"

step "token for org A on org B's path → 401"
# Created by the outsider: creating it as the admin would switch the admin's active org.
ORG_B=$(curl -sf -b "$JAR_OUTSIDER" -c "$JAR_OUTSIDER" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"OrgEndpoint B $SUFFIX\",\"slug\":\"orgep-b-$SUFFIX\"}" | jq -r .slug)
[ "$(gw "$GATEWAY/org/$ORG_B/mcp" "$ACCESS" "$LIST")" = 401 ] || fail "org A token accepted on org B"
ok "cross-org refused"

step "a non-member and a foreign org are refused"
STATUS=$(curl -s -o "$OUT" -w '%{http_code}' -b "$JAR_OUTSIDER" "$API/oauth/mcp/authorize?$AUTHZ")
[ "$STATUS" = 403 ] && grep -q access_denied "$OUT" || fail "outsider got $STATUS: $(head -c 300 "$OUT")"
ok "outsider → access_denied"

step "laptop clients (Claude Code, Cursor) use the Org endpoint without a CheckRail Agent; hosted callbacks stay refused for device loopback"
# native_token NAME CALLBACK → an Org endpoint access token for a DCR laptop client
native_token() {
  local client location
  client=$(curl -sf -X POST "$API/oauth/mcp/register" -H 'content-type: application/json' \
    -d "{\"client_name\":\"$1\",\"redirect_uris\":[\"$2\"]}" | jq -r .client_id)
  location=$(authorize_as "$JAR_EMPLOYEE" "$client" "$2" "$ENDPOINT")
  curl -sf -X POST "$API/oauth/mcp/token" --data-urlencode "grant_type=authorization_code" \
    --data-urlencode "code=$(param "$location" code)" --data-urlencode "code_verifier=$VERIFIER" \
    --data-urlencode "redirect_uri=$2" --data-urlencode "client_id=$client" | jq -r .access_token
}
# Claude Code picks a free port with `/callback`, which several built-ins share: its DCR name tells them apart.
CC_ACCESS=$(native_token "Claude Code (smoke)" "http://localhost:49998/callback")
CURSOR_ACCESS=$(native_token "Cursor" "cursor://anysphere.cursor-mcp/oauth/callback")
for T in "$CC_ACCESS" "$CURSOR_ACCESS"; do
  STATUS=$(gw "$ENDPOINT" "$T" "$LIST")
  [ "$STATUS" = 200 ] && jq -e '[.result.tools[].name] | index("mock__echo")' "$OUT" >/dev/null \
    || fail "laptop client on the Org endpoint: HTTP $STATUS $(head -c 300 "$OUT")"
done
CC_ENTRY=$(curl -sf -b "$JAR_ADMIN" "$API/v1/agent-client-allowlist" | jq -r '.entries[] | select(.kind=="client_target" and .value=="claude-code") | .id')
RULE_ID=$(curl -sf -b "$JAR_SECURITY" -X POST "$API/v1/tool-policy/rules" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"mcpServerId\":\"mock\",\"selectorKind\":\"name\",\"toolName\":\"echo\",\"subjectKind\":\"agent_client\",\"subjectId\":\"$CC_ENTRY\",\"effect\":\"deny\"}" | jq -r .rule.id)
[ -n "$RULE_ID" ] && [ "$RULE_ID" != null ] || fail "agent_client rule for claude-code ($CC_ENTRY) not created"
gw "$ENDPOINT" "$CC_ACCESS" "$LIST" >/dev/null
jq -e '[.result.tools[].name] | index("mock__echo") | not' "$OUT" >/dev/null || fail "Claude Code rule not applied: $(head -c 300 "$OUT")"
gw "$ENDPOINT" "$CURSOR_ACCESS" "$LIST" >/dev/null
jq -e '[.result.tools[].name] | index("mock__echo")' "$OUT" >/dev/null || fail "Claude Code rule applied to Cursor: $(head -c 300 "$OUT")"
curl -sf -b "$JAR_SECURITY" -X DELETE "$API/v1/tool-policy/rules/$RULE_ID" -H "Origin: $ADMIN_ORIGIN" >/dev/null || fail "rule delete"
STATUS=$(curl -s -o "$OUT" -w '%{http_code}' -b "$JAR_EMPLOYEE" \
  "$API/oauth/mcp/authorize?response_type=code&client_id=$CLIENT_ID&redirect_uri=$(uri "$REDIRECT")&resource=$(uri "http://127.0.0.1:37000/mcp/dev/cursor/x")&code_challenge=$CHALLENGE&code_challenge_method=S256")
[ "$STATUS" = 400 ] || fail "hosted callback accepted for a loopback resource ($STATUS)"
ok "Claude Code (loopback) and Cursor (cursor://) get Org endpoint tokens, and a rule for Claude Code binds only it; hosted refused for loopback"

step "admin-registered confidential client: Basic auth, resource defaulted"
GEMINI_CB="https://vertexaisearch.cloud.google.com/oauth-redirect"
CREATED=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/mcp-oauth-clients" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"clientName\":\"Gemini Enterprise\",\"redirectUris\":[\"$GEMINI_CB\"]}")
CC_ID=$(echo "$CREATED" | jq -r .client.clientId)
CC_SECRET=$(echo "$CREATED" | jq -r .clientSecret)
curl -sf -b "$JAR_ADMIN" "$API/v1/mcp-oauth-clients" | grep -q "$CC_SECRET" && fail "list returns the secret"
# No resource at authorize: defaults to the org's aggregated endpoint.
CONSENT=$(curl -sf -b "$JAR_EMPLOYEE" "$API/oauth/mcp/authorize?response_type=code&client_id=$CC_ID&redirect_uri=$(uri "$GEMINI_CB")&code_challenge=$CHALLENGE&code_challenge_method=S256")
echo "$CONSENT" | grep -q "value=\"$ENDPOINT\"" || fail "resource not defaulted to $ENDPOINT"
CC_LOC=$(authorize_as "$JAR_EMPLOYEE" "$CC_ID" "$GEMINI_CB" "$ENDPOINT")
CC_CODE=$(param "$CC_LOC" code)
token_basic() {
  curl -s -o "$OUT" -w '%{http_code}' -X POST "$API/oauth/mcp/token" -u "$CC_ID:$1" \
    --data-urlencode "grant_type=authorization_code" --data-urlencode "code=$CC_CODE" \
    --data-urlencode "code_verifier=$VERIFIER" --data-urlencode "redirect_uri=$GEMINI_CB"
}
[ "$(token_basic wrong-secret)" = 401 ] || fail "wrong secret accepted"
[ "$(token_basic "$CC_SECRET")" = 200 ] || fail "Basic auth token failed: $(head -c 300 "$OUT")"
CC_ACCESS=$(jq -r .access_token "$OUT")
CC_REFRESH=$(jq -r .refresh_token "$OUT")
node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1])).access_token;const c=JSON.parse(Buffer.from(t.split(".")[1],"base64url"));if(c.aud!==process.argv[2])process.exit(1)' "$OUT" "$ENDPOINT" \
  || fail "confidential token audience"
STATUS=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/oauth/mcp/token" \
  --data-urlencode "grant_type=refresh_token" --data-urlencode "refresh_token=$CC_REFRESH" --data-urlencode "client_id=$CC_ID")
[ "$STATUS" = 401 ] || fail "confidential refresh without a secret returned $STATUS"
ok "confidential client: secret required, Basic works, resource defaulted"

step "revoked grant and inactive member → 401 on the next call"
GRANT_ID=$(curl -sf -b "$JAR_ADMIN" "$API/v1/mcp-client-grants" | jq -r --arg r "$ENDPOINT/mock" '.grants[] | select(.resource == $r) | .id')
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/mcp-client-grants/$GRANT_ID/revoke" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{}' >/dev/null
[ "$(gw "$ENDPOINT/mock" "$PS_ACCESS" "$LIST")" = 401 ] || fail "revoked grant still served"
[ "$(gw "$ENDPOINT" "$ACCESS" "$LIST")" = 200 ] || fail "revoking one grant broke another"
curl -sf -b "$JAR_ADMIN" -X PATCH "$API/v1/members/$EMP_MEMBER_ID/active" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"active":false}' >/dev/null
[ "$(gw "$ENDPOINT" "$ACCESS" "$LIST")" = 401 ] || fail "inactive member still served"
ok "revocation and offboarding apply on the next request"

step "no secret, token or code in logs or audit metadata"
assert_no_leak "$ORG_ID" "$CC_SECRET" "$ACCESS" "$PS_ACCESS" "$REFRESH" "$CC_ACCESS" "$CC_REFRESH" \
  || fail "leak"
ok "no leaks"

printf '\n\033[32mOrg endpoint smoke passed.\033[0m\n'
