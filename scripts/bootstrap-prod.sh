#!/usr/bin/env bash
# One-time cloud production bootstrap: first platform operator via API only.
#
# Prerequisites:
#   - API deployed with PLATFORM_BOOTSTRAP_SECRET set
#   - jq installed locally
#
# Usage:
#   API=https://api.example.com \
#   ADMIN_ORIGIN=https://app.example.com \
#   OPERATOR_EMAIL=you@example.com \
#   BOOTSTRAP_SECRET='...' \
#   ./scripts/bootstrap-prod.sh [--allow-insecure-http]
#
# No passwords: the bootstrap secret gets a one-time sign-in link for OPERATOR_EMAIL, and the
# script follows it to get a session. That only works until a platform operator exists.
#
# Optional vendor org (Admin UI needs an active org membership):
#   VENDOR_ORG_SLUG=checkrail-platform \
#   VENDOR_ORG_NAME='CheckRail Platform'
set -euo pipefail

ALLOW_INSECURE_HTTP="${ALLOW_INSECURE_HTTP:-0}"
for arg in "$@"; do
  case "$arg" in
    --allow-insecure-http) ALLOW_INSECURE_HTTP=1 ;;
    *) printf 'Unknown argument: %s\nUsage: %s [--allow-insecure-http]\n' "$arg" "$0" >&2; exit 2 ;;
  esac
done

API="${API:?Set API — e.g. https://api.example.com}"
ADMIN_ORIGIN="${ADMIN_ORIGIN:-$API}"
OPERATOR_EMAIL="${OPERATOR_EMAIL:?Set OPERATOR_EMAIL}"
OPERATOR_NAME="${OPERATOR_NAME:-Platform Operator}"
BOOTSTRAP_SECRET="${BOOTSTRAP_SECRET:?Set BOOTSTRAP_SECRET (must match PLATFORM_BOOTSTRAP_SECRET on API)}"
VENDOR_ORG_SLUG="${VENDOR_ORG_SLUG:-checkrail-platform}"
VENDOR_ORG_NAME="${VENDOR_ORG_NAME:-CheckRail Platform}"

curl() { command curl --max-time 30 "$@"; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*"; exit 1; }
ok() { printf '\033[32mok\033[0m %s\n' "$*"; }

# Escape a value for curl -K config syntax (double-quoted string).
curl_quote() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '"%s"' "$s"
}

