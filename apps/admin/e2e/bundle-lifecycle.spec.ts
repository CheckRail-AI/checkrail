import { test, expect, type Page } from '@playwright/test'
import { signIn } from './sign-in'

const API = process.env.API_URL ?? 'http://localhost:3001'
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL ?? 'admin@acme.local'
const SECURITY_EMAIL = process.env.SEED_SECURITY_EMAIL ?? 'security@acme.local'
const EMPLOYEE_EMAIL = process.env.SEED_EMPLOYEE_EMAIL ?? 'employee@acme.local'

async function signOut(page: Page) {
  await page.getByRole('button', { name: /^Account:/ }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible({ timeout: 10_000 })
}

async function waitForValidManifest(page: Page) {
  await expect(page.getByText('Manifest is valid')).toBeVisible({ timeout: 15_000 })
}

async function openPendingReviewForVersion(page: Page, versionId: string) {
  const reviewId = await page.evaluate(
    async ({ api, versionId: vid }) => {
      const res = await fetch(`${api}/v1/review-requests?status=pending`, { credentials: 'include' })
      if (!res.ok) throw new Error(`review fetch failed: ${res.status}`)
      const { reviewRequests } = await res.json()
      const review = reviewRequests.find(
        (r: { bundleVersionId: string }) => r.bundleVersionId === vid,
      )
      if (!review) throw new Error('pending review not found for version')
      return review.id as string
    },
    { api: API, versionId },
  )
  await page.goto(`/review/${reviewId}`)
}

test.describe('bundle lifecycle', () => {
  test.skip(!process.env.RUN_E2E, 'Set RUN_E2E=1 with API + seed running')
  test.setTimeout(60_000)

  test('submit → approve → publish', async ({ page }) => {
    const slug = `e2e-${Date.now()}`
    const bundleName = 'E2E bundle'

    await signIn(page, EMPLOYEE_EMAIL)
    await page.goto('/bundles/new')
    await expect(page.getByRole('heading', { name: 'New bundle' })).toBeVisible()
    await page.getByLabel('Slug').fill(slug)
    await page.getByLabel('Display name').fill(bundleName)
    await page.getByRole('button', { name: 'Create draft' }).click()
    await expect(page.getByRole('heading', { name: new RegExp(bundleName) })).toBeVisible()
    const parts = page.url().split('/')
    const versionId = parts[parts.length - 1]!
    const bundleId = parts[parts.length - 3]!

    await waitForValidManifest(page)
    await page.getByRole('button', { name: 'Submit for security review' }).click()
    await expect(page.getByText('Submitted for security review')).toBeVisible()

    await signOut(page)
    await signIn(page, SECURITY_EMAIL)
    await openPendingReviewForVersion(page, versionId)
    await page.getByRole('button', { name: 'Approve' }).click()
    await expect(page.getByText('Approved', { exact: true })).toBeVisible()

    await signOut(page)
    await signIn(page, ADMIN_EMAIL)
    await page.goto(`/bundles/${bundleId}/versions/${versionId}`)
    await expect(page.getByRole('button', { name: 'Publish' })).toBeVisible()
    await page.getByRole('button', { name: 'Publish' }).click()
    await expect(page.getByText(/^Published/)).toBeVisible()

    const health = await fetch(`${API}/health`)
    expect(health.ok).toBeTruthy()
  })
})
