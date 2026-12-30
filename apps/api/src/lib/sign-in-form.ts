import { env } from '../env.js'
import { consentRequired } from './consent.js'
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
  if (code === 'INVALID_TOKEN') return 'That sign-in link has expired or was already used. Enter your email to get a new one.'
  return `Sign-in failed (${/^[a-z_]{1,64}$/.test(code) ? code : 'unknown error'}). Try again.`
}

const MAIL_ICON =
  '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/></svg>'

/**
 * The API-hosted sign-in page body (device enrollment, MCP OAuth), email first like the admin
 * console: a verified SSO domain goes to its IdP, any other address gets an emailed sign-in
 * link (no passwords). Google when configured. Every path comes back to `returnTo`.
 *
 * Once a link is asked for, "Check your email" replaces the form, the same screen as the console's
 * (apps/admin/src/components/check-email.tsx): keep the wording in step. It reads the same
 * whether or not the address has an account.
 */
export function signInForm({ heading, intro, returnTo, errorReturn, error }: { heading: string; intro: string; returnTo: string; errorReturn: string; error: string }): string {
  return `<main class="narrow" id="ask"><div class="stack"><h1>${encode(heading)}</h1><p class="muted">${encode(intro)}</p></div>
${env.google ? '<button id="google" class="btn" type="button">Continue with Google</button><p class="small muted">or</p>' : ''}
<form id="f" class="stack">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" placeholder="you@company.com" required autofocus>
<button id="go" class="btn btn-primary" type="submit">Continue with email</button>
<div id="err" class="err" role="alert">${encode(error)}</div></form>${consentRequired() ? '<p class="small muted">Our <a href="https://checkrail.ai/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a> explains how we use your data.</p>' : ''}</main>
<main class="narrow" id="sent" hidden><div class="stack center"><span class="icon">${MAIL_ICON}</span><h1 id="sent-h" tabindex="-1">Check your email</h1>
<p class="muted">We sent a sign-in link to<br><b id="to" class="to"></b></p></div>
<p class="center">Open the link in this browser, on this computer, to finish signing in. It works once, for 15 minutes.</p>
<div class="note"><div class="stack"><b>Can’t find it?</b><ul><li>Look in your spam or junk folder for “Sign in to CheckRail”.</li><li>Check the address above. Links only go to people who can use CheckRail: if nothing arrives, ask your admin for an invite.</li></ul></div></div>
<div class="stack"><p id="resent" class="small ok-text center" role="status"></p><div id="resend-err" class="err center" role="alert"></div>
<button id="resend" class="btn" type="button">Resend link</button><button class="btn btn-ghost change" type="button">Use a different email</button></div></main>
<main class="narrow" id="no-email" hidden><div class="stack"><h1 id="no-email-h" tabindex="-1">Ask your admin for a sign-in link</h1>
<p class="muted">CheckRail can’t send email here. Open the link your admin gives you in this browser, then come back to this page.</p></div>
<div class="stack"><button id="reload" class="btn btn-primary" type="button">I’ve opened the link</button><button class="btn btn-ghost change" type="button">Use a different email</button></div></main>
<main class="narrow" id="done" hidden><div class="stack"><h1 id="done-h" tabindex="-1">You’re signed in</h1>
<p class="muted">Carry on in the tab the email link opened. If you closed it, continue here.</p></div>
<button id="continue" class="btn" type="button">Continue here</button></main>
<script>
const RETURN = ${safeJsonForScript(returnTo)}
const ERROR_RETURN = ${safeJsonForScript(errorReturn)}
const EMAIL = ${safeJsonForScript(emailEnabled)}
const UNREACHABLE = 'Could not reach CheckRail. Try again.'
const $ = (id) => document.getElementById(id)
const post = (path, body) => fetch(path, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
let email = ''
let timer
function show(id) {
  for (const s of ['ask', 'sent', 'no-email', 'done']) $(s).hidden = s !== id
  $(id === 'ask' ? 'email' : id + '-h').focus()
}
function holdResend(seconds) {
  clearTimeout(timer)
  $('resend').disabled = seconds > 0
  $('resend').textContent = seconds > 0 ? 'Resend link in ' + seconds + 's' : 'Resend link'
  if (seconds > 0) timer = setTimeout(holdResend, 1000, seconds - 1)
}
/** Asks for a link; the text of what went wrong, or '' when it was accepted. */
async function sendLink() {
  const res = await post('/api/auth/sign-in/magic-link', { email, callbackURL: RETURN, errorCallbackURL: ERROR_RETURN })
  if (res.ok) return ''
  const body = await res.json().catch(() => null)
  return (body && body.message) || 'Could not send a sign-in link. Try again.'
}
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
  $('go').disabled = true
  $('go').textContent = 'Working…'
  email = $('email').value.trim()
  try {
    const res = await post('/api/auth/sign-in/sso', { email, callbackURL: RETURN, errorCallbackURL: ERROR_RETURN })
    const body = await res.json().catch(() => null)
    if (res.ok && body && /^https?:/.test(body.url || '')) return location.assign(body.url)
    if (res.status !== 404 && res.status !== 401) return void ($('err').textContent = (body && body.message) || 'SSO sign-in failed')
    if (!EMAIL) return show('no-email')
    const problem = await sendLink()
    if (problem) return void ($('err').textContent = problem)
    $('to').textContent = email
    $('resent').textContent = $('resend-err').textContent = ''
    holdResend(30)
    show('sent')
  } catch {
    $('err').textContent = UNREACHABLE
  } finally {
    $('go').disabled = false
    $('go').textContent = 'Continue with email'
  }
})
$('resend').addEventListener('click', async () => {
  $('resent').textContent = $('resend-err').textContent = ''
  $('resend').disabled = true
  $('resend').textContent = 'Sending…'
  const problem = await sendLink().catch(() => UNREACHABLE)
  $('resend-err').textContent = problem
  if (!problem) $('resent').textContent = 'Sent again. Give it a minute to arrive.'
  holdResend(problem ? 0 : 30)
})
for (const b of document.querySelectorAll('.change')) b.addEventListener('click', () => show('ask'))
for (const id of ['reload', 'continue']) $(id).addEventListener('click', () => location.assign(RETURN))
// The link opens its own tab. Back on this one, say so instead of still asking for the email.
// Only as this address: the browser may already hold someone else's session.
addEventListener('focus', async () => {
  if ($('sent').hidden) return
  const res = await fetch('/api/auth/get-session', { credentials: 'include' }).catch(() => null)
  const session = res && res.ok ? await res.json().catch(() => null) : null
  if (!$('sent').hidden && session && session.user.email.toLowerCase() === email.toLowerCase()) show('done')
})
</script>`
}
