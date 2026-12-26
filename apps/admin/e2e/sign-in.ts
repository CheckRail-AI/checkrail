import { expect, type Page } from '@playwright/test'

const MAILPIT = process.env.MAILPIT_URL ?? 'http://localhost:8025'

/** The newest sign-in link Mailpit (the dev mail catcher) holds for `email` since `since`. */
export async function signInLinkFor(email: string, since: number): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const search = await fetch(`${MAILPIT}/api/v1/search?limit=1&query=${encodeURIComponent(`to:"${email}" subject:"Sign in to CheckRail"`)}`)
    const { messages = [] } = (await search.json()) as { messages?: { ID: string; Created: string }[] }
    if (messages[0] && Date.parse(messages[0].Created) >= since - 1_000) {
      const message = (await (await fetch(`${MAILPIT}/api/v1/message/${messages[0].ID}`)).json()) as { Text: string }
      const link = /https?:\/\/\S+\/magic-link\/verify\S+/.exec(message.Text)?.[0]
      if (link) return link
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`no sign-in email for ${email} in Mailpit (${MAILPIT}); is the API's SMTP pointed at it?`)
}

/** No passwords: ask for an email link on /login, then open it from the inbox. */
export async function signIn(page: Page, email: string) {
  const since = Date.now()
  await page.goto('/login')
  await page.getByLabel('Email').fill(email)
  await page.getByRole('button', { name: 'Continue with email' }).click()
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
  await page.goto(await signInLinkFor(email, since))
  // Editors and security reviewers land on Connectors, admins on Home: wait for the console itself.
  await expect(page.getByRole('navigation', { name: 'Admin' })).toBeVisible({ timeout: 15_000 })
}
