import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5433/test'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const { signInRefusal, resetRefusal, signUpRefusal } = await import('../src/lib/onboarding.js')

const now = new Date('2026-10-25T12:00:00Z')
const pending = { email: 'jane@acme.com', status: 'pending', expiresAt: new Date('2026-10-26T12:00:00Z') }
const base = { email: 'jane@acme.com', invitation: null, ssoDomain: false, firstAccount: false, openSignup: false, now }

describe('signUpRefusal', () => {
  it('needs an invitation once anyone has an account', () => {
    assert.equal(signUpRefusal(base), 'invitation_required')
  })

  it('accepts a pending invitation for that exact email, case-insensitively', () => {
    assert.equal(signUpRefusal({ ...base, email: ' Jane@Acme.com', invitation: pending }), null)
  })

  it('refuses someone else’s, an expired or a used invitation', () => {
    assert.equal(signUpRefusal({ ...base, email: 'mallory@acme.com', invitation: pending }), 'invitation_required')
    assert.equal(signUpRefusal({ ...base, invitation: { ...pending, expiresAt: new Date('2026-10-24T00:00:00Z') } }), 'invitation_required')
    assert.equal(signUpRefusal({ ...base, invitation: { ...pending, status: 'accepted' } }), 'invitation_required')
  })

  it('lets the first account on an empty install, and dev open sign-up, through', () => {
    assert.equal(signUpRefusal({ ...base, firstAccount: true }), null)
    assert.equal(signUpRefusal({ ...base, openSignup: true }), null)
  })

  it('never creates a password account on an SSO domain', () => {
    assert.equal(signUpRefusal({ ...base, invitation: pending, ssoDomain: true }), 'sso_domain')
    assert.equal(signUpRefusal({ ...base, openSignup: true, ssoDomain: true }), 'sso_domain')
  })
})

describe('resetRefusal', () => {
  const member = { ssoManaged: false, isAdmin: false, otherActiveOrganizations: 0 }

  it('lets an org admin reset a plain Member who belongs only to their org', () => {
    assert.equal(resetRefusal(member, 'org_admin'), null)
  })

  it('stops an org admin at other admins and at people in other orgs', () => {
    assert.equal(resetRefusal({ ...member, isAdmin: true }, 'org_admin'), 'target_is_admin')
    assert.equal(resetRefusal({ ...member, otherActiveOrganizations: 1 }, 'org_admin'), 'member_of_other_organizations')
  })

  it('lets the operator reset anyone not on SSO', () => {
    assert.equal(resetRefusal({ ssoManaged: false, isAdmin: true, otherActiveOrganizations: 3 }, 'operator'), null)
    assert.equal(resetRefusal({ ...member, ssoManaged: true }, 'operator'), 'sso_managed')
    assert.equal(resetRefusal({ ...member, ssoManaged: true }, 'org_admin'), 'sso_managed')
  })
})

describe('signInRefusal (Google, email link)', () => {
  it('refuses an unverified Google email and an SSO domain, new or returning', () => {
    assert.equal(signInRefusal({ emailVerified: false, newUser: false, signUp: base }), 'email_not_verified')
    assert.equal(signInRefusal({ emailVerified: true, newUser: false, signUp: { ...base, ssoDomain: true } }), 'sso_domain')
  })

  it('lets an existing user in, and a new one only with an invitation', () => {
    assert.equal(signInRefusal({ emailVerified: true, newUser: false, signUp: base }), null)
    assert.equal(signInRefusal({ emailVerified: true, newUser: true, signUp: base }), 'invitation_required')
    assert.equal(signInRefusal({ emailVerified: true, newUser: true, signUp: { ...base, invitation: pending } }), null)
  })
})
