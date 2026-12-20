import { test, expect } from '@playwright/test'
import { signIn } from './sign-in'

const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? 'admin@acme.local'

test.describe('Home', () => {
  test.skip(!process.env.RUN_E2E, 'Set RUN_E2E=1 with API + seed running')

  test('admin sees the live map, Needs you and Recent activity', async ({ page }) => {
    await signIn(page, ADMIN_EMAIL)
    for (const check of ['Who is asking?', 'Which AI tool?', 'What may it do?', 'Whose key?']) {
      await expect(page.getByText(check)).toBeVisible()
    }
    await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Recent activity' })).toBeVisible()
  })
})
