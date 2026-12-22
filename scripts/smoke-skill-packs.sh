#!/usr/bin/env bash
# Task 11 smoke: upload SkillPack → review → publish → bundle ref → device download.
set -euo pipefail

API="${API:-http://localhost:3001}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
curl() { command curl --max-time 30 "$@"; }

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

SUFFIX=$(date +%s)
PASS="Sup3rSecret!Pass"
JAR_ADMIN=$(mktemp)
JAR_SECURITY=$(mktemp)
JAR_EMPLOYEE=$(mktemp)
ZIP=$(mktemp).zip
ZIP_CALLER=$(mktemp).zip
trap 'rm -f "$JAR_ADMIN" "$JAR_SECURITY" "$JAR_EMPLOYEE" "$ZIP" "$ZIP_CALLER"' EXIT

step "zip fixtures demo-pack + demo-caller"
( cd "$ROOT/fixtures/skill-packs/demo-pack" && zip -r -q "$ZIP" . )
( cd "$ROOT/fixtures/skill-packs/demo-caller" && zip -r -q "$ZIP_CALLER" . )

step "admin org + roles"
curl -sf -c "$JAR_ADMIN" -X POST "$API/api/auth/sign-up/email" -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"name\":\"Admin\",\"email\":\"admin11-$SUFFIX@acme.com\",\"password\":\"$PASS\"}" >/dev/null
ORG=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/signup/organization" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"name\":\"Task11 $SUFFIX\",\"slug\":\"task11-$SUFFIX\"}")
ORG_ID=$(echo "$ORG" | jq -r .organizationId)
ORG_SLUG=$(echo "$ORG" | jq -r .slug)

curl -sf -c "$JAR_SECURITY" -X POST "$API/api/auth/sign-up/email" -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"name\":\"Security\",\"email\":\"sec11-$SUFFIX@acme.com\",\"password\":\"$PASS\"}" >/dev/null
BULK=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role\\nsec11-$SUFFIX@acme.com,member\"}")
INV_ID=$(echo "$BULK" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_SECURITY" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $API" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$INV_ID\"}" >/dev/null
SEC_MEMBER_ID=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members" | jq -r ".members[] | select(.email==\"sec11-$SUFFIX@acme.com\") | .id")
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$SEC_MEMBER_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"role":"security"}' >/dev/null
ok "org + security role"

step "create skill pack + upload version"
PACK_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/skill-packs" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"slug":"demo-pack","displayName":"Demo pack"}' | jq -r .skillPack.id)
VERSION_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/skill-packs/$PACK_ID/versions/upload" -H "Origin: $ADMIN_ORIGIN" \
  -F "file=@$ZIP" | jq -r .skillPackVersion.id)
CONTENT_HASH=$(curl -sf -b "$JAR_ADMIN" "$API/v1/skill-pack-versions/$VERSION_ID" | jq -r .skillPackVersion.contentHash)
ok "draft v1 ($VERSION_ID)"

step "dependency detection (task 19): demo-caller invokes demo-pack"
CALLER_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/skill-packs" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"slug":"demo-caller","displayName":"Demo caller"}' | jq -r .skillPack.id)
CALLER_INGEST=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/skill-packs/$CALLER_ID/versions/upload" -H "Origin: $ADMIN_ORIGIN" -F "file=@$ZIP_CALLER")
CALLER_VERSION_ID=$(echo "$CALLER_INGEST" | jq -r .skillPackVersion.id)
[[ "$(echo "$CALLER_INGEST" | jq -r .skillName)" == "demo-caller" ]] || fail "skillName not parsed from SKILL.md"
[[ "$(echo "$CALLER_INGEST" | jq -c .dependencies)" == '["demo-pack"]' ]] || fail "dependency demo-pack not detected: $CALLER_INGEST"
DETAIL=$(curl -sf -b "$JAR_ADMIN" "$API/v1/skill-pack-versions/$CALLER_VERSION_ID")
[[ "$(echo "$DETAIL" | jq -r '.dependencies[0].status')" == "unpublished" ]] || fail "dependency status should be unpublished (demo-pack is a draft): $DETAIL"
ok "demo-caller draft depends on draft demo-pack"

