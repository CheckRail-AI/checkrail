#!/usr/bin/env bash
# Task 14 smoke: CheckRail MCP Server end to end on a fresh org.
# New org (seeded) → DCR → PKCE authorize → token → tools/list (write boundary)
# → read tool → create_bundle_draft + submit_for_review (legacy confirmToken)
# → triage over MCP (queue, risk report, catalog search, prompts) → agent audit rows → solo-reviewer approval → publish seeded CheckRail Admins.
set -euo pipefail

API="${API:-http://localhost:3001}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
# Better Auth checks Origin against ADMIN_ORIGIN; locally the API origin is trusted too.
ORIGIN="${ORIGIN:-$API}"
curl() { command curl --max-time 30 "$@"; }

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

SUFFIX=$(date +%s)
PASS="Sup3rSecret!Pass"
REDIRECT="http://127.0.0.1:49999/callback"
JAR=$(mktemp)
trap 'rm -f "$JAR"' EXIT

curl -sf "$API/health" >/dev/null || fail "API not reachable at $API"

step "fresh org (seeds CheckRail Admins at creation)"
curl -sf -c "$JAR" -X POST "$API/api/auth/sign-up/email" -H "Origin: $ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Solo Admin\",\"email\":\"admin14-$SUFFIX@acme.com\",\"password\":\"$PASS\"}" >/dev/null
ORG_ID=$(curl -sf -b "$JAR" -c "$JAR" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Task14 $SUFFIX\",\"slug\":\"task14-$SUFFIX\"}" | jq -r .organizationId)
ONBOARDING=$(curl -sf -b "$JAR" "$API/v1/me/onboarding")
[ "$(echo "$ONBOARDING" | jq -r .checkrailAdmins.status)" = approved ] || fail "CheckRail Admins not seeded as approved: $ONBOARDING"
[ "$(echo "$ONBOARDING" | jq -r .soloReviewer)" = true ] || fail "expected a solo reviewer"
SEEDED_VERSION=$(echo "$ONBOARDING" | jq -r .checkrailAdmins.bundleVersionId)
ok "org $ORG_ID seeded; solo reviewer"

step "protected-resource metadata + 401 challenge"
curl -sf "$API/.well-known/oauth-protected-resource/v1/mcp" | jq -e ".resource == \"$API/v1/mcp\"" >/dev/null || fail "PRM resource"
curl -si -X POST "$API/v1/mcp" -d '{}' | grep -qi 'www-authenticate: Bearer resource_metadata=' || fail "no 401 challenge"
ok "discovery"

step "DCR → PKCE authorize → token"
CLIENT_ID=$(curl -sf -X POST "$API/oauth/mcp/register" -H 'content-type: application/json' \
  -d "{\"client_name\":\"smoke-mcp-server\",\"redirect_uris\":[\"$REDIRECT\"]}" | jq -r .client_id)
VERIFIER=$(openssl rand -base64 48 | tr -d '\n=+/' | cut -c1-64)
CHALLENGE=$(printf '%s' "$VERIFIER" | openssl dgst -binary -sha256 | openssl base64 -A | tr '+/' '-_' | tr -d '=')
AUTHZ="response_type=code&client_id=$CLIENT_ID&redirect_uri=$(jq -rn --arg u "$REDIRECT" '$u|@uri')&resource=$(jq -rn --arg u "$API/v1/mcp" '$u|@uri')&code_challenge=$CHALLENGE&code_challenge_method=S256"
CONSENT=$(curl -sf -b "$JAR" "$API/oauth/mcp/authorize?$AUTHZ")
echo "$CONSENT" | grep -q 'checkrail:author' || fail "consent does not list checkrail:author"
SCOPE=$(echo "$CONSENT" | sed -n 's/.*name="scope" value="\([^"]*\)".*/\1/p')
LOCATION=$(curl -s -o /dev/null -w '%{redirect_url}' -b "$JAR" -X POST "$API/oauth/mcp/authorize" -H "Origin: $API" \
  --data-urlencode "response_type=code" --data-urlencode "client_id=$CLIENT_ID" --data-urlencode "redirect_uri=$REDIRECT" \
  --data-urlencode "resource=$API/v1/mcp" --data-urlencode "scope=$SCOPE" --data-urlencode "code_challenge=$CHALLENGE" \
  --data-urlencode "code_challenge_method=S256" --data-urlencode "decision=approve")
