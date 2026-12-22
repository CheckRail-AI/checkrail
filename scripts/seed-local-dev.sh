#!/usr/bin/env bash
# Idempotent local dev seed: stable org + users + published bundle for desktop dogfood.
# Requires API running (npm -w @checkrail-ai/api run start) + Postgres (docker compose up -d).
#
# Usage:
#   ./scripts/seed-local-dev.sh
#
# Override defaults:
#   SEED_PASSWORD=... ORG_SLUG=acme-dev API=http://localhost:3001 ./scripts/seed-local-dev.sh
set -euo pipefail

API="${API:-http://localhost:3001}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
ORG_SLUG="${ORG_SLUG:-acme-dev}"
ORG_NAME="${ORG_NAME:-Acme Dev}"
SEED_PASSWORD="${SEED_PASSWORD:-Sup3rSecret!Pass}"
ADMIN_EMAIL="${SEED_ADMIN_EMAIL:-admin@acme.local}"
OPERATOR_EMAIL="${SEED_OPERATOR_EMAIL:-operator@platform.local}"
EMPLOYEE_EMAIL="${SEED_EMPLOYEE_EMAIL:-employee@acme.local}"
SECURITY_EMAIL="${SEED_SECURITY_EMAIL:-security@acme.local}"
PRIVACY_URL="${SEED_PRIVACY_URL:-https://example.com/privacy}"

JAR_ADMIN=$(mktemp)
JAR_OPERATOR=$(mktemp)
JAR_SECURITY=$(mktemp)
JAR_EMPLOYEE=$(mktemp)

curl() { command curl --max-time 15 "$@"; }

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

# Sign up, or sign in if the account already exists.
sign_up_or_in() {
  local jar=$1 email=$2 name=$3 pass=$4
  local code
  code=$(curl -s -c "$jar" -o /dev/null -w '%{http_code}' -X POST "$API/api/auth/sign-up/email" \
    -H "Origin: $API" -H 'content-type: application/json' \
    -d "{\"name\":\"$name\",\"email\":\"$email\",\"password\":\"$pass\"}")
  if [ "$code" = "200" ] || [ "$code" = "201" ]; then
    ok "signed up $email"
    return 0
  fi
  curl -sf -c "$jar" -X POST "$API/api/auth/sign-in/email" \
    -H "Origin: $API" -H 'content-type: application/json' \
    -d "{\"email\":\"$email\",\"password\":\"$pass\"}" >/dev/null \
    || fail "sign-up ($code) and sign-in failed for $email$([ "$code" = 403 ] && echo ' (sign-up is invite-only: set CHECKRAIL_OPEN_SIGNUP=1 in apps/api/.env and restart the API)')"
  ok "signed in $email"
}

# Create org or switch active org to the seed slug when re-running.
ensure_org() {
  local jar=$1
  local me slug_now code org_id

  code=$(curl -s -b "$jar" -o /tmp/seed-org.json -w '%{http_code}' -X POST "$API/v1/signup/organization" \
    -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d "{\"name\":\"$ORG_NAME\",\"slug\":\"$ORG_SLUG\"}")
  if [ "$code" = "200" ] || [ "$code" = "201" ]; then
    org_id=$(jq -r .organizationId /tmp/seed-org.json)
    ok "created org $ORG_SLUG ($org_id)"
    return 0
  fi

  ok "org create skipped ($code) — selecting existing org"
  curl -sf -b "$jar" -X POST "$API/api/auth/organization/set-active" \
    -H "Origin: $API" -H 'content-type: application/json' \
    -d "{\"organizationSlug\":\"$ORG_SLUG\"}" >/dev/null

  me=$(curl -sf -b "$jar" "$API/v1/me")
  slug_now=$(echo "$me" | jq -r .organization.slug)
  [ "$slug_now" = "$ORG_SLUG" ] || fail "active org is $slug_now, expected $ORG_SLUG"
  ok "active org $ORG_SLUG"
}

invite_and_accept() {
  local admin_jar=$1 member_jar=$2 email=$3 team_name=$4 org_id=$5
  local bulk inv_id status

  bulk=$(curl -sf -b "$admin_jar" -X POST "$API/v1/organizations/$org_id/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
    -H 'content-type: application/json' \
    -d "{\"csv\":\"email,role,team\\n$email,member,$team_name\"}")
  status=$(echo "$bulk" | jq -r ".results[] | select(.email==\"$email\") | .status")
  inv_id=$(echo "$bulk" | jq -r ".results[] | select(.email==\"$email\") | .invitationId // empty")

  if [ "$status" = "invited" ] && [ -n "$inv_id" ]; then
    curl -sf -b "$member_jar" -X POST "$API/api/auth/organization/accept-invitation" \
      -H "Origin: $API" -H 'content-type: application/json' \
      -d "{\"invitationId\":\"$inv_id\"}" >/dev/null
    ok "$email accepted invitation"
  elif [ "$status" = "skipped" ]; then
    ok "$email already a member"
  else
    fail "invite $email: $bulk"
  fi
}

