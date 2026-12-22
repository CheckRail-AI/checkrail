#!/usr/bin/env bash
# Connectors smoke (ADR-0022): a security admin adds a remote MCP server as
# a connector and grants it to a Team, with no Bundle. A Team member's hosted AI
# tool sees its tools through the Org endpoint; a Member outside the Team does
# not; removing the grant removes the tools on the next tools/list. "Test with
# your account" lists the tools before enabling. A Bundle can reference
# the connector, and publishing needs it enabled.
# Needs the API and the gateway (GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1 for the mock).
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
JAR_ADMIN=$(mktemp)
JAR_IN=$(mktemp)
JAR_OUT=$(mktemp)
OUT=$(mktemp)
MOCK_PID=""
trap 'rm -f "$JAR_ADMIN" "$JAR_IN" "$JAR_OUT" "$OUT"; [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null || true' EXIT
uri() { jq -rn --arg u "$1" '$u|@uri'; }
param() { node -e 'const u=new URL(process.argv[1]);console.log(u.searchParams.get(process.argv[2])??"")' "$1" "$2"; }
admin() { curl -s -o "$OUT" -w '%{http_code}' -b "$JAR_ADMIN" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' "$@"; }

curl -sf "$API/health" >/dev/null || fail "API not reachable at $API"
curl -sf "$GATEWAY/health" >/dev/null || fail "gateway not reachable at $GATEWAY"

step "org, a Platform team member and a member outside it"
signup "$JAR_ADMIN" Admin "admin-cn-$SUFFIX@acme.com" "$PASS"
ORG=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Connectors $SUFFIX\",\"slug\":\"conn-$SUFFIX\"}")
ORG_ID=$(echo "$ORG" | jq -r .organizationId)
ORG_SLUG=$(echo "$ORG" | jq -r .slug)
for who in in out; do
  jar=$([ "$who" = in ] && echo "$JAR_IN" || echo "$JAR_OUT")
  signup "$jar" "$who" "$who-cn-$SUFFIX@acme.com" "$PASS"
  INV=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d "{\"csv\":\"email,role\\n$who-cn-$SUFFIX@acme.com,member\"}" | jq -r '.results[0].invitationId')
  curl -sf -b "$jar" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $ORIGIN" \
    -H 'content-type: application/json' -d "{\"invitationId\":\"$INV\"}" >/dev/null
done
MEMBERS=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members")
IN_ID=$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"in-cn-$SUFFIX@acme.com\") | .id")
TEAM_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/teams" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"name":"Platform"}' | jq -r .team.id)
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/teams/$TEAM_ID/members" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d "{\"memberId\":\"$IN_ID\"}" >/dev/null
ok "org $ORG_SLUG, team $TEAM_ID"

step "connector: draft → frozen fields → enable → grant to Platform"
MOCK_URL="${MOCK_URL:-}"
if [ -z "$MOCK_URL" ]; then
  MOCK_PORT=$(node -e 'const n=require("net").createServer();n.listen(0,()=>{console.log(n.address().port);n.close()});')
  node "$ROOT/scripts/mock-http-mcp.mjs" "$MOCK_PORT" &
  MOCK_PID=$!
  sleep 0.3
  MOCK_URL="http://127.0.0.1:$MOCK_PORT/"
fi
[ "$(admin -X POST "$API/v1/connectors" -d "{\"slug\":\"mock\",\"name\":\"Mock\",\"url\":\"$MOCK_URL\"}")" = 201 ] || fail "create: $(cat "$OUT")"
jq -e '.connector.status == "draft"' "$OUT" >/dev/null || fail "not a draft: $(cat "$OUT")"
[ "$(admin -X POST "$API/v1/connectors" -d "{\"slug\":\"mock\",\"name\":\"Again\",\"url\":\"$MOCK_URL\"}")" = 409 ] || fail "duplicate slug accepted"
# Test the draft with your account before enabling it; the catalog becomes its silent baseline.
[ "$(admin -X POST "$API/v1/connectors/mock/test")" = 200 ] || fail "test: $(cat "$OUT")"
jq -e '.status == "ok" and ([.tools[].name] == ["echo"]) and .tools[0].unannotated == true' "$OUT" >/dev/null || fail "test result: $(cat "$OUT")"
curl -sf -b "$JAR_ADMIN" "$API/v1/mcp-servers/mock/tool-catalog" | jq -e '[.tools[].toolName] == ["echo"]' >/dev/null || fail "catalog not stored by the test"
[ "$(curl -sf -b "$JAR_ADMIN" "$API/v1/tool-catalog-changes?mcpServerId=mock" | jq '.changes | length')" = 0 ] || fail "a test raised a change"
# An oauth connector: sign-in setup first, then the tester's own linked account.
PROVIDER_PORT=$(node -e 'const n=require("net").createServer();n.listen(0,()=>{console.log(n.address().port);n.close()});')
PROVIDER_SECRET="gh-secret-$(openssl rand -hex 12)"
node "$ROOT/scripts/mock-oauth-upstream.mjs" "$PROVIDER_PORT" gh-app "$PROVIDER_SECRET" & PROVIDER_PID=$!
trap 'rm -f "$JAR_ADMIN" "$JAR_IN" "$JAR_OUT" "$OUT"; kill $MOCK_PID $PROVIDER_PID 2>/dev/null || true' EXIT
sleep 0.3
PROVIDER="http://127.0.0.1:$PROVIDER_PORT"
[ "$(admin -X POST "$API/v1/connectors" -d "{\"slug\":\"gh\",\"name\":\"GitHub\",\"url\":\"$PROVIDER/mcp\",\"auth\":{\"type\":\"oauth\",\"scopes\":[\"repo\"]}}")" = 201 ] || fail "oauth connector: $(cat "$OUT")"
jq -e '.connector.status == "needs_sign_in_setup"' "$OUT" >/dev/null || fail "oauth draft without an app: $(cat "$OUT")"
[ "$(admin -X POST "$API/v1/connectors/gh/test")" = 409 ] && jq -e '.error == "needs_sign_in_setup"' "$OUT" >/dev/null || fail "tested before sign-in setup: $(cat "$OUT")"
if [ "$(admin -X PUT "$API/v1/upstream-oauth-apps/gh" -d "{\"clientId\":\"gh-app\",\"clientSecret\":\"$PROVIDER_SECRET\"}")" = 200 ]; then
  [ "$(admin -X POST "$API/v1/connectors/gh/test")" = 200 ] || fail "oauth test: $(cat "$OUT")"
  jq -e '.status == "not_linked" and (.linkUrl | test("/link/gh$"))' "$OUT" >/dev/null || fail "unlinked tester: $(cat "$OUT")"
  # The tester links a draft connector nobody is granted yet, then the test runs as them.
  AUTHZ=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$JAR_ADMIN" "$API/v1/linked-accounts/gh/authorize")
  case "$AUTHZ" in "$PROVIDER/authorize"*) ;; *) fail "the tester could not start linking a draft connector: $AUTHZ" ;; esac
  DONE=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$JAR_ADMIN" "$(curl -s -o /dev/null -w '%{redirect_url}' "$AUTHZ")")
  [ "$(param "$DONE" linked)" = 1 ] || fail "tester link did not complete: $DONE"
  [ "$(admin -X POST "$API/v1/connectors/gh/test")" = 200 ] && jq -e '.status == "ok" and (.tools | length) > 0' "$OUT" >/dev/null \
    || fail "linked test: $(cat "$OUT")"
  grep -qF "upstream-access" "$OUT" && fail "a brokered token came back in the test result"
  ok "unlinked → link page; linked → the provider's tools, as the tester"
else
  ok "credential broker off (no CHECKRAIL_CREDENTIAL_KEK): oauth test steps skipped"
fi
ok "tested with your account: tools listed, baseline stored, no alert"
[ "$(admin -X POST "$API/v1/connectors/mock/enable")" = 200 ] || fail "enable: $(cat "$OUT")"
[ "$(admin -X PATCH "$API/v1/connectors/mock" -d '{"url":"https://elsewhere.example/mcp"}')" = 400 ] \
  && jq -e '.error == "connector_frozen"' "$OUT" >/dev/null || fail "an enabled connector's URL changed: $(cat "$OUT")"
[ "$(admin -X PATCH "$API/v1/connectors/mock" -d '{"name":"Mock server"}')" = 200 ] || fail "rename: $(cat "$OUT")"
[ "$(admin -X PUT "$API/v1/connectors/mock/access" -d "{\"allMembers\":false,\"teamIds\":[\"$TEAM_ID\"]}")" = 200 ] || fail "grant: $(cat "$OUT")"
ok "enabled, frozen, granted to Platform"

# token JAR → an Org endpoint access token for that Member (public DCR client, claude.ai callback)
VERIFIER=$(openssl rand -base64 48 | tr -d '\n=+/' | cut -c1-64)
CHALLENGE=$(printf '%s' "$VERIFIER" | openssl dgst -binary -sha256 | openssl base64 -A | tr '+/' '-_' | tr -d '=')
ENDPOINT="$GATEWAY/org/$ORG_SLUG/mcp"
REDIRECT="https://claude.ai/api/mcp/auth_callback"
CLIENT_ID=$(curl -sf -X POST "$API/oauth/mcp/register" -H 'content-type: application/json' \
  -d "{\"client_name\":\"smoke-connectors\",\"redirect_uris\":[\"$REDIRECT\"]}" | jq -r .client_id)
token() {
  local location
  location=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$1" -X POST "$API/oauth/mcp/authorize" -H "Origin: $API" \
    --data-urlencode "response_type=code" --data-urlencode "client_id=$CLIENT_ID" --data-urlencode "redirect_uri=$REDIRECT" \
    --data-urlencode "resource=$ENDPOINT" --data-urlencode "scope=mcp" --data-urlencode "code_challenge=$CHALLENGE" \
    --data-urlencode "code_challenge_method=S256" --data-urlencode "state=s" --data-urlencode "decision=approve")
  curl -sf -X POST "$API/oauth/mcp/token" --data-urlencode "grant_type=authorization_code" \
    --data-urlencode "code=$(param "$location" code)" --data-urlencode "code_verifier=$VERIFIER" \
    --data-urlencode "redirect_uri=$REDIRECT" --data-urlencode "client_id=$CLIENT_ID" --data-urlencode "resource=$ENDPOINT" | jq -r .access_token
}
tools() {
  local status
  status=$(curl -s -o "$OUT" -w '%{http_code}' -X POST "$ENDPOINT" -H "authorization: Bearer $1" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}')
  [ "$status" = 200 ] || fail "tools/list: HTTP $status $(head -c 300 "$OUT")"
  jq -c '[(.result.tools // [])[].name] | sort' "$OUT"
}

step "an editor submits; the inbox decides"
OUT_ID=$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"out-cn-$SUFFIX@acme.com\") | .id")
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$OUT_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"role":"editor"}' >/dev/null
editor() { curl -s -o "$OUT" -w '%{http_code}' -b "$JAR_OUT" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' "$@"; }
[ "$(editor -X POST "$API/v1/connectors" -d "{\"slug\":\"docs\",\"name\":\"Docs\",\"url\":\"$MOCK_URL\"}")" = 201 ] || fail "editor create: $(cat "$OUT")"
[ "$(editor -X POST "$API/v1/connectors/docs/enable")" = 403 ] || fail "an editor enabled a connector inline"
[ "$(editor -X POST "$API/v1/connectors/docs/submit")" = 201 ] || fail "submit: $(cat "$OUT")"
REVIEW=$(jq -r .reviewRequestId "$OUT")
curl -sf -b "$JAR_ADMIN" "$API/v1/review-requests?type=connector" | jq -e --arg id "$REVIEW" '.reviewRequests[] | select(.id == $id) | .connector.slug == "docs"' >/dev/null \
  || fail "not in the inbox"
curl -sf -b "$JAR_ADMIN" "$API/v1/review-requests/$REVIEW/risk-report" | jq -e '.riskReport.artifactType == "connector"' >/dev/null || fail "no connector risk report"
[ "$(admin -X POST "$API/v1/connectors/docs/enable")" = 409 ] || fail "inline enable skipped the inbox"
[ "$(admin -X POST "$API/v1/review-requests/$REVIEW/approve")" = 200 ] || fail "approve: $(cat "$OUT")"
curl -sf -b "$JAR_ADMIN" "$API/v1/connectors/docs" | jq -e '.connector.status == "enabled"' >/dev/null || fail "approval did not enable"
ok "editor: enable refused, submitted, approved in the inbox, enabled"

step "shared request headers: Basic auth reaches the upstream; an editor cannot move them"
KEYED_PORT=$(node -e 'const n=require("net").createServer();n.listen(0,()=>{console.log(n.address().port);n.close()});')
KEYED_AUTH="Basic $(printf 'smoke:pa55-%s' "$SUFFIX" | base64)"
MOCK_REQUIRE_AUTH="$KEYED_AUTH" node "$ROOT/scripts/mock-http-mcp.mjs" "$KEYED_PORT" & KEYED_PID=$!
trap 'rm -f "$JAR_ADMIN" "$JAR_IN" "$JAR_OUT" "$OUT"; kill $MOCK_PID $PROVIDER_PID $KEYED_PID 2>/dev/null || true' EXIT
sleep 0.3
[ "$(admin -X POST "$API/v1/connectors" -d "{\"slug\":\"keyed\",\"name\":\"Keyed\",\"url\":\"http://127.0.0.1:$KEYED_PORT/\",\"auth\":{\"type\":\"static_headers\"}}")" = 201 ] \
  || fail "static_headers connector: $(cat "$OUT")"
jq -e '.connector.status == "needs_sign_in_setup"' "$OUT" >/dev/null || fail "static_headers draft without headers: $(cat "$OUT")"
STATUS=$(admin -X PATCH "$API/v1/connectors/keyed/headers" -d "{\"headers\":{\"Authorization\":\"Basic d3Jvbmc6d3Jvbmc=\"}}")
if [ "$STATUS" = 200 ]; then
  [ "$(admin -X POST "$API/v1/connectors/keyed/test")" = 200 ] && jq -e '.status == "error" and .code == "upstream_unauthorized"' "$OUT" >/dev/null \
    || fail "a wrong credential did not read as refused: $(cat "$OUT")"
  [ "$(admin -X PATCH "$API/v1/connectors/keyed/headers" -d "{\"headers\":{\"Authorization\":\"$KEYED_AUTH\"}}")" = 200 ] || fail "headers: $(cat "$OUT")"
  grep -qF "$KEYED_AUTH" "$OUT" && fail "a header value came back from the API"
  [ "$(admin -X POST "$API/v1/connectors/keyed/test")" = 200 ] && jq -e '.status == "ok" and ([.tools[].name] == ["echo"])' "$OUT" >/dev/null \
    || fail "test with shared headers: $(cat "$OUT")"
  # One header at a time: adding another keeps Authorization; removing it leaves the rest.
  [ "$(admin -X PATCH "$API/v1/connectors/keyed/headers" -d '{"headers":{"X-Team":"t1"}}')" = 200 ] \
    && jq -e '.headerNames == ["Authorization","X-Team"]' "$OUT" >/dev/null || fail "add header: $(cat "$OUT")"
  [ "$(admin -X POST "$API/v1/connectors/keyed/test")" = 200 ] && jq -e '.status == "ok"' "$OUT" >/dev/null || fail "Authorization lost on add: $(cat "$OUT")"
  [ "$(admin -X PATCH "$API/v1/connectors/keyed/headers" -d '{"remove":["x-team"]}')" = 200 ] \
    && jq -e '.headerNames == ["Authorization"]' "$OUT" >/dev/null || fail "remove header: $(cat "$OUT")"
  [ "$(editor -X PATCH "$API/v1/connectors/keyed" -d '{"url":"https://elsewhere.example/mcp"}')" = 403 ] || fail "an editor pointed stored headers at another host: $(cat "$OUT")"
  ok "wrong credential → refused; right one → tools; header value never returned; editor cannot move it"
elif [ "$STATUS" = 503 ]; then
  ok "credential broker off (no CHECKRAIL_CREDENTIAL_KEK): shared header steps skipped"
else
  fail "headers: HTTP $STATUS $(cat "$OUT")"
fi

step "the Platform member's AI tool sees the connector; the other member's does not"
IN_TOKEN=$(token "$JAR_IN")
OUT_TOKEN=$(token "$JAR_OUT")
[ "$(tools "$IN_TOKEN")" = '["mock__echo"]' ] || fail "Platform member: $(tools "$IN_TOKEN")"
[ "$(tools "$OUT_TOKEN")" = '[]' ] || fail "outside member: $(tools "$OUT_TOKEN")"
ok "granted by team, without any Bundle"

step "removing the grant removes the tools on the next tools/list"
[ "$(admin -X PUT "$API/v1/connectors/mock/access" -d '{"allMembers":false,"teamIds":[]}')" = 200 ] || fail "ungrant: $(cat "$OUT")"
[ "$(tools "$IN_TOKEN")" = '[]' ] || fail "still listed after the grant was removed: $(tools "$IN_TOKEN")"
ok "gone"

step "a Bundle references the connector; disabling it blocks publish and drops it from sync"
MANIFEST='{"apiVersion":"checkrail/v1","kind":"Bundle","metadata":{"name":"refs"},"spec":{"clientTargets":["cursor"],"mcpServers":[{"connectorRef":"mock"}]}}'
BUNDLE_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"slug":"refs","displayName":"Refs"}' | jq -r .bundle.id)
VERSION_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"manifest\":$MANIFEST}" | jq -r .bundleVersion.id)
[ -n "$VERSION_ID" ] && [ "$VERSION_ID" != null ] || fail "a draft referencing an enabled connector was refused"
INLINE='{"apiVersion":"checkrail/v1","kind":"Bundle","metadata":{"name":"refs"},"spec":{"clientTargets":["cursor"],"mcpServers":[{"id":"mock","transport":"http","url":"https://other.example/mcp"}]}}'
STATUS=$(curl -s -o "$OUT" -w '%{http_code}' -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d "{\"manifest\":$INLINE}")
[ "$STATUS" = 422 ] && jq -e '[.issues[].code] | index("connector_slug_taken")' "$OUT" >/dev/null || fail "inline server under a connector slug accepted: $STATUS $(cat "$OUT")"
[ "$(admin -X POST "$API/v1/connectors/mock/disable")" = 200 ] || fail "disable: $(cat "$OUT")"
STATUS=$(curl -s -o "$OUT" -w '%{http_code}' -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d "{\"manifest\":$MANIFEST}")
[ "$STATUS" = 422 ] && jq -e '[.issues[].code] | index("connector_not_enabled")' "$OUT" >/dev/null || fail "a reference to a disabled connector was accepted: $STATUS $(cat "$OUT")"
[ "$(admin -X POST "$API/v1/connectors/mock/enable")" = 409 ] || fail "a disabled connector came back"
[ "$(admin -X PUT "$API/v1/connectors/mock/access" -d '{"allMembers":true,"teamIds":[]}')" = 200 ] || fail "grant all: $(cat "$OUT")"
[ "$(tools "$OUT_TOKEN")" = '[]' ] || fail "a disabled connector is still served: $(tools "$OUT_TOKEN")"
ok "connectorRef validated against the connector's status"

printf '\n\033[32mConnectors smoke passed.\033[0m\n'
