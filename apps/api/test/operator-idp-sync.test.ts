import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { describe, it } from 'node:test'

process.env.DATABASE_URL ??= 'postgresql://mcpe:mcpe@localhost:5433/mcpe'
process.env.BETTER_AUTH_SECRET ??= 'test-secret'
process.env.DEVICE_JWT_SECRET ??= 'test-device-secret'

const execFileAsync = promisify(execFile)

const {
  extractIdpGroups,
  isReservedOperatorProviderId,
  operatorSyncDecision,
} = await import('../src/lib/operator-idp-sync.js')

describe('extractIdpGroups', () => {
  it('reads array groups claim', () => {
    assert.deepEqual(extractIdpGroups({ groups: ['checkrail-operators', 'staff'] }), [
      'checkrail-operators',
      'staff',
    ])
  })

  it('reads comma-separated string claim', () => {
    assert.deepEqual(extractIdpGroups({ memberOf: 'checkrail-operators, staff' }), [
      'checkrail-operators',
      'staff',
    ])
  })

  it('returns empty when no group claim', () => {
    assert.deepEqual(extractIdpGroups({ email: 'a@b.com' }), [])
  })
})

describe('operatorSyncDecision', () => {
  const base = {
    requiredGroup: 'checkrail-operators',
    operatorProviderId: 'checkrail-okta',
    providerId: 'checkrail-okta',
    expectedOrganizationId: 'org-vendor',
    organizationId: 'org-vendor',
    expectedIssuer: 'https://vendor.okta.com/oauth2/default',
    issuer: 'https://vendor.okta.com/oauth2/default',
  }

  it('grants and revokes only through the pinned vendor operator provider', () => {
    assert.equal(operatorSyncDecision({ ...base, groups: ['checkrail-operators'] }), 'grant')
    assert.equal(operatorSyncDecision({ ...base, issuer: 'https://vendor.okta.com/oauth2/default/', groups: ['checkrail-operators'] }), 'grant')
    assert.equal(operatorSyncDecision({ ...base, groups: ['staff'] }), 'revoke')
  })

  it("ignores another org's provider, org mismatch, or issuer mismatch", () => {
    assert.equal(operatorSyncDecision({ ...base, providerId: 'evil-idp', groups: ['checkrail-operators'] }), 'ignore')
    assert.equal(operatorSyncDecision({ ...base, providerId: 'evil-idp', groups: [] }), 'ignore', 'no revoke either')
    assert.equal(operatorSyncDecision({ ...base, organizationId: 'org-tenant', groups: ['checkrail-operators'] }), 'ignore')
    assert.equal(operatorSyncDecision({ ...base, organizationId: null, groups: ['checkrail-operators'] }), 'ignore')
    assert.equal(operatorSyncDecision({ ...base, issuer: 'https://evil.idp.example', groups: ['checkrail-operators'] }), 'ignore')
    assert.equal(operatorSyncDecision({ ...base, issuer: null, groups: ['checkrail-operators'] }), 'ignore')
  })

  it('does nothing until group, provider, org, and issuer are all configured', () => {
    assert.equal(operatorSyncDecision({ ...base, operatorProviderId: undefined, groups: ['checkrail-operators'] }), 'ignore')
    assert.equal(operatorSyncDecision({ ...base, requiredGroup: undefined, groups: ['checkrail-operators'] }), 'ignore')
    assert.equal(operatorSyncDecision({ ...base, expectedOrganizationId: null, groups: ['checkrail-operators'] }), 'ignore')
    assert.equal(operatorSyncDecision({ ...base, expectedIssuer: null, groups: ['checkrail-operators'] }), 'ignore')
  })
})

describe('reserved operator SSO provider checks', () => {
  it('reserves the provider ID for every org except PLATFORM_OPERATOR_SSO_ORG_ID', () => {
    const opts = { operatorProviderId: 'checkrail-okta', operatorOrgId: 'org-vendor' }
    assert.equal(isReservedOperatorProviderId('checkrail-okta', 'org-tenant', opts), true)
    assert.equal(isReservedOperatorProviderId('CHECKRAIL-OKTA', 'org-tenant', opts), true)
    assert.equal(isReservedOperatorProviderId('checkrail-okta', undefined, opts), true)
    assert.equal(isReservedOperatorProviderId('checkrail-okta', 'org-vendor', opts), false)
    assert.equal(isReservedOperatorProviderId('tenant-okta', 'org-tenant', opts), false)
    assert.equal(isReservedOperatorProviderId('checkrail-okta', 'org-tenant', { operatorProviderId: undefined, operatorOrgId: undefined }), false)
  })

  it('fails fast in env.ts if PLATFORM_OPERATOR_SSO_PROVIDER_ID is set without PLATFORM_OPERATOR_SSO_ORG_ID, and boots cleanly when both are set', async () => {
    const cwd = new URL('..', import.meta.url)
    await assert.rejects(
      execFileAsync(process.execPath, ['--import', 'tsx', '-e', "await import('./src/env.js')"], {
        cwd,
        env: {
          ...process.env,
          PLATFORM_OPERATOR_SSO_PROVIDER_ID: 'checkrail-okta',
          PLATFORM_OPERATOR_SSO_ORG_ID: '',
        },
        timeout: 15_000,
      }),
      /PLATFORM_OPERATOR_SSO_ORG_ID is required/,
    )

    // With both set, app.ts boots without crashing even before the vendor org registers the provider row.
    const booted = await execFileAsync(process.execPath, ['--import', 'tsx', '-e', "await import('./src/app.js')"], {
      cwd,
      env: {
        ...process.env,
        PLATFORM_OPERATOR_SSO_PROVIDER_ID: `not-registered-yet-${Date.now()}`,
        PLATFORM_OPERATOR_SSO_ORG_ID: 'org-vendor',
      },
      timeout: 15_000,
    })
    assert.equal(booted.stderr.includes('not registered'), false)
  })
})

describe('commercialSummary provider ids', () => {
  it('omits stripe and install ids for org admins by default', async () => {
    const { commercialSummary } = await import('../src/lib/commercial.js')
    type OrganizationCommercial = import('../src/generated/client.js').OrganizationCommercial
    const row = {
      organizationId: 'org1',
      status: 'active',
      deploymentMode: 'cloud',
      planTier: 'team',
      seatLimit: 75,
      trialEndsAt: null,
      graceEndsAt: null,
      stripeCustomerId: 'cus_123',
      stripeSubscriptionId: 'sub_456',
      licenseExpiresAt: null,
      selfHostedInstallId: 'install-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as OrganizationCommercial

    const summary = commercialSummary(row, 1, 0)
    assert.equal('stripeCustomerId' in summary, false)
    assert.equal('selfHostedInstallId' in summary, false)

    const operator = commercialSummary(row, 1, 0, { includeProviderIds: true })
    assert.equal(operator.stripeCustomerId, 'cus_123')
    assert.equal(operator.selfHostedInstallId, 'install-1')
  })
})
