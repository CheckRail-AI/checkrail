#!/usr/bin/env bash
# Skills over MCP smoke (ADR-0032): publish and assign a SkillPack, see nothing on the
# Org endpoint while the setting is off, turn it on, list and read the skill as a hosted
# AI tool (protocol methods and fallback tools), then unassign it and get an error.
# Needs the API and the gateway.
#
# CONFORMANCE=1 also runs the official MCP Skills scenarios (downloads the pinned
# @modelcontextprotocol/conformance with npx).
set -euo pipefail

API="${API:-http://localhost:3001}"
ORIGIN="${ORIGIN:-$API}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
GATEWAY="${GATEWAY:-http://localhost:3002}"
curl() { command curl --max-time 30 "$@"; }

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/smoke-lib.sh
. "$ROOT/scripts/smoke-lib.sh"
SUFFIX=$(date +%s)
JAR=$(mktemp)
OUT=$(mktemp)
ZIP=$(mktemp -u).zip
PROXY_PID=""
trap 'rm -f "$JAR" "$OUT" "$ZIP"; [ -n "$PROXY_PID" ] && kill "$PROXY_PID" 2>/dev/null || true' EXIT
param() { node -e 'const u=new URL(process.argv[1]);console.log(u.searchParams.get(process.argv[2])??"")' "$1" "$2"; }
admin() { curl -s -o "$OUT" -w '%{http_code}' -b "$JAR" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' "$@"; }
# expect <status> <what> <curl args…>
expect() {
  local want="$1" what="$2" got
  shift 2
  got=$(admin "$@")
  [ "$got" = "$want" ] || fail "$what: HTTP $got $(head -c 300 "$OUT")"
}

curl -sf "$API/health" >/dev/null || fail "API not reachable at $API"
curl -sf "$GATEWAY/health" >/dev/null || fail "gateway not reachable at $GATEWAY"

step "org, and demo-pack published and assigned to everyone"
signup "$JAR" Admin "admin-som-$SUFFIX@acme.com" "Sup3rSecret!Pass"
expect 201 "org" -X POST "$API/v1/signup/organization" -d "{\"name\":\"Skills $SUFFIX\",\"slug\":\"som-$SUFFIX\"}"
ORG_SLUG=$(jq -r .slug "$OUT")
(cd "$ROOT/fixtures/skill-packs/demo-pack" && zip -r -q "$ZIP" .)
expect 201 "pack" -X POST "$API/v1/skill-packs" -d '{"slug":"demo-pack","displayName":"Demo pack"}'
PACK_ID=$(jq -r .skillPack.id "$OUT")
VERSION_ID=$(curl -sf -b "$JAR" -X POST "$API/v1/skill-packs/$PACK_ID/versions/upload" -H "Origin: $ADMIN_ORIGIN" -F "file=@$ZIP" | jq -r .skillPackVersion.id)
approve() { expect 200 "approve" -X POST "$API/v1/review-requests/$1/approve" -d '{"note":"Solo reviewer: smoke test."}'; }
expect 201 "submit pack" -X POST "$API/v1/skill-pack-versions/$VERSION_ID/submit-review"
approve "$(jq -r .reviewRequest.id "$OUT")"
expect 200 "publish pack" -X POST "$API/v1/skill-pack-versions/$VERSION_ID/publish"
curl -sf -b "$JAR" "$API/v1/skill-pack-versions/$VERSION_ID" | jq -e '.notAvailableOverMcp == null' >/dev/null || fail "demo-pack should be available over MCP"
expect 201 "bundle" -X POST "$API/v1/bundles" -d '{"slug":"skills","displayName":"Skills"}'
BUNDLE_ID=$(jq -r .bundle.id "$OUT")
expect 201 "bundle version" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -d '{"manifest":{"apiVersion":"checkrail/v1","kind":"Bundle","metadata":{"name":"skills"},"spec":{"clientTargets":["cursor"],"mcpServers":[],"skillPackRefs":[{"skillPackId":"demo-pack","version":1}]}}}'
BV_ID=$(jq -r .bundleVersion.id "$OUT")
expect 201 "submit bundle" -X POST "$API/v1/review-requests" -d "{\"bundleVersionId\":\"$BV_ID\"}"
approve "$(jq -r .reviewRequest.id "$OUT")"
expect 200 "publish bundle" -X POST "$API/v1/bundle-versions/$BV_ID/publish"
expect 201 "assign" -X POST "$API/v1/sync-assignments" -d "{\"bundleVersionId\":\"$BV_ID\",\"targetType\":\"all_members\"}"
ASSIGNMENT_ID=$(jq -r '(.syncAssignment // .assignment).id' "$OUT")
ok "org $ORG_SLUG, demo-pack v1"

step "a hosted AI tool signs in"
VERIFIER=$(openssl rand -base64 48 | tr -d '\n=+/' | cut -c1-64)
CHALLENGE=$(printf '%s' "$VERIFIER" | openssl dgst -binary -sha256 | openssl base64 -A | tr '+/' '-_' | tr -d '=')
ENDPOINT="$GATEWAY/org/$ORG_SLUG/mcp"
REDIRECT="https://claude.ai/api/mcp/auth_callback"
CLIENT_ID=$(curl -sf -X POST "$API/oauth/mcp/register" -H 'content-type: application/json' \
  -d "{\"client_name\":\"smoke-skills\",\"redirect_uris\":[\"$REDIRECT\"]}" | jq -r .client_id)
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
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'mcp-protocol-version: 2025-11-25' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}")
  [ "$status" = 200 ] || fail "$1: HTTP $status $(head -c 300 "$OUT")"
}
check() { jq -e "$2" "$OUT" >/dev/null || fail "$1: $(head -c 400 "$OUT")"; }
skill_tools() { rpc tools/list '{}'; jq -c '[(.result.tools // [])[].name | select(. == "list_skills" or . == "read_skill")]' "$OUT"; }
ok "token for $ENDPOINT"

