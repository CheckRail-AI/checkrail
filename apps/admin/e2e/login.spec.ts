import { test, expect } from '@playwright/test'
import { signIn, signInLinkFor } from './sign-in'

const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? 'admin@acme.local'
const API = process.env.API_URL ?? 'http://localhost:3001'
/** The page CheckRail Agent opens; MCP OAuth renders the same form. */
const DEVICE_SIGN_IN = `${API}/device/authorize?${new URLSearchParams({
  client_id: 'desktop',
  code_challenge: 'x'.repeat(43),
  code_challenge_method: 'S256',
  redirect_uri: 'http://127.0.0.1:49152/callback',
  state: 'e2e',
})}`

test.describe('email-first login', () => {
  test.skip(!process.env.RUN_E2E, 'Set RUN_E2E=1 with API + seed running')

  test('an email with no SSO provider gets a sign-in link, and the link signs in', async ({ page }) => {
    await signIn(page, ADMIN_EMAIL)
    await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible()
  })

  for (const [name, url] of [
    ['console', '/login'],
    ['CheckRail Agent', DEVICE_SIGN_IN],
  ] as const) {
    test(`${name}: "Check your email" replaces the form, and the address can be changed`, async ({ page }) => {
      await page.goto(url)
      // Reads the same for an address with no account: it never says who has one.
      await page.getByLabel('Email').fill('typo@nobody.test')
      await page.getByRole('button', { name: 'Continue with email' }).click()
      await expect(page.getByRole('heading', { name: 'Check your email' })).toBeFocused()
      await expect(page.getByText('typo@nobody.test')).toBeVisible()
      await expect(page.getByText('spam or junk')).toBeVisible()
      await expect(page.getByLabel('Email')).toBeHidden()
      await expect(page.getByRole('button', { name: /Resend link in \d+s/ })).toBeDisabled()

      await page.getByRole('button', { name: 'Use a different email' }).click()
      await expect(page.getByLabel('Email')).toHaveValue('typo@nobody.test')
      await expect(page.getByLabel('Email')).toBeFocused()
    })

    test(`${name}: resend sends again, and says when it could not`, async ({ page }) => {
      await page.clock.install()
      await page.goto(url)
      await page.getByLabel('Email').fill('typo@nobody.test')
      await page.getByRole('button', { name: 'Continue with email' }).click()
      await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
      for (let i = 0; i < 31; i++) await page.clock.runFor(1_000)

      await page.route('**/sign-in/magic-link', (route) => route.abort(), { times: 1 })
      await page.getByRole('button', { name: 'Resend link', exact: true }).click()
      await expect(page.getByText('Could not reach CheckRail')).toBeVisible()
      await page.getByRole('button', { name: 'Resend link', exact: true }).click()
      await expect(page.getByRole('status').filter({ hasText: 'Sent again' })).toBeVisible()
    })
  }

  test('sign-up says when the link could not be asked for', async ({ page }) => {
    await page.route('**/v1/public/auth-config', (route) => route.fulfill({ json: { emailEnabled: true, selfServeSignup: true, google: false } }))
    await page.route('**/sign-in/magic-link', (route) => route.abort())
    await page.goto('/signup')
    await page.getByLabel('Your name').fill('Jo')
    await page.getByLabel('Work email').fill('jo@nobody.test')
    await page.getByRole('button', { name: 'Email me a sign-in link' }).click()
    await expect(page.getByText('Could not reach CheckRail')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Email me a sign-in link' })).toBeEnabled()
  })

  test('the waiting tab moves on once the link is opened in another tab', async ({ page, context }) => {
    const since = Date.now()
    await page.goto(DEVICE_SIGN_IN)
    await page.getByLabel('Email').fill(ADMIN_EMAIL)
    await page.getByRole('button', { name: 'Continue with email' }).click()
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
    const waiting = await context.newPage()
    await waiting.goto('/login')
    await waiting.getByLabel('Email').fill(ADMIN_EMAIL)
    await waiting.getByRole('button', { name: 'Continue with email' }).click()
    await expect(waiting.getByRole('heading', { name: 'Check your email' })).toBeVisible()

    const mailTab = await context.newPage()
    await mailTab.goto(await signInLinkFor(ADMIN_EMAIL, since))

    // Headless tabs never lose focus, so say the person came back.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.getByRole('heading', { name: 'You’re signed in' })).toBeVisible()
    await page.getByRole('button', { name: 'Continue here' }).click()
    await expect(page.getByRole('heading', { name: 'Set up CheckRail Agent on this laptop?' })).toBeVisible()
    await waiting.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(waiting.getByRole('navigation', { name: 'Admin' })).toBeVisible({ timeout: 15_000 })
  })

  test('an email whose domain has an SSO provider goes to the IdP', async ({ page }) => {
    // Better Auth resolves the provider; this checks the page acts on its answer.
    await page.route('**/api/auth/sign-in/sso', (route) =>
      route.fulfill({ json: { url: 'https://idp.sso-e2e.test/authorize', redirect: true } }),
    )
    await page.route('https://idp.sso-e2e.test/**', (route) => route.fulfill({ body: 'IdP sign-in' }))
    await page.goto('/login')
    await page.getByLabel('Email').fill('jo@sso-e2e.test')
    await page.getByRole('button', { name: 'Continue with email' }).click()
    await expect(page).toHaveURL('https://idp.sso-e2e.test/authorize')
  })
})
