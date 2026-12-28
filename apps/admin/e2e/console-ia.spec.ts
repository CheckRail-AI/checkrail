import { test, expect } from '@playwright/test'
import { signIn } from './sign-in'

const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? 'admin@acme.local'

test.describe('console (the Agent Identity design)', () => {
  test.skip(!process.env.RUN_E2E, 'Set RUN_E2E=1 with API + seed running')

  test('admin sees Agent Identity first, then the licensed CheckRail Agent section', async ({ page }) => {
    await signIn(page, ADMIN_EMAIL)
    const nav = page.getByRole('navigation', { name: 'Admin' })
    for (const name of ['Home', 'Connectors', 'AI tools', 'Policies', 'Activity', 'Review', 'People', 'Devices', 'Bundles', 'Settings']) {
      await expect(nav.getByRole('link', { name, exact: true })).toBeVisible()
    }
    await expect(nav.getByText('CheckRail Agent', { exact: true })).toBeVisible()
    await nav.getByRole('link', { name: 'AI tools', exact: true }).click()
    await expect(page.getByText('1 · Your CheckRail connector URL', { exact: true })).toBeVisible()
    await page.getByRole('heading', { name: '2 · Pick the AI tool' }).waitFor()
    // Its two default entries (Client Target and hosted callback) share one tile.
    await expect(page.getByRole('button', { name: /^Antigravity/ })).toHaveCount(1)
    await page.getByRole('button', { name: /^Antigravity/ }).click()
    // Both entries are labelled "Antigravity", so each button names the exact value.
    await expect(page.getByRole('button', { name: 'Block antigravity', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Block https://antigravity.google/oauth-callback', exact: true })).toBeVisible()
    await page.getByRole('button', { name: /^Cursor/ }).click()
    await expect(page.getByRole('heading', { name: 'Cursor' })).toBeVisible()
    await expect(page.getByLabel('Connector URL', { exact: true })).toBeVisible()
  })

  test('Get started has the five steps', async ({ page }) => {
    await signIn(page, ADMIN_EMAIL)
    await page.goto('/get-started')
    for (const step of ['Sign your people in with company SSO', 'Add your first connector', 'Connect your AI tool', 'Try it yourself', 'Tell your team']) {
      await expect(page.getByText(step, { exact: true })).toBeVisible()
    }
  })

  test('an admin can skip an optional step, hide the setup guide and the welcome, and bring them back', async ({ page }) => {
    await signIn(page, ADMIN_EMAIL)
    const nav = page.getByRole('navigation', { name: 'Admin' })
    await page.goto('/get-started')
    const team = page.getByRole('listitem').filter({ hasText: 'Tell your team' })
    await team.getByRole('button', { name: /Tell your team/ }).click()
    await team.getByRole('button', { name: 'Skip this step' }).click()
    await expect(team).toContainText('skipped')
    await team.getByRole('button', { name: /Tell your team/ }).click()
    await team.getByRole('button', { name: 'Bring this step back' }).click()
    await expect(team).not.toContainText('skipped')

    await page.goto('/')
    await page.getByRole('button', { name: 'Hide guide' }).click()
    await expect(page.getByRole('progressbar', { name: 'Setup progress' })).toHaveCount(0)
    await expect(nav.getByRole('link', { name: /^Get started/ })).toHaveCount(0)
    await page.getByRole('button', { name: 'Hide welcome' }).click()
    await expect(page.getByRole('button', { name: 'Hide welcome' })).toHaveCount(0)
    // Saved to the account, not the tab.
    await page.reload()
    await expect(page.getByText('Who is asking?')).toBeVisible()
    await expect(page.getByRole('button', { name: /^Hide (guide|welcome)$/ })).toHaveCount(0)

    // Two quick toggles on a slow connection: the second must not undo the first.
    await page.route('**/v1/me/home', async (route) => {
      await new Promise((r) => setTimeout(r, 500))
      await route.continue()
    })
    await page.getByRole('button', { name: 'Customize' }).click()
    await page.getByRole('menuitemcheckbox', { name: 'Setup guide' }).click()
    await page.getByRole('menuitemcheckbox', { name: 'Welcome and stats' }).click()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: 'Hide welcome' })).toBeVisible()
    await expect(page.getByRole('progressbar', { name: 'Setup progress' })).toBeVisible()
    await expect(nav.getByRole('link', { name: /^Get started/ })).toBeVisible()
  })

  test('Connectors, Add connector and Policies open', async ({ page }) => {
    await signIn(page, ADMIN_EMAIL)
    const nav = page.getByRole('navigation', { name: 'Admin' })
    await nav.getByRole('link', { name: 'Connectors', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Connectors', exact: true })).toBeVisible()
    await page.getByRole('link', { name: 'Add connector' }).first().click()
    await expect(page.getByRole('list', { name: 'Steps' })).toContainText('Review & enable')
    await nav.getByRole('link', { name: 'Policies', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Check a call' })).toBeVisible()
  })

  test('Home map, Activity tabs, Review and My access', async ({ page }) => {
    await signIn(page, ADMIN_EMAIL)
    await expect(page.getByText('Who is asking?')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible()
    const nav = page.getByRole('navigation', { name: 'Admin' })
    await nav.getByRole('link', { name: 'Activity', exact: true }).click()
    await expect(page.getByRole('group', { name: 'Outcome' })).toContainText('Not approved')
    await page.getByRole('tab', { name: 'Audit log' }).click()
    await expect(page.getByRole('columnheader', { name: 'What' })).toBeVisible()
    await nav.getByRole('link', { name: 'Review', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Review', exact: true })).toBeVisible()
    await nav.getByRole('button', { name: /^Account:/ }).click()
    await page.getByRole('menuitem', { name: 'Profile' }).click()
    await expect(page.getByRole('heading', { name: 'Profile' })).toBeVisible()
    await expect(page.getByRole('heading', { name: /Active browser sessions/ })).toBeVisible()
    await nav.getByRole('link', { name: 'Settings', exact: true }).click()
    const settingsTabs = page.getByRole('navigation', { name: 'Settings' })
    for (const label of ['General', 'Domains', 'SSO', 'CheckRail Agent', 'Data & Privacy', 'AI Assist', 'Billing']) {
      await expect(settingsTabs.getByRole('link', { name: label, exact: true })).toBeVisible()
    }
    await nav.getByRole('button', { name: /^Account:/ }).click()
    await page.getByRole('menuitem', { name: 'View as a member' }).click()
    await expect(page.getByRole('heading', { name: 'My access' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Your connectors' })).toBeVisible()
    await page.getByRole('link', { name: 'View all activity →' }).click()
    await expect(page.getByRole('heading', { name: 'My activity' })).toBeVisible()
    await page.goto('/me/linked-accounts')
    await expect(page).toHaveURL(/\/me\/access$/)
  })
})