step "grouped review: submitting demo-caller pulls draft demo-pack into the same review"
SUBMIT=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/skill-pack-versions/$CALLER_VERSION_ID/submit-review" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json')
PARENT_REVIEW=$(echo "$SUBMIT" | jq -r .reviewRequest.id)
[[ "$(echo "$SUBMIT" | jq -r '.dependencyReviews[0].slug')" == "demo-pack" ]] || fail "expected demo-pack child review: $SUBMIT"
[[ "$(curl -sf -b "$JAR_ADMIN" "$API/v1/skill-pack-versions/$VERSION_ID" | jq -r .skillPackVersion.status)" == "pending_security" ]] || fail "demo-pack should be pending_security"
QUEUE=$(curl -sf -b "$JAR_SECURITY" "$API/v1/review-requests?type=skill_pack")
[[ "$(echo "$QUEUE" | jq '.reviewRequests | length')" == "1" ]] || fail "queue should show one grouped row: $QUEUE"
[[ "$(echo "$QUEUE" | jq -r '.reviewRequests[0].dependencyReviews[0].skillPack.slug')" == "demo-pack" ]] || fail "queue row missing dependency review"
CHILD_REVIEW=$(echo "$QUEUE" | jq -r '.reviewRequests[0].dependencyReviews[0].id')
RISK=$(curl -sf -b "$JAR_SECURITY" "$API/v1/review-requests/$PARENT_REVIEW/risk-report")
echo "$RISK" | jq -e '.riskReport.findings[] | select(.code=="dependency.reviewed_together")' >/dev/null || fail "parent risk report lacks dependency finding: $RISK"
CHILD_DECIDE=$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR_SECURITY" -X POST "$API/v1/review-requests/$CHILD_REVIEW/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json')
[[ "$CHILD_DECIDE" == "409" ]] || fail "child review must be decided with its parent (got $CHILD_DECIDE)"
curl -sf -b "$JAR_SECURITY" -X POST "$API/v1/review-requests/$PARENT_REVIEW/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
[[ "$(curl -sf -b "$JAR_ADMIN" "$API/v1/skill-pack-versions/$VERSION_ID" | jq -r .skillPackVersion.status)" == "approved" ]] || fail "dependency not approved with parent"
[[ "$(curl -sf -b "$JAR_ADMIN" "$API/v1/skill-pack-versions/$CALLER_VERSION_ID" | jq -r .skillPackVersion.status)" == "approved" ]] || fail "caller not approved"
ok "one decision approved caller + dependency (child decide → 409)"

step "publish both"
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/skill-pack-versions/$VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/skill-pack-versions/$CALLER_VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
ok "published demo-pack + demo-caller"

step "bundle closure: caller without its dependency is rejected"
MANIFEST_ALONE=$(jq -nc '{
  apiVersion: "checkrail/v1", kind: "Bundle", metadata: { name: "caller-alone" },
  spec: { clientTargets: ["cursor"], mcpServers: [], skillPackRefs: [{ skillPackId: "demo-caller", version: 1 }] }
}')
VALIDATION=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/validate-manifest" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"manifest\":$MANIFEST_ALONE}")
[[ "$(echo "$VALIDATION" | jq -r .valid)" == "false" ]] || fail "bundle without dependency should be invalid"
[[ "$(echo "$VALIDATION" | jq -r '.issues[0].code')" == "skill_pack_dependency_missing" ]] || fail "expected skill_pack_dependency_missing: $VALIDATION"
ok "skill_pack_dependency_missing raised"

step "bundle references published pack + dependent"
MANIFEST=$(jq -nc --arg slug "demo-pack" '{
  apiVersion: "checkrail/v1",
  kind: "Bundle",
  metadata: { name: "with-skills" },
  spec: {
    clientTargets: ["cursor"],
    mcpServers: [{ id: "github", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] }],
    skillPackRefs: [{ skillPackId: $slug, version: 1 }, { skillPackId: "demo-caller", version: 1 }]
  }
}')
BUNDLE_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"slug":"with-skills","displayName":"With skills"}' | jq -r .bundle.id)
BV_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d "{\"manifest\":$MANIFEST}" | jq -r .bundleVersion.id)
BR=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/review-requests" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$BV_ID\"}" | jq -r .reviewRequest.id)
curl -sf -b "$JAR_SECURITY" -X POST "$API/v1/review-requests/$BR/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundle-versions/$BV_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
TEAM_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/teams" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d '{"name":"Eng"}' | jq -r .team.id)
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/sync-assignments" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
  -d "{\"bundleVersionId\":\"$BV_ID\",\"targetType\":\"team\",\"targetId\":\"$TEAM_ID\"}" >/dev/null
