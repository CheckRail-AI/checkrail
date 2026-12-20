import { test, expect } from '@playwright/test'
import { signIn } from './sign-in'

const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? 'admin@acme.local'

// Needs the API (GATEWAY_ALLOW_LOOPBACK_UPSTREAMS=1), the gateway and `node scripts/mock-http-mcp.mjs <port>`.
test.describe('Add connector', () => {
  test.skip(!process.env.RUN_E2E || !process.env.MOCK_MCP_URL, 'Set RUN_E2E=1 and MOCK_MCP_URL with API, gateway and the mock running')

  test('six steps: pick, sign-in, test, policy, access, enable', async ({ page }) => {
    const slug = `e2e-${Date.now().toString(36)}`
    const name = `E2E ${slug}`
    await signIn(page, ADMIN_EMAIL)

    await page.goto('/connectors/new')
    await page.getByLabel('Or paste a remote MCP server URL').fill(process.env.MOCK_MCP_URL!)
    await page.getByLabel('Name', { exact: true }).fill(name)
    await page.getByLabel('Id (used in tool names)').fill(slug)
    await page.getByLabel('Sign-in', { exact: true }).selectOption('none')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByText('No sign-in: the server is called without a credential.')).toBeVisible()

    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByText('tools found')).toBeVisible()

    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByText('has no safety annotation')).toBeVisible()
    await page.getByRole('button', { name: /^Custom/ }).click()
    await page.getByLabel('Search tools').fill('ech')
    await page.getByRole('checkbox', { name: /^echo/ }).uncheck()
    await expect(page.getByRole('checkbox', { name: /^echo/ })).not.toBeChecked()

    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('checkbox', { name: /All members/ }).check()
    await expect(page.getByText('will be able to use')).toBeVisible()

    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Skip for now' }).first().click()
    await expect(page.getByRole('heading', { name: 'Review & enable' })).toBeVisible()
    await page.getByRole('button', { name: 'Enable for all members' }).click()
    await expect(page.getByRole('heading', { name: new RegExp(`${name} is live`) })).toBeVisible()

    await page.getByRole('link', { name: `Open ${name}` }).click()
    await expect(page.getByText('Enabled', { exact: true })).toBeVisible()
    await page.goto('/policies')
    await expect(page.getByRole('row', { name: new RegExp(`${name}.*echo.*All members`) })).toBeVisible()

    // Change URL (ADR-0022 §4): the new url takes effect and the test panel runs against it once, not in a loop.
    const moved = `${process.env.MOCK_MCP_URL!.replace(/\/$/, '')}/moved`
    let tests = 0
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith(`/v1/connectors/${slug}/test`)) tests++
    })
    await page.goto(`/connectors/${slug}`)
    await page.getByRole('button', { name: 'Change URL' }).click()
    await page.getByLabel('New URL').fill(moved)
    await page.getByRole('dialog').getByRole('button', { name: 'Change URL' }).click()
    await expect(page.getByText(/^URL changed to/)).toBeVisible()
    await expect(page.getByText('tools found')).toBeVisible()
    await page.waitForTimeout(3000)
    expect(tests).toBeLessThanOrEqual(2) // 2 in dev: React StrictMode runs effects twice.
  })
})
