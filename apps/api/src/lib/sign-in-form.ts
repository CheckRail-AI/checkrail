import { env } from '../env.js'
import { emailEnabled } from './mailer.js'
import { encode } from './page-shell.js'

/**
 * Serializes a value for safe inline `<script>` embedding: escapes `<`, `>`, `&`,
 * U+2028, and U+2029 so attacker-controlled strings can never break out of `</script>`.
 */
export function safeJsonForScript(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null'
  return json
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

/** Fixed text per code: anyone can write the query, so its free text is never shown. */
export function signInErrorText(code: string | undefined): string {
  if (!code) return ''
  if (code === 'email_domain_mismatch') return 'That account is not at your organization’s SSO domain. Sign in with your work account.'
  if (code === 'invitation_required') return 'No CheckRail account for that address. Ask your admin for an invite link.'
  if (code === 'sso_domain') return 'Your company signs in with SSO. Enter your work email instead.'
  if (code === 'email_not_verified') return 'Google has not verified that address.'
  if (code === 'INVALID_TOKEN') return 'That sign-in link has expired or was already used. Ask for a new one.'
  return `Sign-in failed (${/^[a-z_]{1,64}$/.test(code) ? code : 'unknown error'}). Try again.`
}

/**
 * The API-hosted sign-in form (device enrollment, MCP OAuth), email first like the admin
 * console: a verified SSO domain goes to its IdP, any other address gets an emailed sign-in
 * link (no passwords). Google when configured. Every path comes back to `returnTo`.
 */
export function signInForm(returnTo: string, errorReturn: string, error: string): string {
  const noEmail = 'CheckRail can’t send email here. Ask your admin for a sign-in link, open it in this browser, then come back to this page.'
  return `${env.google ? '<button id="google" class="btn" type="button">Continue with Google</button><p class="small muted">or</p>' : ''}
<form id="f" class="stack">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" placeholder="you@company.com" required autofocus>
<button id="go" class="btn btn-primary" type="submit">Continue with email</button>
<div id="err" class="err" role="alert">${encode(error)}</div><p id="sent" class="muted" role="status"></p></form>
<script>
const RETURN = ${safeJsonForScript(returnTo)}
const ERROR_RETURN = ${safeJsonForScript(errorReturn)}
const EMAIL = ${safeJsonForScript(emailEnabled)}
const $ = (id) => document.getElementById(id)
const post = (path, body) => fetch(path, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
$('google')?.addEventListener('click', async () => {
  $('err').textContent = ''
  const res = await post('/api/auth/sign-in/social', { provider: 'google', callbackURL: RETURN, errorCallbackURL: ERROR_RETURN }).catch(() => null)
  const body = res && (await res.json().catch(() => null))
  if (res && res.ok && body && /^https:/.test(body.url || '')) return location.assign(body.url)
  $('err').textContent = 'Could not start Google sign-in. Try again.'
})
$('f').addEventListener('submit', async (e) => {
  e.preventDefault()
  $('err').textContent = ''
  $('sent').textContent = ''
  const email = $('email').value
  try {
    let res = await post('/api/auth/sign-in/sso', { email, callbackURL: RETURN, errorCallbackURL: ERROR_RETURN })
    let body = await res.json().catch(() => null)
    if (res.ok && body && /^https?:/.test(body.url || '')) return location.assign(body.url)
    if (res.status !== 404 && res.status !== 401) return void ($('err').textContent = (body && body.message) || 'SSO sign-in failed')
    if (!EMAIL) return void ($('sent').textContent = ${safeJsonForScript(noEmail)})
    res = await post('/api/auth/sign-in/magic-link', { email, callbackURL: RETURN, errorCallbackURL: ERROR_RETURN })
    body = await res.json().catch(() => null)
    if (!res.ok) return void ($('err').textContent = (body && body.message) || 'Could not send a sign-in link. Try again.')
    $('sent').textContent = 'If ' + email + ' can use CheckRail, a sign-in link is on its way. Open it on this computer.'
  } catch {
    $('err').textContent = 'Could not reach CheckRail. Try again.'
  }
})
</script>`
}