if [ "$ALLOW_INSECURE_HTTP" != "1" ]; then
  [[ "$API" == https://* ]] || fail "API must use https:// (got $API). Pass --allow-insecure-http for local dev only."
  [[ "$ADMIN_ORIGIN" == https://* ]] || fail "ADMIN_ORIGIN must use https:// (got $ADMIN_ORIGIN). Pass --allow-insecure-http for local dev only."
fi

case "$BOOTSTRAP_SECRET" in
  *$'\n'*|*$'\r'*) fail "BOOTSTRAP_SECRET must not contain newlines" ;;
esac

WORK=$(mktemp -d)
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT
JAR="$WORK/cookies.jar"
touch "$JAR"
chmod 600 "$JAR"

sign_in() {
  local code url
  code=$(curl -s -o "$WORK/link.json" -w '%{http_code}' \
    -X POST "$API/v1/bootstrap/sign-in-link" \
    -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d "$(jq -n --arg email "$OPERATOR_EMAIL" '{email: $email}')" \
    -K - <<EOF
header = $(curl_quote "X-Platform-Bootstrap-Secret: $BOOTSTRAP_SECRET")
EOF
  )
  case "$code" in
    200) ;;
    409) fail "a platform operator already exists — sign in at $ADMIN_ORIGIN/login (email link or Google) instead" ;;
    *) fail "sign-in link refused ($code): $(cat "$WORK/link.json")" ;;
  esac
  url=$(jq -r '.url // empty' "$WORK/link.json")
  case "$url" in
    *$'\n'*|*$'\r'*|'') fail "invalid sign-in link URL returned by API" ;;
  esac
  if [ "$ALLOW_INSECURE_HTTP" != "1" ] && [[ "$url" != https://* ]]; then
    fail "refusing to follow non-HTTPS sign-in link URL"
  fi
  # The link answers with a redirect that sets the session cookie; don't follow it.
  # Pass the one-time token URL via stdin (-K -) so it is never visible in process argv.
  code=$(curl -s -c "$JAR" -o /dev/null -w '%{http_code}' \
    -H "Origin: $ADMIN_ORIGIN" \
    -K - <<EOF
url = $(curl_quote "$url")
EOF
  )
  grep -q session_token "$JAR" || fail "the sign-in link did not sign $OPERATOR_EMAIL in ($code)"
  ok "signed in $OPERATOR_EMAIL"
}

activate_org() {
  local slug=$1 code
  code=$(curl -s -b "$JAR" -o "$WORK/set-active.json" -w '%{http_code}' \
    -X POST "$API/api/auth/organization/set-active" \
    -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d "$(jq -n --arg slug "$slug" '{organizationSlug: $slug}')")
  [ "$code" = "200" ] || fail "cannot activate org $slug ($code)"
  ok "active org $slug"
}

accept_invitation() {
  local inv_id=$1
  curl -sf -b "$JAR" -X POST "$API/api/auth/organization/accept-invitation" \
    -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d "$(jq -n --arg id "$inv_id" '{invitationId: $id}')" >/dev/null
}

provision_vendor_org_via_operator() {
  local email_local slug candidate code body inv_id
  email_local=$(printf '%s' "${OPERATOR_EMAIL%%@*}" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9-')

  for candidate in "$VENDOR_ORG_SLUG" "${VENDOR_ORG_SLUG}-${email_local}" "${VENDOR_ORG_SLUG}-vendor"; do
    body=$(jq -n \
      --arg name "$VENDOR_ORG_NAME" \
      --arg slug "$candidate" \
      --arg email "$OPERATOR_EMAIL" \
      '{name: $name, slug: $slug, adminEmail: $email, deploymentMode: "cloud", planTier: "enterprise", seatLimit: 1000}')
    code=$(curl -s -b "$JAR" -o "$WORK/provision.json" -w '%{http_code}' \
      -X POST "$API/v1/operator/organizations" \
      -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
      -d "$body")
    if [ "$code" = "201" ]; then
      inv_id=$(jq -r '.invitationId // empty' "$WORK/provision.json")
      slug=$(jq -r '.organization.slug' "$WORK/provision.json")
      if [ -n "$inv_id" ] && [ "$inv_id" != "null" ]; then
        accept_invitation "$inv_id"
        ok "accepted invitation to $slug"
      fi
      activate_org "$slug"
      return 0
    fi
    if [ "$code" != "409" ]; then
      fail "operator provision failed for $candidate ($code): $(cat "$WORK/provision.json")"
    fi
  done
  return 1
}

ensure_vendor_org() {
  local code

  code=$(curl -s -b "$JAR" -o "$WORK/set-active.json" -w '%{http_code}' \
    -X POST "$API/api/auth/organization/set-active" \
    -H "Origin: $ADMIN_ORIGIN" -H 'content-type: application/json' \
    -d "$(jq -n --arg slug "$VENDOR_ORG_SLUG" '{organizationSlug: $slug}')")
  if [ "$code" = "200" ]; then
    ok "active org $VENDOR_ORG_SLUG"
    return 0
  fi

  ok "set-active failed ($code) — provisioning via operator API"
  provision_vendor_org_via_operator
}

step "health"
curl -sf "$API/health" >/dev/null || fail "API not reachable at $API"
ok "$API/health"

step "operator account"
sign_in

step "grant platform operator + vendor org"
bootstrap_body=$(jq -n \
  --arg slug "$VENDOR_ORG_SLUG" \
  --arg name "$VENDOR_ORG_NAME" \
  '{vendorOrgSlug: $slug, vendorOrgName: $name}')
code=$(curl -s -b "$JAR" -o "$WORK/operator.json" -w '%{http_code}' \
  -X POST "$API/v1/bootstrap/platform-operator" \
  -H "Origin: $ADMIN_ORIGIN" \
  -H 'content-type: application/json' \
  -d "$bootstrap_body" \
  -K - <<EOF
header = $(curl_quote "X-Platform-Bootstrap-Secret: $BOOTSTRAP_SECRET")
EOF
)
case "$code" in
  201)
    ok "platform operator granted"
    slug=$(jq -r '.vendorOrg.slug // empty' "$WORK/operator.json")
    if [ -n "$slug" ] && [ "$slug" != "null" ]; then
      activate_org "$slug"
    else
      ensure_vendor_org
    fi
    ;;
  200)
    ok "already bootstrapped — ensured vendor org"
    slug=$(jq -r '.vendorOrg.slug // empty' "$WORK/operator.json")
    if [ -n "$slug" ] && [ "$slug" != "null" ]; then
      activate_org "$slug"
    else
      ensure_vendor_org
    fi
    ;;
  409)
    ok "already bootstrapped (legacy API) — verifying operator access"
    curl -sf -b "$JAR" "$API/v1/operator/me" >/dev/null \
      || fail "another user is platform operator — use that account or reset platformOperator table"
    ensure_vendor_org
    ;;
  503)
    fail "bootstrap_not_configured — set PLATFORM_BOOTSTRAP_SECRET on the API service and restart"
    ;;
  403)
    body=$(cat "$WORK/operator.json")
    if echo "$body" | jq -e '.detail == "another user is platform operator"' >/dev/null 2>&1; then
      fail "another user is platform operator"
    fi
    fail "forbidden — BOOTSTRAP_SECRET does not match PLATFORM_BOOTSTRAP_SECRET on the API"
    ;;
  404)
    if jq -e .error "$WORK/operator.json" >/dev/null 2>&1; then
      err=$(jq -r '.error + (if .detail then ": " + .detail else "" end)' "$WORK/operator.json")
      fail "bootstrap unavailable ($err)"
    fi
    fail "bootstrap endpoint not found — deploy latest API image from main, set PLATFORM_BOOTSTRAP_SECRET, redeploy, then re-run"
    ;;
  *)
    fail "bootstrap failed ($code): $(cat "$WORK/operator.json")"
    ;;
esac

step "verify operator API"
curl -sf -b "$JAR" "$API/v1/operator/me" >/dev/null || fail "operator /v1/operator/me failed"
ok "platform operator confirmed"

step "verify /v1/me"
me=$(curl -sf -b "$JAR" "$API/v1/me")
echo "$me" | jq -e '.isPlatformOperator == true' >/dev/null || fail "isPlatformOperator is not true"
ok "operator flag set for $OPERATOR_EMAIL"

curl -sf -b "$JAR" "$API/v1/operator/organizations" >/dev/null || fail "operator organizations API failed"
ok "operator console API reachable"

printf '\n\033[1mProduction bootstrap complete\033[0m\n'
printf '  Admin UI:  %s\n' "${ADMIN_ORIGIN}"
printf '  Sign in:   %s (email link or Google)\n' "$OPERATOR_EMAIL"
printf '  Sidebar:   Operator → Organizations\n'
printf '\nRemove PLATFORM_BOOTSTRAP_SECRET from the API environment after bootstrap.\n'
