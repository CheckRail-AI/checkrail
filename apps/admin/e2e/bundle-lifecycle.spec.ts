import { test, expect, type Page } from '@playwright/test'
import { signIn } from './sign-in'

const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? 'admin@acme.local'
const SECURITY_EMAIL = process.env.SEED_SECURITY_EMAIL ?? 'security@acme.local'
const EMPLOYEE_EMAIL = process.env.SEED_EMPLOYEE_EMAIL ?? 'employee@acme.local'

async function signOut(page: Page) {
  await page.getByRole('button', { name: /^Account:/ }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible({ timeout: 10_000 })
}

test.describe('bundle lifecycle', () => {
  test.skip(!process.env.RUN_E2E, 'Set RUN_E2E=1 with API + seed running')
  test.setTimeout(90_000)

  test('pick → choose who → send → approve → go live → take offline', async ({ page }) => {
    const name = `E2E bundle ${Date.now()}`

    // The editor picks what's in it, says who it is for, and sends it.
    await signIn(page, EMPLOYEE_EMAIL)
    await page.goto('/bundles/new')
    const next = page.getByRole('button', { name: 'Continue' })
    await expect(next).toBeDisabled()
    await page.getByLabel('Name').fill(name)
    await page.getByRole('button', { name: /Demo pack/ }).click()
    await next.click()
    await expect(page.getByRole('heading', { name: 'Who gets it?' })).toBeVisible()
    // Nobody chosen: there is no way past this step.
    await expect(next).toBeDisabled()
    await page.getByLabel(/^All members/).check()
    await next.click()
    await expect(page.getByRole('heading', { name: 'Check & send' })).toBeVisible()
    await page.getByRole('button', { name: 'Send for review' }).click()
    await expect(page.getByRole('region', { name: 'Next step' })).toContainText('waiting for a security reviewer')
    const bundleUrl = page.url()

    // A security reviewer approves, and cannot put it live.
    await signOut(page)
    await signIn(page, SECURITY_EMAIL)
    await page.goto('/review')
    await page.getByRole('button', { name: new RegExp(name) }).click()
    await expect(page.getByText(/^All members ·/)).toBeVisible()
    await expect(page.getByRole('button', { name: /go live/ })).toHaveCount(0)
    await page.getByRole('button', { name: 'Approve v1' }).click()
    await expect(page.getByText(/is approved\. An admin puts it live/)).toBeVisible()

    // An admin publishes and assigns in one step.
    await signOut(page)
    await signIn(page, ADMIN_EMAIL)
    await page.goto('/bundles')
    await page.getByRole('link', { name: `Go live: ${name}` }).click()
    await page.getByRole('button', { name: 'Go live for all members' }).click()
    await expect(page.getByText(`${name} v1 is live for all members.`)).toBeVisible()
    expect(page.url()).toBe(bundleUrl)

    await page.getByRole('button', { name: 'Take offline' }).click()
    await page.getByRole('button', { name: 'Yes, take it offline' }).click()
    await expect(page.getByText('Nobody gets this bundle any more.')).toBeVisible()
  })
})
