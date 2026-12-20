import { test, expect } from '@playwright/test'
import { signIn } from './sign-in'

const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? 'admin@acme.local'

test.describe('email-first login', () => {
  test.skip(!process.env.RUN_E2E, 'Set RUN_E2E=1 with API + seed running')

  test('an email with no SSO provider gets a sign-in link, and the link signs in', async ({ page }) => {
    await signIn(page, ADMIN_EMAIL)
    await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible()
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
