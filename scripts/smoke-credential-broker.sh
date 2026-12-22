#!/usr/bin/env bash
# Credential broker smoke (ADR-0020): "connect Claude once, link GitHub once,
# disable the member and everything is revoked" against a fake provider.
#
# Bundle with an auth: oauth server → admin enters the OAuth app (endpoints
# discovered) → member's first call: "link your account" tool error with a link →
# member B cannot complete member A's link → A links → calls succeed from the Org
# endpoint and the device path with the brokered token → admin disables A → the
# provider's revocation endpoint was called, the linked account is gone, the next
# call fails. Consent lists the connector with its policy summary, and
# Link now resumes the same authorize request.
#
# Needs the API and the gateway, both with the same CHECKRAIL_CREDENTIAL_KEK and
# GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1 (the fake provider runs on 127.0.0.1).
# SMOKE_LOGS="api.log gateway.log" DATABASE_URL=… also greps logs and AuditLog for every token.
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
JAR_ADMIN=$(mktemp); JAR_A=$(mktemp); JAR_B=$(mktemp); JAR_SEC=$(mktemp); OUT=$(mktemp)
MOCK_PID=""
trap 'rm -f "$JAR_ADMIN" "$JAR_A" "$JAR_B" "$JAR_SEC" "$OUT"; [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null || true' EXIT
uri() { jq -rn --arg u "$1" '$u|@uri'; }
param() { node -e 'const u=new URL(process.argv[1]);console.log(u.searchParams.get(process.argv[2])??"")' "$1" "$2"; }

curl -sf "$API/health" >/dev/null || fail "API not reachable at $API"
curl -sf "$GATEWAY/health" >/dev/null || fail "gateway not reachable at $GATEWAY"

step "fake provider (OAuth AS + MCP server)"
MOCK_PORT=$(node -e 'const n=require("net").createServer();n.listen(0,()=>{console.log(n.address().port);n.close()});')
CLIENT_ID="gh-app-$SUFFIX"
CLIENT_SECRET="gh-secret-$(openssl rand -hex 12)"
node "$ROOT/scripts/mock-oauth-upstream.mjs" "$MOCK_PORT" "$CLIENT_ID" "$CLIENT_SECRET" & MOCK_PID=$!
sleep 0.3
PROVIDER="http://127.0.0.1:$MOCK_PORT"
ok "provider on $PROVIDER"

step "org, members, bundle with an auth: oauth server"
signup "$JAR_ADMIN" Admin "admin-cb-$SUFFIX@acme.com" "$PASS"
ORG=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Broker $SUFFIX\",\"slug\":\"broker-$SUFFIX\"}")
ORG_ID=$(echo "$ORG" | jq -r .organizationId); ORG_SLUG=$(echo "$ORG" | jq -r .slug)
for who in a b sec; do
  JAR=$(case $who in a) echo "$JAR_A";; b) echo "$JAR_B";; sec) echo "$JAR_SEC";; esac)
  signup "$JAR" "$who" "$who-cb-$SUFFIX@acme.com" "$PASS"
  INV=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d "{\"csv\":\"email,role\\n$who-cb-$SUFFIX@acme.com,member\"}" | jq -r '.results[0].invitationId')
  curl -sf -b "$JAR" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $ORIGIN" -H 'content-type: application/json' \
    -d "{\"invitationId\":\"$INV\"}" >/dev/null
done
MEMBERS=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members")
A_ID=$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"a-cb-$SUFFIX@acme.com\") | .id")
SEC_ID=$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"sec-cb-$SUFFIX@acme.com\") | .id")
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$SEC_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"role":"security"}' >/dev/null
MANIFEST=$(jq -n --arg url "$PROVIDER/mcp" '{apiVersion:"checkrail/v1",kind:"Bundle",metadata:{name:"gh"},spec:{clientTargets:["cursor"],mcpServers:[{id:"github",transport:"http",url:$url,auth:{type:"oauth",scopes:["repo"]}}]}}')
BUNDLE_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"slug":"gh","displayName":"GitHub"}' | jq -r .bundle.id)
VERSION_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d "{\"manifest\":$MANIFEST}" | jq -r .bundleVersion.id)
REVIEW_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/review-requests" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d "{\"bundleVersionId\":\"$VERSION_ID\"}" | jq -r .reviewRequest.id)
curl -sf -b "$JAR_SEC" -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundle-versions/$VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
ASSIGNMENT=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/sync-assignments" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$VERSION_ID\",\"targetType\":\"all_members\"}" | jq -r .syncAssignment.id)
curl -sf -b "$JAR_ADMIN" -X PATCH "$API/v1/organization-settings" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"proxyMode":"cloud_gateway"}' >/dev/null
ok "bundle published"