step "off by default: no skills, no skill tools"
rpc skills/list '{}'; check "skills/list while off" '.error.code == -32601'
[ "$(skill_tools)" = '[]' ] || fail "skill tools listed while off"
ok "method not found"

step "turned on: listed and read, through the protocol and the fallback tools"
expect 200 "switch on" -X PATCH "$API/v1/organization-settings" -d '{"skillsOverMcpEnabled":true}'
URI="skill://packs/demo-pack/demo-pack/SKILL.md"
rpc skills/list '{}'; check "skills/list" "[.result.skills[].uri] == [\"$URI\"]"
DIGEST=$(jq -r ".result.skills[0].resources[] | select(.uri == \"$URI\") | .digest" "$OUT")
rpc resources/read "{\"uri\":\"$URI\"}"; check "read SKILL.md" '.result.contents[0].text | contains("# Demo pack")'
[ "sha256:$(jq -j '.result.contents[0].text' "$OUT" | openssl dgst -sha256 -r | cut -d' ' -f1)" = "$DIGEST" ] || fail "SKILL.md does not match its listed digest"
[ "$(skill_tools)" = '["list_skills","read_skill"]' ] || fail "fallback tools missing: $(skill_tools)"
rpc tools/call '{"name":"list_skills","arguments":{}}'; check "list_skills" "(.result.content[0].text | fromjson | [.[].uri]) == [\"$URI\"]"
rpc tools/call '{"name":"read_skill","arguments":{"uri":"skill://packs/demo-pack/demo-pack/templates/example.md"}}'
check "read_skill" '.result.isError != true and .result.content[0].text == "SkillPack demo-pack v1, templates/example.md"'
sleep 0.5
curl -sf -b "$JAR" "$API/v1/analytics/activity" | jq -e '[.rows[] | select(.mcpServerId == "skillpacks" and .toolName == "demo-pack@v1")] | length == 2' >/dev/null \
  || fail "reads not in Activity: $(curl -s -b "$JAR" "$API/v1/analytics/activity" | head -c 400)"
ok "same skill both ways, digest matches, two reads in Activity"

if [ "${CONFORMANCE:-}" = 1 ]; then
  step "official MCP Skills conformance scenarios"
  PORT=$(node -e 'const n=require("net").createServer();n.listen(0,()=>{console.log(n.address().port);n.close()});')
  # The suite cannot send a token, so a local relay adds it.
  TOKEN="$TOKEN" ENDPOINT="$ENDPOINT" PORT="$PORT" node -e '
    require("http").createServer(async (req, res) => {
      const body = []; for await (const c of req) body.push(c)
      const { host, connection, "content-length": _, ...headers } = req.headers
      const r = await fetch(process.env.ENDPOINT, { method: req.method, headers: { ...headers, authorization: "Bearer " + process.env.TOKEN }, body: body.length ? Buffer.concat(body) : undefined })
      const out = Buffer.from(await r.arrayBuffer())
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" }).end(out)
    }).listen(process.env.PORT, "127.0.0.1")' & PROXY_PID=$!
  sleep 0.3
  # sep-2640-skills-directory needs directoryRead, which this endpoint does not declare.
  for scenario in sep-2640-skills-enumeration sep-2640-skills-manifest; do
    npx -y @modelcontextprotocol/conformance@0.2.0 server --url "http://127.0.0.1:$PORT/" --scenario "$scenario" >"$OUT" 2>&1 || { cat "$OUT"; fail "conformance $scenario"; }
    # A scenario that does not apply exits 0 too.
    if grep -q SKIPPED "$OUT"; then cat "$OUT"; fail "conformance $scenario did not run"; fi
    grep -iE "passed|failed|warning" "$OUT" || true
  done
  ok "enumeration and manifest"
fi

step "unassigned: gone on the next request, with the same error as an address that never existed"
expect 200 "unassign" -X DELETE "$API/v1/sync-assignments/$ASSIGNMENT_ID"
rpc skills/list '{}'; check "skills/list after unassign" '.result.skills == []'
rpc resources/read "{\"uri\":\"$URI\"}"; check "read after unassign" '.error.code == -32602'
rpc resources/read '{"uri":"skill://packs/none/none/SKILL.md"}'; check "unknown address" '.error.code == -32602'
[ "$(skill_tools)" = '[]' ] || fail "skill tools still listed with nothing to read"
ok "nothing left to read"

printf '\n\033[32mSkills over MCP smoke passed.\033[0m\n'