CODE=$(echo "$LOCATION" | sed -n 's/.*[?&]code=\([^&]*\).*/\1/p')
[ -n "$CODE" ] || fail "no authorization code (redirect: $LOCATION)"
TOKEN=$(curl -sf -X POST "$API/oauth/mcp/token" \
  --data-urlencode "grant_type=authorization_code" --data-urlencode "code=$CODE" --data-urlencode "code_verifier=$VERIFIER" \
  --data-urlencode "redirect_uri=$REDIRECT" --data-urlencode "client_id=$CLIENT_ID" --data-urlencode "resource=$API/v1/mcp" | jq -r .access_token)
[ -n "$TOKEN" ] && [ "$TOKEN" != null ] || fail "no access token"
ok "token for scope '$SCOPE'"

# Legacy (2025) stateless JSON-RPC; the SDK answers as a one-event SSE stream.
RPC_ID=0
mcp() {
  RPC_ID=$((RPC_ID + 1))
  curl -sf -X POST "$API/v1/mcp" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":$RPC_ID,\"method\":\"$1\",\"params\":$2}" | sed -n 's/^data: //p'
}
call() { mcp tools/call "{\"name\":\"$1\",\"arguments\":$2}"; }
# First call returns confirmation_required + confirmToken; repeat with it (legacy confirmation).
confirmed() {
  local first token
  first=$(call "$1" "$2")
  [ "$(echo "$first" | jq -r .result.structuredContent.status)" = confirmation_required ] || fail "$1 did not ask to confirm: $first"
  token=$(echo "$first" | jq -r .result.structuredContent.confirmToken)
  call "$1" "$(echo "$2" | jq -c --arg t "$token" '. + {confirmToken: $t}')"
}

step "tools/list — write boundary"
TOOLS=$(mcp tools/list '{}' | jq -r '.result.tools[].name')
for t in list_bundles validate_manifest create_bundle_draft submit_for_review; do
  echo "$TOOLS" | grep -qx "$t" || fail "missing tool $t"
done
if echo "$TOOLS" | grep -Eq '(^|_)(approve|reject|publish|assign|archive|unarchive|delete|revoke|invite|member|members|sso|scim|billing|operator)(_|$)'; then
  fail "forbidden tool exposed: $(echo "$TOOLS" | tr '\n' ' ')"
fi
ok "$(echo "$TOOLS" | wc -l | tr -d ' ') tools, none beyond draft + submit"

step "read tool"
call list_bundles '{}' | jq -e '.result.structuredContent.bundles | map(.slug) | index("checkrail-admins")' >/dev/null \
  || fail "list_bundles does not show checkrail-admins"
ok "list_bundles returns structuredContent"