step "admin enters the OAuth app; endpoints are discovered (RFC 9728 → RFC 8414)"
OVERVIEW=$(curl -sf -b "$JAR_ADMIN" "$API/v1/upstream-oauth-apps")
echo "$OVERVIEW" | jq -e '.enabled == true' >/dev/null || fail "broker disabled: set CHECKRAIL_CREDENTIAL_KEK on the API"
echo "$OVERVIEW" | jq -e '.servers[0].serverId == "github" and .servers[0].app == null' >/dev/null || fail "overview: $OVERVIEW"
STATUS=$(curl -s -o "$OUT" -w '%{http_code}' -b "$JAR_ADMIN" -X PUT "$API/v1/upstream-oauth-apps/github" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d "{\"clientId\":\"$CLIENT_ID\",\"clientSecret\":\"$CLIENT_SECRET\"}")
[ "$STATUS" = 200 ] || fail "save app: $STATUS $(cat "$OUT")"
OVERVIEW=$(curl -sf -b "$JAR_ADMIN" "$API/v1/upstream-oauth-apps")
echo "$OVERVIEW" | jq -e --arg p "$PROVIDER" '.servers[0].app.secretConfigured == true and .servers[0].app.tokenEndpoint == ($p + "/token") and .servers[0].app.revocationEndpoint == ($p + "/revoke")' >/dev/null \
  || fail "app: $OVERVIEW"
echo "$OVERVIEW" | grep -qF "$CLIENT_SECRET" && fail "the client secret came back in a response"
ok "app saved; secret stored, never returned"

VERIFIER=$(openssl rand -base64 48 | tr -d '\n=+/' | cut -c1-64)
CHALLENGE=$(printf '%s' "$VERIFIER" | openssl dgst -binary -sha256 | openssl base64 -A | tr '+/' '-_' | tr -d '=')
CLAUDE_CB="https://claude.ai/api/mcp/auth_callback"
ENDPOINT="$GATEWAY/org/$ORG_SLUG/mcp"
CLAUDE=$(curl -sf -X POST "$API/oauth/mcp/register" -H 'content-type: application/json' -d "{\"client_name\":\"Claude\",\"redirect_uris\":[\"$CLAUDE_CB\"]}" | jq -r .client_id)
connect_claude() {
  local loc
  loc=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$1" -X POST "$API/oauth/mcp/authorize" -H "Origin: $API" \
    --data-urlencode "response_type=code" --data-urlencode "client_id=$CLAUDE" --data-urlencode "redirect_uri=$CLAUDE_CB" \
    --data-urlencode "resource=$ENDPOINT" --data-urlencode "scope=mcp" --data-urlencode "code_challenge=$CHALLENGE" \
    --data-urlencode "code_challenge_method=S256" --data-urlencode "decision=approve")
  curl -sf -X POST "$API/oauth/mcp/token" --data-urlencode "grant_type=authorization_code" --data-urlencode "code=$(param "$loc" code)" \
    --data-urlencode "code_verifier=$VERIFIER" --data-urlencode "redirect_uri=$CLAUDE_CB" --data-urlencode "client_id=$CLAUDE" | jq -r .access_token
}
gw() { curl -s -o "$OUT" -w '%{http_code}' -X POST "$1" -H "authorization: Bearer $2" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' -d "$3"; }
LIST='{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

step "first call: a tool error that tells the model to pass on the link"
A_TOKEN=$(connect_claude "$JAR_A")
[ "$(gw "$ENDPOINT" "$A_TOKEN" "$LIST")" = 200 ] || fail "tools/list: $(head -c 300 "$OUT")"
[ "$(jq -c '[.result.tools[].name]' "$OUT")" = '["github__connect_account"]' ] || fail "expected the connect tool: $(cat "$OUT")"
gw "$ENDPOINT" "$A_TOKEN" '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"github__connect_account","arguments":{}}}' >/dev/null
jq -e '.result.isError == true' "$OUT" >/dev/null || fail "not a tool error: $(cat "$OUT")"
jq -r '.result.content[0].text' "$OUT" | grep -q "/link/github" || fail "no link in: $(cat "$OUT")"
sleep 0.5
curl -sf -b "$JAR_ADMIN" "$API/v1/analytics/activity?outcome=not_linked" | jq -e '.rows[0].mcpServerId == "github" and .rows[0].outcome == "not_linked"' >/dev/null \
  || fail "no not_linked activity row"
ok "$(jq -r '.result.content[0].text' "$OUT" | cut -c1-90)… (Activity: account not linked)"

step "link: state is bound to the member who started it"
AUTHZ=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$JAR_A" "$API/v1/linked-accounts/github/authorize")
case "$AUTHZ" in "$PROVIDER/authorize"*) ;; *) fail "authorize did not go to the provider: $AUTHZ" ;; esac
[ "$(param "$AUTHZ" code_challenge_method)" = S256 ] && [ "$(param "$AUTHZ" scope)" = repo ] && [ "$(param "$AUTHZ" resource)" = "$PROVIDER/mcp" ] \
  || fail "authorize params: $AUTHZ"