ok "bundle published + assigned"

step "device sync + download verifies hash"
curl -sf -c "$JAR_EMPLOYEE" -X POST "$API/api/auth/sign-up/email" -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"name\":\"Emp\",\"email\":\"emp11-$SUFFIX@acme.com\",\"password\":\"$PASS\"}" >/dev/null
INV=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"csv\":\"email,role,team\\nemp11-$SUFFIX@acme.com,member,Eng\"}")
INV_ID=$(echo "$INV" | jq -r '.results[0].invitationId')
curl -sf -b "$JAR_EMPLOYEE" -X POST "$API/api/auth/organization/accept-invitation" -H "Origin: $API" \
  -H 'content-type: application/json' -d "{\"invitationId\":\"$INV_ID\"}" >/dev/null

VERIFIER=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')
CHALLENGE=$(node -e "console.log(require('crypto').createHash('sha256').update('$VERIFIER').digest('base64url'))")
REDIRECT="http://127.0.0.1:51724/callback"
LOCATION=$(curl -s -b "$JAR_EMPLOYEE" -o /dev/null -w '%{redirect_url}' \
  -X POST -H "Origin: $API" -d "client_id=desktop&code_challenge=$CHALLENGE&code_challenge_method=S256&redirect_uri=$(node -e "console.log(encodeURIComponent('$REDIRECT'))")&state=xyz" "$API/device/authorize")
CODE=$(node -e "console.log(new URL('$LOCATION').searchParams.get('code'))")
TOKENS=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"authorization_code\",\"code\":\"$CODE\",\"code_verifier\":\"$VERIFIER\",\"redirect_uri\":\"$REDIRECT\"}")
ACCESS=$(echo "$TOKENS" | jq -r .access_token)
curl -sf -X POST "$API/v1/devices/register" -H "authorization: Bearer $ACCESS" -H 'content-type: application/json' \
  -d '{"hostname":"task11","os":"macos","agentVersion":"0.1.0","consentVersion":"2026-06-01","consentAccepted":true}' >/dev/null
TOKENS2=$(curl -sf -X POST "$API/oauth/token" -H 'content-type: application/json' \
  -d "{\"grant_type\":\"refresh_token\",\"refresh_token\":\"$(echo "$TOKENS" | jq -r .refresh_token)\"}")
ACCESS=$(echo "$TOKENS2" | jq -r .access_token)

SYNC=$(curl -sf -H "authorization: Bearer $ACCESS" "$API/v1/devices/me/sync")
[[ "$(echo "$SYNC" | jq '.skillPackDownloads | length')" == "2" ]] || fail "expected 2 skillPackDownloads (pack + dependent)"
DL_URL=$(echo "$SYNC" | jq -r '.skillPackDownloads[0].downloadUrl')
DL_HASH=$(echo "$SYNC" | jq -r '.skillPackDownloads[0].contentHash')
[[ "$DL_HASH" == "$CONTENT_HASH" ]] || fail "sync hash mismatch"
DL_FILE=$(mktemp).zip
curl -sf -H "authorization: Bearer $ACCESS" "$DL_URL" -o "$DL_FILE"
ACTUAL=$(node -e "const c=require('crypto');const fs=require('fs');const b=fs.readFileSync(process.argv[1]);process.stdout.write('sha256:'+c.createHash('sha256').update(b).digest('hex'))" "$DL_FILE")
rm -f "$DL_FILE"
[[ "$ACTUAL" == "$CONTENT_HASH" ]] || fail "download hash mismatch (expected $CONTENT_HASH got $ACTUAL)"
ok "device download hash matches ($CONTENT_HASH)"

printf '\n\033[32mTask 11 smoke passed.\033[0m\n'
