import { test, expect, type Page } from '@playwright/test'
import { signIn } from './sign-in'

const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? 'admin@acme.local'
const API = process.env.API_URL ?? 'http://localhost:3001'
const ORIGIN = process.env.ADMIN_URL ?? 'http://localhost:3000'
const IDS = ['brevo', 'brevo-eu', 'brevo-uk']

// Only drafts can be deleted, and this test makes nothing else.
async function removeDrafts(page: Page) {
  for (const id of IDS) await page.request.delete(`${API}/v1/connectors/${id}`, { headers: { origin: ORIGIN } })
}

async function saveKey(page: Page, key: string) {
  // The Marketplace entry's own label, not the generic "Token".
  await page.getByLabel('MCP server API key').fill(key)
  await page.getByRole('button', { name: /^Save/ }).click()
  await expect(page.getByText('encrypted').first()).toBeVisible()
}

test.describe('Add the same Marketplace connector twice', () => {
  test.skip(!process.env.RUN_E2E, 'Set RUN_E2E=1 with the API running and seeded')

  test('a copy gets its own name, id and key, with the entry’s labels', async ({ page }) => {
    await signIn(page, ADMIN_EMAIL)
    await removeDrafts(page)
    try {
      await page.goto('/marketplace')
      await page.getByRole('link', { name: 'Brevo', exact: true }).click()
      await saveKey(page, 'first-key')

      await page.goto('/marketplace')
      await page.getByRole('link', { name: 'Add another Brevo' }).click()
      await expect(page.getByRole('heading', { name: 'Add another Brevo' })).toBeVisible()
      const name = page.getByLabel('Name', { exact: true })
      const id = page.getByLabel('Id (used in tool names)')
      const next = page.getByRole('button', { name: 'Continue' })
      await expect(name).toHaveValue('Brevo 2')
      await expect(id).toHaveValue('brevo-2')
      await name.fill('Brevo EU')
      await expect(id).toHaveValue('brevo-eu')
      await id.fill('brevo')
      await expect(page.getByText('A connector with the id “brevo” already exists.')).toBeVisible()
      await expect(next).toBeDisabled()
      // An id edited by hand no longer follows the name.
      await id.fill('brevo-uk')
      await name.fill('Brevo UK')
      await expect(id).toHaveValue('brevo-uk')
      await next.click()
      await saveKey(page, 'second-key')

      // Both are on the tile, each with its own page and the entry's labels there.
      await page.goto('/marketplace')
      const mine = page.getByRole('list', { name: 'Your Brevo connectors' })
      await expect(mine.getByRole('listitem')).toHaveCount(2)
      await mine.getByRole('link', { name: 'Brevo UK' }).click()
      await expect(page).toHaveURL(/\/connectors\/brevo-uk$/)
      await page.getByRole('tab', { name: 'Sign-in' }).click()
      await page.getByRole('button', { name: 'Replace' }).click()
      await expect(page.getByLabel('MCP server API key')).toBeVisible()
    } finally {
      await removeDrafts(page)
    }
  })
})