step "health"
curl -sf "$API/health" >/dev/null || fail "API not reachable at $API — start Postgres + npm -w @checkrail-ai/api run start"
ok "$API/health"

step "admin + organization"
sign_up_or_in "$JAR_ADMIN" "$ADMIN_EMAIL" "Dev Admin" "$SEED_PASSWORD"
ensure_org "$JAR_ADMIN"
ORG_ID=$(curl -sf -b "$JAR_ADMIN" "$API/v1/me" | jq -r .organization.id)

curl -sf -b "$JAR_ADMIN" "$API/v1/organization-settings" >/dev/null
curl -sf -b "$JAR_ADMIN" -X PATCH "$API/v1/organization-settings" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "{\"privacyPolicyUrl\":\"$PRIVACY_URL\",\"proxyMode\":\"local_proxy\"}" >/dev/null
ok "privacy policy URL + local_proxy mode set"

step "team + security + employee members"
TEAM_ID=$(curl -sf -b "$JAR_ADMIN" "$API/v1/teams" \
  | jq -r '.teams[] | select(.name=="Engineering") | .id' | head -1)
if [ -z "$TEAM_ID" ] || [ "$TEAM_ID" = "null" ]; then
  TEAM_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/teams" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d '{"name":"Engineering"}' | jq -r .team.id)
fi
ok "team Engineering ($TEAM_ID)"

sign_up_or_in "$JAR_SECURITY" "$SECURITY_EMAIL" "Dev Security" "$SEED_PASSWORD"
sign_up_or_in "$JAR_EMPLOYEE" "$EMPLOYEE_EMAIL" "Dev Employee" "$SEED_PASSWORD"
invite_and_accept "$JAR_ADMIN" "$JAR_SECURITY" "$SECURITY_EMAIL" "Engineering" "$ORG_ID"
invite_and_accept "$JAR_ADMIN" "$JAR_EMPLOYEE" "$EMPLOYEE_EMAIL" "Engineering" "$ORG_ID"

MEMBERS=$(curl -sf -b "$JAR_ADMIN" "$API/v1/members")
SEC_MEMBER_ID=$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"$SECURITY_EMAIL\") | .id")
EMP_MEMBER_ID=$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"$EMPLOYEE_EMAIL\") | .id")
[ -n "$SEC_MEMBER_ID" ] && [ "$SEC_MEMBER_ID" != "null" ] || fail "security member missing"
[ -n "$EMP_MEMBER_ID" ] && [ "$EMP_MEMBER_ID" != "null" ] || fail "employee member missing"

curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$SEC_MEMBER_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"role":"security"}' >/dev/null
curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/members/$EMP_MEMBER_ID/product-roles" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' -d '{"role":"editor"}' >/dev/null

