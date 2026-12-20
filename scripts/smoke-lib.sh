# Shared helpers for the task smoke scripts. Source it; do not execute it.
# Expects $API and $ORIGIN to be set by the caller (they are read at call time).

# Sign a user up, retrying while the API rate-limits us.
#
# Better Auth rate-limits /sign-up/email to 3 per ~10s window per IP, and its
# rate limiter is only active when NODE_ENV=production. So this never fires
# against a local dev API and reliably bites against a deployed one: each smoke
# script signs up exactly three users, which sits right on the limit, and two
# scripts run back to back go over it. The 429 is the platform working as
# intended, so the retry belongs here rather than in the server config.
#
# Usage: signup "$JAR" "Name" "someone@example.com" "$PASS"
signup() {
  local jar="$1" name="$2" email="$3" password="$4"
  local body status attempt=0
  body=$(mktemp)
  while :; do
    status=$(command curl -s --max-time 15 -o "$body" -w '%{http_code}' -c "$jar" \
      -X POST "$API/api/auth/sign-up/email" \
      -H "Origin: $ORIGIN" -H 'content-type: application/json' \
      -d "{\"name\":\"$name\",\"email\":\"$email\",\"password\":\"$password\"}")
    case "$status" in
      2*)
        rm -f "$body"
        return 0
        ;;
      429)
        attempt=$((attempt + 1))
        if [ "$attempt" -gt 6 ]; then
          echo "sign-up $email: still HTTP 429 after $attempt attempts" >&2
          rm -f "$body"
          return 1
        fi
        sleep 10
        ;;
      *)
        echo "sign-up $email: HTTP $status -- $(head -c 300 "$body")" >&2
        rm -f "$body"
        return 1
        ;;
    esac
  done
}

# Fail if any given secret value shows up where it must never be (AGENTS.md):
# the captured service logs named in $SMOKE_LOGS (space-separated paths, e.g. the
# API's and gateway's stdout) and the org's AuditLog metadata when $DATABASE_URL
# is set. Both are optional so the scripts still run against a deployed stack;
# say which checks ran so a skipped one is visible.
#
# Usage: assert_no_leak "$ORG_ID" "$SECRET" "$ACCESS_TOKEN" ...
assert_no_leak() {
  local org="$1" value log checked=""
  shift
  for log in ${SMOKE_LOGS:-}; do
    [ -f "$log" ] || continue
    for value in "$@"; do
      case "$value" in "" | null) continue ;; esac
      if grep -qF -- "$value" "$log"; then
        echo "secret value (${value:0:6}…) found in $log" >&2
        return 1
      fi
    done
    checked="$checked log:$(basename "$log")"
  done
  if [ -n "${DATABASE_URL:-}" ] && command -v psql >/dev/null; then
    local audit
    audit=$(psql "${DATABASE_URL%%\?*}" -At -c "SELECT coalesce(metadata::text,'') FROM \"auditLog\" WHERE \"organizationId\" = '$org'")
    for value in "$@"; do
      case "$value" in "" | null) continue ;; esac
      if printf '%s' "$audit" | grep -qF -- "$value"; then
        echo "secret value (${value:0:6}…) found in AuditLog metadata" >&2
        return 1
      fi
    done
    checked="$checked auditLog"
  fi
  echo "no-leak checks:${checked:- none (set SMOKE_LOGS and DATABASE_URL)}"
}
