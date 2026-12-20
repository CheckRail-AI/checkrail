import { test, expect } from '@playwright/test'
import { signIn } from './sign-in'

const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? 'admin@acme.local'

test.describe('people teams', () => {
  test.skip(!process.env.RUN_E2E, 'Set RUN_E2E=1 with API + seed running')
  test.setTimeout(60_000)

  test('create team and open detail', async ({ page }) => {
    const teamName = `E2E Team ${Date.now()}`

    await signIn(page, ADMIN_EMAIL)
    await page.getByRole('navigation', { name: 'Admin' }).getByRole('link', { name: 'People', exact: true }).click()
    await page.getByRole('navigation', { name: 'People' }).getByRole('link', { name: 'Teams' }).click()
    await expect(page.getByRole('heading', { name: 'People', exact: true })).toBeVisible()
    await page.getByLabel('New team').fill(teamName)
    await page.getByRole('button', { name: 'Create team' }).click()
    await page.getByRole('link', { name: teamName }).click()
    await expect(page.getByRole('heading', { name: teamName })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Members' })).toBeVisible()
  })
})