if [ "$(echo "$MEMBERS" | jq -r ".members[] | select(.email==\"$EMPLOYEE_EMAIL\") | .active")" = "false" ]; then
  curl -sf -b "$JAR_ADMIN" -X PATCH "$API/v1/members/$EMP_MEMBER_ID/active" -H "Origin: $ADMIN_ORIGIN" \
    -H 'content-type: application/json' -d '{"active":true}' >/dev/null
  ok "reactivated $EMPLOYEE_EMAIL (was offboarded)"
fi
ok "product roles granted"

step "platform operator user"
sign_up_or_in "$JAR_OPERATOR" "$OPERATOR_EMAIL" "Dev Operator" "$SEED_PASSWORD"
invite_and_accept "$JAR_ADMIN" "$JAR_OPERATOR" "$OPERATOR_EMAIL" "Engineering" "$ORG_ID"
SEED_OPERATOR_EMAIL="$OPERATOR_EMAIL" SEED_ADMIN_EMAIL="$ADMIN_EMAIL" npx tsx --input-type=module -e '
import { config } from "dotenv";
config({ path: "apps/api/.env" });
const { prismaBase: prisma } = await import("./apps/api/src/db.js");
const { grantPlatformOperator } = await import("./apps/api/src/middleware/operator.js");
try {
  const op = await prisma.user.findUnique({ where: { email: process.env.SEED_OPERATOR_EMAIL! } });
  if (!op) throw new Error(`operator user ${process.env.SEED_OPERATOR_EMAIL} not found`);
  await grantPlatformOperator(op.id, "seed");
  const admin = await prisma.user.findUnique({ where: { email: process.env.SEED_ADMIN_EMAIL! } });
  if (admin) await prisma.platformOperator.deleteMany({ where: { userId: admin.id } });
} finally {
  await prisma.$disconnect();
}
'
ok "platform operator role granted to $OPERATOR_EMAIL"

step "published bundle + all_members assignment"
MANIFEST='{"apiVersion":"checkrail/v1","kind":"Bundle","metadata":{"name":"eng-baseline"},"spec":{"clientTargets":["cursor"],"mcpServers":[{"id":"github","transport":"stdio","command":"npx","args":["-y","@modelcontextprotocol/server-github"],"env":{"GITHUB_PERSONAL_ACCESS_TOKEN":"${KEYCHAIN:github_pat}"}}]}}'

BUNDLES=$(curl -sf -b "$JAR_ADMIN" "$API/v1/bundles")
VERSION_ID=$(echo "$BUNDLES" | jq -r '.bundles[] | select(.slug=="eng-baseline") | .latestVersion | select(.status=="published") | .id')

if [ -n "$VERSION_ID" ] && [ "$VERSION_ID" != "null" ]; then
  ok "published bundle eng-baseline ($VERSION_ID)"
else
  BUNDLE_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d '{"slug":"eng-baseline","displayName":"Engineering baseline"}' | jq -r .bundle.id)
  VERSION_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundles/$BUNDLE_ID/versions" -H "Origin: $ADMIN_ORIGIN" \
    -H 'content-type: application/json' -d "{\"manifest\":$MANIFEST}" | jq -r .bundleVersion.id)
  REVIEW_ID=$(curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/review-requests" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d "{\"bundleVersionId\":\"$VERSION_ID\"}" | jq -r .reviewRequest.id)
  curl -sf -b "$JAR_SECURITY" -X POST "$API/v1/review-requests/$REVIEW_ID/approve" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
  curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/bundle-versions/$VERSION_ID/publish" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' >/dev/null
  ok "published eng-baseline ($VERSION_ID)"
fi

ASSIGNED=$(curl -sf -b "$JAR_ADMIN" "$API/v1/sync-assignments" \
  | jq -e ".syncAssignments[] | select(.targetType==\"all_members\" and .bundleVersionId==\"$VERSION_ID\")" >/dev/null 2>&1 \
  && echo yes || echo no)
if [ "$ASSIGNED" = "yes" ]; then
  ok "all_members assignment already exists"
else
  curl -sf -b "$JAR_ADMIN" -X POST "$API/v1/sync-assignments" -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d "{\"bundleVersionId\":\"$VERSION_ID\",\"targetType\":\"all_members\"}" >/dev/null
  ok "assigned eng-baseline to all_members"
fi

step "demo SkillPack blob (task 07/11 slice)"
ORG_SLUG="$ORG_SLUG" npm -w @checkrail-ai/api run seed:skill-pack || ok "skill pack seed skipped (zip/prisma unavailable)"

printf '\n\033[1mLocal dev accounts\033[0m (no passwords: sign in with an emailed link)\n'
printf '  API:              %s\n' "$API"
printf '  Organization:     %s  (slug for desktop login)\n' "$ORG_SLUG"
printf '  Privacy policy:   %s\n' "$PRIVACY_URL"
printf '  Employee (desktop): %s\n' "$EMPLOYEE_EMAIL"
printf '  Admin:              %s\n' "$ADMIN_EMAIL"
printf '  Security reviewer:  %s\n' "$SECURITY_EMAIL"
printf '  Platform operator:  %s  (Admin UI sidebar → Operator → Organizations)\n' "$OPERATOR_EMAIL"
printf '\n  Sign in: enter the email → Continue with email → open the link from Mailpit (http://localhost:8025),\n'
printf '  or print one: npx tsx scripts/sign-in-link.ts <email>\n'
printf '\n  Desktop dogfood:\n'
printf '    npm -w @checkrail-ai/desktop run tauri dev\n'
printf '    → sign in as %s the same way\n' "$EMPLOYEE_EMAIL"
printf '    (dev builds write managed configs to ~/.checkrail/sandbox-home, not ~/.cursor)\n'
printf '\n\033[32mSeed complete.\033[0m\n'
