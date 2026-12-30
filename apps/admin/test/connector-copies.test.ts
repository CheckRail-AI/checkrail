import assert from 'node:assert/strict'
import { it } from 'node:test'
import { copyId, entryDefaults, entryOf } from '../src/components/connectors/types'

const mailjet = { slug: 'mailjet', name: 'Mailjet', url: 'https://host.example/mailjet/mcp' }
const mailjetEu = { slug: 'mailjet-eu', name: 'Mailjet (EU)', url: 'https://host.example/mailjet-eu/mcp' }
const catalog = [mailjet, mailjetEu]

it('a copy keeps its Marketplace entry whatever its id, even another entry’s id', () => {
  assert.equal(entryOf({ slug: 'brand-b', url: mailjet.url }, catalog), mailjet)
  assert.equal(entryOf({ slug: 'mailjet-eu', url: mailjet.url }, catalog), mailjet)
  // An entry whose URL moved on since it was added is still found by id.
  assert.equal(entryOf({ slug: 'mailjet', url: 'https://old.example/mcp' }, catalog), mailjet)
  assert.equal(entryOf({ slug: 'internal', url: 'https://mcp.internal.example' }, catalog), undefined)
})

it('a copy keeps its entry when the entry moves to a new URL on the same host', () => {
  const gmail = { slug: 'gmail', name: 'Gmail', url: 'https://gmailmcp.googleapis.com/mcp/v1self' }
  assert.equal(entryOf({ slug: 'gmail-brand-b', url: 'https://gmailmcp.googleapis.com/mcp/v1' }, [...catalog, gmail]), gmail)
  // Two entries on the host: a guess could show the wrong key labels.
  assert.equal(entryOf({ slug: 'brand-b', url: 'https://host.example/mailjet-v2/mcp' }, catalog), undefined)
})

it('names and ids for a copy step over the ones in use', () => {
  assert.deepEqual(entryDefaults(mailjet, new Set()), { slug: 'mailjet', name: 'Mailjet' })
  assert.deepEqual(entryDefaults(mailjet, new Set(['mailjet', 'mailjet-2'])), { slug: 'mailjet-3', name: 'Mailjet 3' })
  assert.equal(copyId('Stripe EU', 'stripe', new Set(['stripe'])), 'stripe-eu')
  assert.equal(copyId('Stripe EU', 'stripe', new Set(['stripe', 'stripe-eu'])), 'stripe-eu-2')
  assert.equal(copyId('日本', 'stripe', new Set(['stripe'])), 'stripe-2')
  const long = copyId('x'.repeat(100), 'stripe', new Set(['x'.repeat(63)]))
  assert.match(long, /^[a-z0-9][a-z0-9-]{0,62}$/)
})