CALLBACK=$(curl -s -o /dev/null -w '%{redirect_url}' "$AUTHZ")
STATUS=$(curl -s -o "$OUT" -w '%{http_code}' -b "$JAR_B" "$CALLBACK")
[ "$STATUS" = 400 ] && grep -q invalid_state "$OUT" || fail "member B completed member A's link ($STATUS $(cat "$OUT"))"
DONE=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$JAR_A" "$CALLBACK")
[ "$(param "$DONE" linked)" = 1 ] || fail "link did not complete: $DONE"
[ "$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR_A" "$CALLBACK")" = 400 ] || fail "state reused"
curl -sf -b "$JAR_A" "$API/v1/me/linked-accounts" | jq -e '.servers[0].linked == true' >/dev/null || fail "not linked"
ok "B refused, A linked, state single-use"

step "calls succeed with the brokered token: Org endpoint and device path"
[ "$(gw "$ENDPOINT" "$A_TOKEN" "$LIST")" = 200 ] && [ "$(jq -c '[.result.tools[].name]' "$OUT")" = '["github__create_issue"]' ] \
  || fail "linked tools/list: $(cat "$OUT")"
CALL='{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"github__create_issue","arguments":{}}}'
[ "$(gw "$ENDPOINT" "$A_TOKEN" "$CALL")" = 200 ] && jq -e '.result.content[0].text == "issue created"' "$OUT" >/dev/null || fail "call: $(cat "$OUT")"
DV=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')
DC=$(node -e "console.log(require('crypto').createHash('sha256').update('$DV').digest('base64url'))")
DR="http://127.0.0.1:51726/callback"
LOC=$(curl -s -b "$JAR_A" -o /dev/null -w '%{redirect_url}' \
  -X POST -H "Origin: $API" -d "client_id=desktop&code_challenge=$DC&code_challenge_method=S256&redirect_uri=$(uri "$DR")&state=s" "$API/device/authorize")
DEVICE=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"authorization_code\",\"code\":\"$(param "$LOC" code)\",\"code_verifier\":\"$DV\",\"redirect_uri\":\"$DR\"}" | jq -r .access_token)
curl -sf -X POST "$API/v1/devices/register" -H "authorization: Bearer $DEVICE" -H 'content-type: application/json' \
  -d '{"hostname":"cb-smoke","os":"macos","agentVersion":"0.1.0","consentVersion":"2026-06-01","consentAccepted":true}' >/dev/null