step "create_bundle_draft + submit_for_review"
MANIFEST=$(jq -nc --arg name "smoke14-$SUFFIX" '{manifest:{apiVersion:"checkrail/v1",kind:"Bundle",metadata:{name:$name},spec:{clientTargets:["cursor"],mcpServers:[{id:"linear",transport:"http",url:"https://mcp.linear.app/mcp",auth:{type:"oauth"}}]}}}')
BAD=$(jq -nc '{manifest:{apiVersion:"checkrail/v1",kind:"Bundle",metadata:{name:"bad"},spec:{}}}')
[ "$(confirmed create_bundle_draft "$BAD" | jq -r .result.structuredContent.error)" = invalid_manifest ] || fail "invalid manifest accepted"
DRAFT=$(confirmed create_bundle_draft "$MANIFEST")
VERSION_ID=$(echo "$DRAFT" | jq -r .result.structuredContent.bundleVersionId)
[ -n "$VERSION_ID" ] && [ "$VERSION_ID" != null ] || fail "no draft: $DRAFT"
SUBMIT=$(confirmed submit_for_review "{\"bundleVersionId\":\"$VERSION_ID\"}")
REVIEW_ID=$(echo "$SUBMIT" | jq -r .result.structuredContent.reviewRequestId)
REVIEW_URL=$(echo "$SUBMIT" | jq -r .result.structuredContent.reviewUrl)
echo "$REVIEW_URL" | grep -Eq "/review/$REVIEW_ID\?from=mcp$" || fail "unexpected review link: $REVIEW_URL"
ok "draft $VERSION_ID submitted; link $REVIEW_URL (no credential)"

step "triage over MCP: queue, risk report, catalog search, prompts"
call list_review_requests '{}' | jq -e --arg id "$REVIEW_ID" '.result.structuredContent.reviewRequests | map(select(.id == $id and .severity != null)) | length == 1' >/dev/null \
  || fail "list_review_requests does not show $REVIEW_ID with a severity"
BRIEF=$(call get_review_risk_report "{\"reviewRequestId\":\"$REVIEW_ID\"}")
[ "$(echo "$BRIEF" | jq -r .result.structuredContent.reviewUrl)" = "$REVIEW_URL" ] || fail "risk report link differs: $BRIEF"
echo "$BRIEF" | jq -e '.result.structuredContent.riskReport.findings | type == "array"' >/dev/null || fail "no risk report"
call search_catalog "{\"query\":\"smoke14 $SUFFIX\"}" \
  | jq -e --arg slug "smoke14-$SUFFIX" '.result.structuredContent | .ranking == "keyword" and (.results | map(.slug) | index($slug) != null)' >/dev/null \
  || fail "search_catalog keyword fallback did not find the draft"
PROMPTS=$(mcp prompts/list '{}' | jq -r '.result.prompts[].name')
for p in import-my-setup draft-bundle draft-skill-pack explain-drift review-brief promote-observed-mcp; do
  echo "$PROMPTS" | grep -qx "$p" || fail "missing prompt $p"
done
ok "queue severity, risk report + same deep link, keyword search (AI off), 6 prompts"

step "audit: agent actor + azp + grant id"
curl -sf -b "$JAR" "$API/v1/audit-logs?targetType=bundle_version&targetId=$VERSION_ID" \
  | jq -e '[.auditLogs[] | select(.actorType == "agent" and .metadata.azp != null and .metadata.grantId != null) | .action] | (index("bundle_version.create") != null and index("bundle_version.submit_review") != null)' >/dev/null \
  || fail "agent audit rows missing"
ok "bundle_version.create + submit_review attributed to the agent"

step "solo reviewer approves own submission (note required)"
[ "$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' -d '{}')" = 400 ] \
  || fail "self-approval without a note was not refused"
curl -sf -b "$JAR" -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"note":"Solo reviewer: checked the draft."}' | jq -e '.selfApproved == true' >/dev/null || fail "solo self-approval"
ok "approved, audited selfApproved"

step "publish seeded CheckRail Admins (publishes its authoring SkillPack)"
curl -sf -b "$JAR" -X POST "$API/v1/bundle-versions/$SEEDED_VERSION/publish" -H 'content-type: application/json' -H "Origin: $ADMIN_ORIGIN" | jq -e '.bundleVersion.status == "published"' >/dev/null \
  || fail "publish CheckRail Admins"
ok "published"

step "onboarding reflects progress"
curl -sf -b "$JAR" "$API/v1/me/onboarding" | jq -e '.steps.connect.done' >/dev/null || fail "connect step not done"
ok "connect step ticked"

printf '\n\033[32mTask 14 smoke passed.\033[0m\n'
