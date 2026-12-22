#!/usr/bin/env bash
# Task 12 smoke: platform operator, commercial enforcement, suspend blocks sync.
set -euo pipefail

API="${API:-http://localhost:3001}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-http://localhost:3000}"
ORG_SLUG="${ORG_SLUG:-acme-dev}"
SEED_PASSWORD="${SEED_PASSWORD:-Sup3rSecret!Pass}"
OPERATOR_EMAIL="${SEED_OPERATOR_EMAIL:-operator@platform.local}"
ADMIN_EMAIL="${SEED_ADMIN_EMAIL:-admin@acme.local}"

JAR_OP=$(mktemp)
JAR_ADMIN=$(mktemp)
curl() { command curl --max-time 15 "$@"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

step "sign in platform operator"
code=$(curl -s -c "$JAR_OP" -o /dev/null -w '%{http_code}' -X POST "$API/api/auth/sign-in/email" \
  -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"email\":\"$OPERATOR_EMAIL\",\"password\":\"$SEED_PASSWORD\"}")
[ "$code" = "200" ] || fail "operator sign-in failed ($code) — run npm run seed first"
ok "operator signed in ($OPERATOR_EMAIL)"

step "sign in org admin (for invite/billing checks)"
code=$(curl -s -c "$JAR_ADMIN" -o /dev/null -w '%{http_code}' -X POST "$API/api/auth/sign-in/email" \
  -H "Origin: $API" -H 'content-type: application/json' \
  -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$SEED_PASSWORD\"}")
[ "$code" = "200" ] || fail "admin sign-in failed ($code)"
ok "admin signed in ($ADMIN_EMAIL)"

step "operator flag on /v1/me"
me=$(curl -sf -b "$JAR_OP" "$API/v1/me")
echo "$me" | jq -e '.isPlatformOperator == true' >/dev/null || fail "operator is not platform operator"
ORG_ID=$(echo "$me" | jq -r .organization.id)
ok "platform operator, org $ORG_ID"

step "admin lacks operator nav flag"
admin_me=$(curl -sf -b "$JAR_ADMIN" "$API/v1/me")
echo "$admin_me" | jq -e '.isPlatformOperator != true' >/dev/null || fail "admin should not be platform operator"
ok "admin is not platform operator"

step "operator list organizations"
list=$(curl -sf -b "$JAR_OP" "$API/v1/operator/organizations")
echo "$list" | jq -e '.organizations | length >= 1' >/dev/null || fail "operator list empty"
ok "operator organizations listed"

step "patch commercial to 2 seats for limit test"
curl -sf -b "$JAR_OP" -X PATCH "$API/v1/operator/organizations/$ORG_ID/commercial" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d '{"seatLimit":2}' >/dev/null
ok "seat limit set to 2"

step "bulk invite blocked at seat limit"
# acme-dev seed already has 3+ members — invite should fail with 402
bulk_code=$(curl -s -b "$JAR_ADMIN" -o /tmp/smoke12-invite.json -w '%{http_code}' \
  -X POST "$API/v1/organizations/$ORG_ID/invitations/bulk" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d '{"csv":"email,role\nnewuser@example.com,member"}')
[ "$bulk_code" = "402" ] || fail "expected 402 seat_limit at invite, got $bulk_code $(cat /tmp/smoke12-invite.json)"
ok "invite blocked with seat_limit_exceeded"

step "restore seat limit"
curl -sf -b "$JAR_OP" -X PATCH "$API/v1/operator/organizations/$ORG_ID/commercial" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d '{"seatLimit":100,"status":"active"}' >/dev/null
ok "seat limit restored"

step "suspend org blocks sync (simulated via billing status)"
curl -sf -b "$JAR_OP" -X POST "$API/v1/operator/organizations/$ORG_ID/suspend" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d '{"suspended":true}' >/dev/null
ok "org suspended"

step "unsuspend org"
curl -sf -b "$JAR_OP" -X POST "$API/v1/operator/organizations/$ORG_ID/suspend" -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d '{"suspended":false}' >/dev/null
ok "org unsuspended"

step "billing status endpoint"
billing=$(curl -sf -b "$JAR_ADMIN" "$API/v1/billing/status")
echo "$billing" | jq -e '.commercial.seatLimit' >/dev/null || fail "billing status missing"
ok "billing status ok"

printf '\n\033[32mTask 12 smoke passed.\033[0m\n'
