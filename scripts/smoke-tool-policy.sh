#!/usr/bin/env bash
# Tool policy smoke (ADR-0021): security denies a connector's tool for
# everyone. A hosted AI tool on the Org endpoint no longer sees it, a direct
# tools/call gets "Blocked by your organization's tool policy", and Activity
# counts it as denied. A Team exception gives it back to that Team; presets
# write ordinary rules; "Check a call" agrees with what the gateway did.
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
JAR=$(mktemp)
OUT=$(mktemp)
MOCK_PID=""
trap 'rm -f "$JAR" "$OUT"; [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null || true' EXIT
param() { node -e 'const u=new URL(process.argv[1]);console.log(u.searchParams.get(process.argv[2])??"")' "$1" "$2"; }
admin() { curl -s -o "$OUT" -w '%{http_code}' -b "$JAR" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' "$@"; }

curl -sf "$API/health" >/dev/null || fail "API not reachable at $API"
curl -sf "$GATEWAY/health" >/dev/null || fail "gateway not reachable at $GATEWAY"

step "org and an enabled connector granted to everyone"
signup "$JAR" Admin "admin-tp-$SUFFIX@acme.com" "$PASS"
ORG=$(curl -sf -b "$JAR" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Policy $SUFFIX\",\"slug\":\"tp-$SUFFIX\"}")
ORG_SLUG=$(echo "$ORG" | jq -r .slug)
MOCK_PORT=$(node -e 'const n=require("net").createServer();n.listen(0,()=>{console.log(n.address().port);n.close()});')
node "$ROOT/scripts/mock-http-mcp.mjs" "$MOCK_PORT" & MOCK_PID=$!
sleep 0.3
[ "$(admin -X POST "$API/v1/connectors" -d "{\"slug\":\"mock\",\"name\":\"Mock\",\"url\":\"http://127.0.0.1:$MOCK_PORT/\"}")" = 201 ] || fail "create: $(cat "$OUT")"
[ "$(admin -X POST "$API/v1/connectors/mock/enable")" = 200 ] || fail "enable: $(cat "$OUT")"
[ "$(admin -X PUT "$API/v1/connectors/mock/access" -d '{"allMembers":true,"teamIds":[]}')" = 200 ] || fail "grant: $(cat "$OUT")"
ME=$(curl -sf -b "$JAR" "$API/v1/members" | jq -r ".members[] | select(.email==\"admin-tp-$SUFFIX@acme.com\") | .id")
ok "org $ORG_SLUG, connector mock"

VERIFIER=$(openssl rand -base64 48 | tr -d '\n=+/' | cut -c1-64)
CHALLENGE=$(printf '%s' "$VERIFIER" | openssl dgst -binary -sha256 | openssl base64 -A | tr '+/' '-_' | tr -d '=')
ENDPOINT="$GATEWAY/org/$ORG_SLUG/mcp"
REDIRECT="https://claude.ai/api/mcp/auth_callback"
CLIENT_ID=$(curl -sf -X POST "$API/oauth/mcp/register" -H 'content-type: application/json' \
  -d "{\"client_name\":\"smoke-tool-policy\",\"redirect_uris\":[\"$REDIRECT\"]}" | jq -r .client_id)
LOCATION=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$JAR" -X POST "$API/oauth/mcp/authorize" -H "Origin: $API" \
  --data-urlencode "response_type=code" --data-urlencode "client_id=$CLIENT_ID" --data-urlencode "redirect_uri=$REDIRECT" \
  --data-urlencode "resource=$ENDPOINT" --data-urlencode "scope=mcp" --data-urlencode "code_challenge=$CHALLENGE" \
  --data-urlencode "code_challenge_method=S256" --data-urlencode "state=s" --data-urlencode "decision=approve")
TOKEN=$(curl -sf -X POST "$API/oauth/mcp/token" --data-urlencode "grant_type=authorization_code" \
  --data-urlencode "code=$(param "$LOCATION" code)" --data-urlencode "code_verifier=$VERIFIER" \
  --data-urlencode "redirect_uri=$REDIRECT" --data-urlencode "client_id=$CLIENT_ID" --data-urlencode "resource=$ENDPOINT" | jq -r .access_token)
[ -n "$TOKEN" ] && [ "$TOKEN" != null ] || fail "no Org endpoint token"
rpc() {
  local status
  status=$(curl -s -o "$OUT" -w '%{http_code}' -X POST "$ENDPOINT" -H "authorization: Bearer $TOKEN" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}")
  [ "$status" = 200 ] || fail "$1: HTTP $status $(head -c 300 "$OUT")"
}
tools() { rpc tools/list '{}'; jq -c '[(.result.tools // [])[].name] | sort' "$OUT"; }
[ "$(tools)" = '["mock__echo"]' ] || fail "before policy: $(tools)"
ok "no rules: every tool is listed (today's behaviour)"

step "deny echo for everyone: hidden, refused, counted"
[ "$(admin -X POST "$API/v1/tool-policy/rules" -d '{"mcpServerId":"mock","selectorKind":"name","toolName":"echo","subjectKind":"all_members","effect":"deny"}')" = 201 ] \
  || fail "rule: $(cat "$OUT")"
DENY_ID=$(jq -r .rule.id "$OUT")
[ "$(admin -X POST "$API/v1/tool-policy/rules" -H 'Origin: https://evil.example' -d '{"mcpServerId":"mock","selectorKind":"any","subjectKind":"all_members","effect":"allow"}')" = 403 ] \
  || fail "a rule was written from an untrusted Origin"
[ "$(tools)" = '[]' ] || fail "denied tool still listed: $(tools)"
rpc tools/call '{"name":"mock__echo","arguments":{"text":"hi"}}'
jq -e '.result.isError == true and .result.content[0].text == "Blocked by your organization'"'"'s tool policy"' "$OUT" >/dev/null \
  || fail "direct call not refused: $(cat "$OUT")"
sleep 0.5
curl -sf -b "$JAR" "$API/v1/analytics/usage/summary" | jq -e '.deniedCount >= 1 and .errorRate == 0' >/dev/null \
  || fail "denied not counted: $(curl -s -b "$JAR" "$API/v1/analytics/usage/summary" | head -c 400)"
[ "$(admin -X POST "$API/v1/tool-policy/check" -d "{\"mcpServerId\":\"mock\",\"toolName\":\"echo\",\"memberId\":\"$ME\"}")" = 200 ] || fail "check: $(cat "$OUT")"
jq -e --arg id "$DENY_ID" '.effect == "deny" and .rule.id == $id and .tool.inCatalog == true' "$OUT" >/dev/null || fail "check disagrees: $(cat "$OUT")"
curl -sf -b "$JAR" "$API/v1/analytics/activity?outcome=denied" | jq -e '.rows[0].outcome == "denied" and .rows[0].toolName == "echo" and .rows[0].mcpServerId == "mock"' >/dev/null \
  || fail "activity row: $(curl -s -b "$JAR" "$API/v1/analytics/activity?outcome=denied" | head -c 300)"
curl -sf -b "$JAR" "$API/v1/home" | jq -e '.totals.denied >= 1 and ([.connectors[] | select(.slug == "mock" and .denied >= 1)] | length == 1)' >/dev/null || fail "home counts"
curl -sf -b "$JAR" "$API/v1/me/access" | jq -e '[.connectors[] | select(.slug == "mock") | .summary] == ["No tools allowed"]' >/dev/null \
  || fail "my access summary: $(curl -s -b "$JAR" "$API/v1/me/access" | head -c 300)"
ok "hidden from tools/list, refused on call, denied in Activity and on Home, check names the rule, My access says so"

step "the design's views: Activity tabs, audit log, connector list, risk report, Get started, rule reasons"
curl -sf -b "$JAR" "$API/v1/analytics/activity/views?preset=1d" \
  | jq -e '.tiles.denied >= 1 and ([.byTool[] | select(.mcpServerId == "mock" and .toolName == "echo" and .denied >= 1)] | length == 1) and (.byMember | length) >= 1' >/dev/null \
  || fail "activity views: $(curl -s -b "$JAR" "$API/v1/analytics/activity/views?preset=1d" | head -c 400)"
curl -sf -b "$JAR" "$API/v1/analytics/audit?preset=1d" | jq -e '[.entries[] | select(.action == "tool_policy.rule_set")] | length >= 1' >/dev/null \
  || fail "audit trail: $(curl -s -b "$JAR" "$API/v1/analytics/audit?preset=1d" | head -c 300)"
curl -sf -b "$JAR" "$API/v1/connectors" | jq -e '[.connectors[] | select(.slug == "mock") | .policy == "Custom rules" and .calls7d >= 1] == [true]' >/dev/null \
  || fail "connector list stats: $(curl -s -b "$JAR" "$API/v1/connectors" | head -c 300)"
curl -sf -b "$JAR" "$API/v1/connectors/mock/risk-report" | jq -e '.report.findings | length >= 1' >/dev/null || fail "risk report preview"
curl -sf -b "$JAR" "$API/v1/me/onboarding" | jq -e '.steps.connector.done == true and (.steps | keys | sort) == ["aitool","connector","firstcall","sso","team"]' >/dev/null \
  || fail "onboarding: $(curl -s -b "$JAR" "$API/v1/me/onboarding" | head -c 300)"
[ "$(admin -X PATCH "$API/v1/tool-policy/rules/$DENY_ID" -d '{"reason":"echo leaks what you type"}')" = 200 ] && jq -e '.rule.reason == "echo leaks what you type"' "$OUT" >/dev/null \
  || fail "rule reason: $(cat "$OUT")"
ok "views count the denial, the audit log has the rule, the list says Custom rules, Get started has five steps, rules keep a reason"

step "a Team exception gives it back to that Team"
TEAM_ID=$(curl -sf -b "$JAR" -X POST "$API/v1/teams" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{"name":"Support"}' | jq -r .team.id)
curl -sf -b "$JAR" -X POST "$API/v1/teams/$TEAM_ID/members" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d "{\"memberId\":\"$ME\"}" >/dev/null
[ "$(admin -X POST "$API/v1/tool-policy/rules" -d "{\"mcpServerId\":\"mock\",\"selectorKind\":\"name\",\"toolName\":\"echo\",\"subjectKind\":\"team\",\"subjectId\":\"$TEAM_ID\",\"effect\":\"allow\"}")" = 201 ] \
  || fail "team rule: $(cat "$OUT")"
[ "$(tools)" = '["mock__echo"]' ] || fail "Team exception not applied: $(tools)"
[ "$(admin -X POST "$API/v1/tool-policy/check" -d "{\"mcpServerId\":\"mock\",\"toolName\":\"echo\",\"teamId\":\"$TEAM_ID\"}")" = 200 ] \
  && jq -e '.effect == "allow" and .rule.subjectKind == "team"' "$OUT" >/dev/null || fail "check for the Team: $(cat "$OUT")"
curl -sf -b "$JAR" "$API/v1/tool-policy/subjects" | jq -e --arg t "$TEAM_ID" '([.teams[].id] | index($t)) != null and (.members | length) >= 1' >/dev/null \
  || fail "policy subjects"
ok "Support sees echo again; check agrees; Support is offered as a subject"

step "presets write ordinary rules"
[ "$(admin -X POST "$API/v1/tool-policy/presets" -d '{"mcpServerId":"mock","preset":"read_only"}')" = 200 ] || fail "preset: $(cat "$OUT")"
curl -sf -b "$JAR" "$API/v1/tool-policy/rules?mcpServerId=mock" \
  | jq -e '[.rules[] | select(.subjectKind == "all_members" and .selectorKind != "name") | [.selectorKind, .effect]] | sort == [["any","deny"],["readOnly","allow"]]' >/dev/null \
  || fail "read_only rules: $(curl -s -b "$JAR" "$API/v1/tool-policy/rules?mcpServerId=mock")"
[ "$(admin -X POST "$API/v1/tool-policy/presets" -d '{"mcpServerId":"mock","preset":"everything"}')" = 200 ] || fail "everything: $(cat "$OUT")"
[ "$(admin -X DELETE "$API/v1/tool-policy/rules/$DENY_ID")" = 200 ] || fail "delete: $(cat "$OUT")"
[ "$(admin -X PATCH "$API/v1/tool-policy/rules/$DENY_ID" -d '{"effect":"allow"}')" = 404 ] || fail "patched a deleted rule"
[ "$(tools)" = '["mock__echo"]' ] || fail "after clearing: $(tools)"
ok "read_only = deny * + allow readOnly; everything clears them; name rules stay until deleted"

printf '\n\033[32mTool policy smoke passed.\033[0m\n'