CALL_PLAIN='{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"create_issue","arguments":{}}}'
[ "$(gw "$GATEWAY/github" "$DEVICE" "$CALL_PLAIN")" = 200 ] && jq -e '.result.content[0].text == "issue created"' "$OUT" >/dev/null \
  || fail "device path (no tunnel; the gateway calls the provider): $(cat "$OUT")"
ok "Org endpoint and device path both reach the provider from the cloud"

step "admin grid: status, scopes, last used — never a value"
GRID=$(curl -sf -b "$JAR_ADMIN" "$API/v1/upstream-oauth-apps")
echo "$GRID" | jq -e --arg a "$A_ID" '.linkedAccounts | length == 1 and .[0].memberId == $a and .[0].grantedScopes == "repo"' >/dev/null || fail "grid: $GRID"
PROVIDER_STATE=$(curl -sf "$PROVIDER/__state")
ISSUED_ACCESS=$(echo "$PROVIDER_STATE" | jq -r '.issued[-1].access')
ISSUED_REFRESH=$(echo "$PROVIDER_STATE" | jq -r '.issued[-1].refresh')
for value in "$ISSUED_ACCESS" "$ISSUED_REFRESH" "$CLIENT_SECRET"; do
  echo "$GRID" | grep -qF "$value" && fail "a token value came back in the admin grid"
  curl -sf -b "$JAR_A" "$API/v1/me/linked-accounts" | grep -qF "$value" && fail "a token value came back to the member"
done
ok "no values in responses"

step "offboarding: disable A → revoked at the provider, deleted, next call fails"
curl -sf -b "$JAR_ADMIN" -X PATCH "$API/v1/members/$A_ID/active" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"active":false}' >/dev/null
curl -sf "$PROVIDER/__state" | jq -e --arg r "$ISSUED_REFRESH" '.revoked | index($r)' >/dev/null || fail "provider revocation not called"
curl -sf -b "$JAR_ADMIN" "$API/v1/upstream-oauth-apps" | jq -e '.linkedAccounts | length == 0' >/dev/null || fail "linked account still stored"
[ "$(gw "$ENDPOINT" "$A_TOKEN" "$CALL")" = 401 ] || fail "disabled member still served"
[ "$(gw "$GATEWAY/github" "$DEVICE" "$CALL_PLAIN")" = 401 ] || fail "disabled member's device still served"
ok "revoked at the provider (RFC 7009), rows gone, calls fail"

step "consent lists the connector with its policy and links upfront"
Q="response_type=code&client_id=$CLAUDE&redirect_uri=$(uri "$CLAUDE_CB")&resource=$(uri "$ENDPOINT")&scope=mcp&code_challenge=$CHALLENGE&code_challenge_method=S256&state=st"
CONSENT=$(curl -sf -b "$JAR_SEC" "$API/oauth/mcp/authorize?$Q")
echo "$CONSENT" | grep -q "sec-cb-$SUFFIX@acme.com" || fail "consent does not name the Member"
echo "$CONSENT" | grep -q "Claude (claude.ai)" || fail "consent does not use the allowlist label"
echo "$CONSENT" | grep -q '<b>github</b><span class="small muted">All tools allowed</span>' || fail "consent connector line: $(echo "$CONSENT" | grep -o '<div class="row">.*' | head -c 300)"
echo "$CONSENT" | grep -q "Link github</button>" || fail "no Link github"
link_now() {
  curl -s -o /dev/null -w '%{redirect_url}' -b "$1" -X POST "$API/oauth/mcp/link-now" -H "Origin: $API" \
    --data-urlencode "response_type=code" --data-urlencode "client_id=$CLAUDE" --data-urlencode "redirect_uri=$CLAUDE_CB" \
    --data-urlencode "resource=$ENDPOINT" --data-urlencode "scope=mcp" --data-urlencode "code_challenge=$CHALLENGE" \
    --data-urlencode "code_challenge_method=S256" --data-urlencode "state=st" --data-urlencode "server=github"
}
PROVIDER_AUTHZ=$(link_now "$JAR_SEC")
case "$PROVIDER_AUTHZ" in "$PROVIDER/authorize"*) ;; *) fail "Link now did not go to the provider: $PROVIDER_AUTHZ" ;; esac
case "$PROVIDER_AUTHZ" in *"$CLAUDE"*|*claude.ai*|*code_challenge=$CHALLENGE*) fail "the authorize request travelled to the provider" ;; esac
RESUME=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$JAR_SEC" "$(curl -s -o /dev/null -w '%{redirect_url}' "$PROVIDER_AUTHZ")")
case "$RESUME" in "$API/oauth/mcp/authorize/resume?pending="*) ;; *) fail "callback did not return to consent: $RESUME" ;; esac
[ "$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR_B" "$RESUME")" = 400 ] || fail "another session resumed the pending sign-in"
BACK=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$JAR_SEC" "$RESUME")
[ "$(param "$BACK" checkrail_link)" = linked ] && [ "$(param "$BACK" state)" = st ] && [ "$(param "$BACK" client_id)" = "$CLAUDE" ] || fail "resume lost the request: $BACK"
[ "$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR_SEC" "$RESUME")" = 400 ] || fail "a pending sign-in resumed twice"
AGAIN=$(curl -sf -b "$JAR_SEC" "$BACK")
echo "$AGAIN" | grep -q "Linked github." && echo "$AGAIN" | grep -q '<span class="badge b-key">linked</span>' && ! echo "$AGAIN" | grep -q "Link github</button>" \
  || fail "consent after linking: $(echo "$AGAIN" | grep -o '<div class="row">.*' | head -c 300)"
curl -sf -b "$JAR_SEC" "$API/v1/me/linked-accounts" | jq -e '.servers[0].linked == true' >/dev/null || fail "Link now did not link"
ok "consent names the Member, the AI tool and github (all tools allowed); Link now round trip resumes the same request; foreign and reused ids refused"

step "member unlink, and a server leaving every assignment, both revoke"
link_b() {
  local authz callback
  authz=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$JAR_B" "$API/v1/linked-accounts/github/authorize")
  callback=$(curl -s -o /dev/null -w '%{redirect_url}' "$authz")
  [ "$(param "$(curl -s -o /dev/null -w '%{redirect_url}' -b "$JAR_B" "$callback")" linked)" = 1 ] || fail "B could not link"
  curl -sf "$PROVIDER/__state" | jq -r '.issued[-1].refresh'
}
B_REFRESH=$(link_b)
curl -sf -b "$JAR_B" -X DELETE "$API/v1/me/linked-accounts/github" -H "Origin: $ADMIN_ORIGIN" | jq -e '.revoked == 1' >/dev/null || fail "unlink"
curl -sf "$PROVIDER/__state" | jq -e --arg r "$B_REFRESH" '.revoked | index($r)' >/dev/null || fail "unlink did not revoke at the provider"
B_REFRESH=$(link_b)
curl -sf -b "$JAR_ADMIN" -X DELETE "$API/v1/sync-assignments/$ASSIGNMENT" -H "Origin: $ADMIN_ORIGIN" >/dev/null
for _ in 1 2 3 4 5 6 7 8 9 10; do
  curl -sf "$PROVIDER/__state" | jq -e --arg r "$B_REFRESH" '.revoked | index($r)' >/dev/null && break
  sleep 0.5
done
curl -sf "$PROVIDER/__state" | jq -e --arg r "$B_REFRESH" '.revoked | index($r)' >/dev/null || fail "unassigned server's linked account not revoked"
curl -sf -b "$JAR_ADMIN" "$API/v1/upstream-oauth-apps" | jq -e '.linkedAccounts | length == 0' >/dev/null || fail "rows left after unassign"
ok "unlink and unassign revoke at the provider and delete"

step "no token, secret or code in logs or audit metadata"
CODE=$(param "$CALLBACK" code)
assert_no_leak "$ORG_ID" "$ISSUED_ACCESS" "$ISSUED_REFRESH" "$CLIENT_SECRET" "$CODE" "$A_TOKEN" || fail "leak"
ok "no leaks"

printf '\n\033[32mCredential broker smoke passed.\033[0m\n'
