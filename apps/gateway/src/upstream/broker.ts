import {
  clientCredentialsToken,
  clientSecretAad,
  connectorHeadersAad,
  open,
  orgDataKey,
  orgTokenAad,
  refreshTokens,
  resourceFor,
  safeFetch,
  seal,
  tokenAad,
  UpstreamOAuthError,
  type DataKeyStore,
  type Fetch,
  type UpstreamTokens,
} from '@checkrail-ai/credential-broker'
import type { UpstreamAuth } from '@checkrail-ai/manifest-schema'
import { prisma } from '../db.js'
import { env } from '../env.js'

/**
 * Credential broker, gateway half (ADR-0020):
 * - `oauth`: find the Member's linked account, refresh when near expiry, inject Bearer token.
 * - `client_credentials`: fetch & cache an org-scoped access token on `UpstreamOAuthApp`.
 * - `static_headers`: decrypt org-shared request headers on `McpServer`.
 * Secret values never leave this process except to the provider's token endpoint and the upstream itself.
 */
export type BrokeredToken =
  | { kind: 'linked'; accessToken: string; headers?: Record<string, string> }
  | { kind: 'not_linked'; reason: 'not_linked' | 'not_configured' | 'disabled' }

const REFRESH_SKEW_MS = 60_000
const LAST_USED_THROTTLE_MS = 5 * 60_000
const TOKEN_HTTP_TIMEOUT_MS = 10_000

const boundedFetch = (baseFetch: Fetch): Fetch => (url, init) => {
  const timeout = AbortSignal.timeout(TOKEN_HTTP_TIMEOUT_MS)
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
  return baseFetch(url, { ...init, signal })
}

export interface AccountLockOps {
  saveTokens(
    accountId: string,
    data: {
      accessTokenCiphertext: Uint8Array<ArrayBuffer>
      refreshTokenCiphertext?: Uint8Array<ArrayBuffer>
      accessTokenExpiresAt: Date | null
    },
  ): Promise<void>
  dropAccount(account: LinkedAccountRow, reason: string): Promise<void>
}

export interface AppLockOps {
  saveAppToken(
    appId: string,
    data: {
      accessTokenCiphertext: Uint8Array<ArrayBuffer>
      accessTokenExpiresAt: Date | null
    },
  ): Promise<void>
}

interface LinkedAccountRow {
  id: string
  organizationId: string
  memberId: string
  appId: string
  accessTokenCiphertext: Uint8Array | null
  refreshTokenCiphertext: Uint8Array | null
  accessTokenExpiresAt: Date | null
  lastUsedAt: Date | null
}

export interface UpstreamAppRow {
  id: string
  organizationId: string
  mcpServerId: string
  clientId: string
  clientSecretCiphertext: Uint8Array | null
  tokenEndpoint: string
  revocationEndpoint: string | null
  tokenEndpointAuthMethod?: string
  scopes: string[]
  accessTokenCiphertext?: Uint8Array | null
  accessTokenExpiresAt?: Date | null
}

export interface BrokerDeps {
  kek: Buffer | undefined
  keyStore: DataKeyStore
  fetch: Fetch
  loadApp(organizationId: string, mcpServerId: string): Promise<UpstreamAppRow | null>
  loadAccount(memberId: string, appId: string): Promise<LinkedAccountRow | null>
  /**
   * Run `refresh` for one account with no other gateway instance doing the
   * same (a Postgres advisory lock in production), re-reading the row once
   * the lock is held. Optional `txOps` binds writes to the same transaction
   * connection so callbacks never check out a second pool connection.
   */
  withAccountLock<T>(accountId: string, fn: (fresh: LinkedAccountRow | null, txOps?: AccountLockOps) => Promise<T>): Promise<T>
  saveTokens(accountId: string, data: { accessTokenCiphertext: Uint8Array<ArrayBuffer>; refreshTokenCiphertext?: Uint8Array<ArrayBuffer>; accessTokenExpiresAt: Date | null }): Promise<void>
  dropAccount(account: LinkedAccountRow, reason: string): Promise<void>
  touch(accountId: string): Promise<void>
  now(): Date
  withAppLock?<T>(appId: string, fn: (fresh: UpstreamAppRow | null, txOps?: AppLockOps) => Promise<T>): Promise<T>
  saveAppToken?(appId: string, data: { accessTokenCiphertext: Uint8Array<ArrayBuffer>; accessTokenExpiresAt: Date | null }): Promise<void>
  loadConnectorHeaders?(organizationId: string, mcpServerId: string): Promise<{ headersCiphertext: Uint8Array | null } | null>
}

// Single-flight per linked account or org OAuth app within this process; the DB lock covers other instances.
const inFlight = new Map<string, Promise<BrokeredToken>>()

export async function brokeredToken(
  organizationId: string,
  memberId: string,
  upstream: { id: string; url?: string; auth?: UpstreamAuth },
  deps: BrokerDeps = brokerDeps,
): Promise<BrokeredToken> {
  if (upstream.auth?.type === 'static_headers') {
    if (!deps.kek) return { kind: 'not_linked', reason: 'disabled' }
    const loadHeaders = deps.loadConnectorHeaders ?? brokerDeps.loadConnectorHeaders!
    const row = await loadHeaders(organizationId, upstream.id)
    if (!row?.headersCiphertext) return { kind: 'not_linked', reason: 'not_configured' }
    const key = await orgDataKey(deps.kek, organizationId, deps.keyStore)
    const headers = JSON.parse(
      open(key, row.headersCiphertext, connectorHeadersAad({ organizationId, mcpServerId: upstream.id })).toString('utf8'),
    ) as Record<string, string>
    return { kind: 'linked', accessToken: '', headers }
  }

  if (upstream.auth?.type === 'client_credentials') {
    if (!deps.kek) return { kind: 'not_linked', reason: 'disabled' }
    const app = await deps.loadApp(organizationId, upstream.id)
    if (!app?.clientSecretCiphertext) return { kind: 'not_linked', reason: 'not_configured' }
    const key = await orgDataKey(deps.kek, organizationId, deps.keyStore)
    const freshApp = (row: UpstreamAppRow) =>
      Boolean(
        row.accessTokenCiphertext &&
          (!row.accessTokenExpiresAt || row.accessTokenExpiresAt.getTime() - REFRESH_SKEW_MS > deps.now().getTime()),
      )
    const decryptApp = (row: UpstreamAppRow): BrokeredToken => ({
      kind: 'linked',
      accessToken: open(key, row.accessTokenCiphertext!, orgTokenAad(app)).toString('utf8'),
    })
    if (freshApp(app)) return decryptApp(app)

    const lockKey = `cc:${app.id}`
    const pending = inFlight.get(lockKey)
    if (pending) return pending
    const withAppLock = deps.withAppLock ?? (async (_id, fn) => fn(await deps.loadApp(organizationId, upstream.id)))
    const saveAppToken = deps.saveAppToken ?? (async () => {})
    const requestedScopes = upstream.auth.scopes ?? app.scopes
    const run = withAppLock(app.id, async (current, txOps) => {
      if (!current?.clientSecretCiphertext) return { kind: 'not_linked', reason: 'not_configured' } as const
      if (freshApp(current)) return decryptApp(current)
      const clientSecret = open(key, current.clientSecretCiphertext, clientSecretAad(app)).toString('utf8')
      let tokens: UpstreamTokens
      try {
        tokens = await clientCredentialsToken(
          {
            clientId: current.clientId,
            clientSecret,
            tokenEndpoint: current.tokenEndpoint,
            revocationEndpoint: current.revocationEndpoint,
            authMethod: current.tokenEndpointAuthMethod,
          },
          { resource: await resourceFor(upstream.url ?? '', boundedFetch(deps.fetch)), scopes: requestedScopes },
          boundedFetch(deps.fetch),
          deps.now(),
        )
      } catch (error) {
        if (
          error instanceof UpstreamOAuthError &&
          (error.code === 'invalid_client' ||
            error.code === 'invalid_grant' ||
            error.code === 'unauthorized_client' ||
            error.code === 'invalid_scope')
        ) {
          return { kind: 'not_linked', reason: 'not_configured' } as const
        }
        throw error
      }
      await (txOps?.saveAppToken ?? saveAppToken)(current.id, {
        accessTokenCiphertext: new Uint8Array(seal(key, tokens.accessToken, orgTokenAad(app))),
        // ponytail: a token without expires_in gets a 1h lifetime, so a revoked one stops replaying; upgrade path: evict on upstream 401.
        accessTokenExpiresAt: tokens.expiresAt ?? new Date(deps.now().getTime() + 60 * 60_000),
      })
      return { kind: 'linked', accessToken: tokens.accessToken } as const
    }).finally(() => inFlight.delete(lockKey))
    inFlight.set(lockKey, run)
    return run
  }

  if (!deps.kek) return { kind: 'not_linked', reason: 'disabled' }
  const app = await deps.loadApp(organizationId, upstream.id)
  if (!app) return { kind: 'not_linked', reason: 'not_configured' }
  const account = await deps.loadAccount(memberId, app.id)
  if (!account?.accessTokenCiphertext) return { kind: 'not_linked', reason: 'not_linked' }

  const key = await orgDataKey(deps.kek, organizationId, deps.keyStore)
  const fresh = (row: LinkedAccountRow) =>
    row.accessTokenCiphertext &&
    (!row.accessTokenExpiresAt || row.accessTokenExpiresAt.getTime() - REFRESH_SKEW_MS > deps.now().getTime())
  const decrypt = (row: LinkedAccountRow): BrokeredToken => ({
    kind: 'linked',
    accessToken: open(key, row.accessTokenCiphertext!, tokenAad(row, 'access')).toString('utf8'),
  })

  if (fresh(account)) {
    if (!account.lastUsedAt || deps.now().getTime() - account.lastUsedAt.getTime() > LAST_USED_THROTTLE_MS) {
      void deps.touch(account.id).catch(() => {})
    }
    return decrypt(account)
  }
  if (!account.refreshTokenCiphertext) {
    await deps.dropAccount(account, 'expired_without_refresh_token')
    return { kind: 'not_linked', reason: 'not_linked' }
  }

  const pending = inFlight.get(account.id)
  if (pending) return pending
  const run = deps
    .withAccountLock(account.id, async (current, txOps) => {
      if (!current?.accessTokenCiphertext) return { kind: 'not_linked', reason: 'not_linked' } as const
      // Another instance refreshed while we waited for the lock: use its token.
      if (fresh(current)) return decrypt(current)
      if (!current.refreshTokenCiphertext) {
        await (txOps?.dropAccount ?? deps.dropAccount)(current, 'expired_without_refresh_token')
        return { kind: 'not_linked', reason: 'not_linked' } as const
      }
      const clientSecret = app.clientSecretCiphertext
        ? open(key, app.clientSecretCiphertext, clientSecretAad(app)).toString('utf8')
        : null
      let tokens: UpstreamTokens
      try {
        tokens = await refreshTokens(
          {
            clientId: app.clientId,
            clientSecret,
            tokenEndpoint: app.tokenEndpoint,
            revocationEndpoint: app.revocationEndpoint,
            authMethod: app.tokenEndpointAuthMethod,
          },
          {
            refreshToken: open(key, current.refreshTokenCiphertext, tokenAad(current, 'refresh')).toString('utf8'),
            resource: await resourceFor(upstream.url ?? '', boundedFetch(deps.fetch)),
            scopes: app.scopes,
          },
          boundedFetch(deps.fetch),
          deps.now(),
        )
      } catch (error) {
        if (error instanceof UpstreamOAuthError && error.code === 'invalid_grant') {
          await (txOps?.dropAccount ?? deps.dropAccount)(current, 'refresh_rejected')
          return { kind: 'not_linked', reason: 'not_linked' } as const
        }
        throw error
      }
      await (txOps?.saveTokens ?? deps.saveTokens)(current.id, {
        accessTokenCiphertext: new Uint8Array(seal(key, tokens.accessToken, tokenAad(current, 'access'))),
        // Providers that rotate refresh tokens send a new one; others keep the old.
        ...(tokens.refreshToken
          ? { refreshTokenCiphertext: new Uint8Array(seal(key, tokens.refreshToken, tokenAad(current, 'refresh'))) }
          : {}),
        accessTokenExpiresAt: tokens.expiresAt,
      })
      return { kind: 'linked', accessToken: tokens.accessToken } as const
    })
    .finally(() => inFlight.delete(account.id))
  inFlight.set(account.id, run)
  return run
}

const accountSelect = {
  id: true,
  organizationId: true,
  memberId: true,
  appId: true,
  accessTokenCiphertext: true,
  refreshTokenCiphertext: true,
  accessTokenExpiresAt: true,
  lastUsedAt: true,
} as const

type DropAccountClient = Pick<typeof prisma, 'linkedAccount' | 'auditLog'>

async function dropAccountWith(db: DropAccountClient, account: LinkedAccountRow, reason: string): Promise<void> {
  // A dead refresh token cannot be revoked anyway; delete it and audit, never with a value.
  await db.linkedAccount.deleteMany({ where: { id: account.id } })
  await db.auditLog.create({
    data: {
      organizationId: account.organizationId,
      actorType: 'system',
      action: 'linked_account.revoke',
      targetType: 'linked_account',
      targetId: account.id,
      metadata: { memberId: account.memberId, reason, providerRevoked: false },
    },
  })
}

export const brokerDeps: BrokerDeps = {
  kek: env.credentialKek,
  keyStore: {
    load: async (organizationId) => (await prisma.orgDataKey.findUnique({ where: { organizationId } }))?.wrappedKey ?? null,
    createIfAbsent: async (organizationId, wrapped) => {
      await prisma.orgDataKey.createMany({ data: [{ organizationId, wrappedKey: new Uint8Array(wrapped) }], skipDuplicates: true })
    },
  },
  fetch: safeFetch,
  loadApp: (organizationId, mcpServerId) =>
    prisma.upstreamOAuthApp.findUnique({ where: { organizationId_mcpServerId: { organizationId, mcpServerId } } }),
  loadAccount: (memberId, appId) =>
    prisma.linkedAccount.findUnique({ where: { memberId_appId: { memberId, appId } }, select: accountSelect }),
  // ponytail: holds a pooled connection for the length of one provider call (≤10 s).
  // All reads and writes inside the callback use `tx` so no second pool connection is acquired.
  // Upgrade path at scale: a refresh queue, or Redis locks.
  withAccountLock: (accountId, fn) =>
    prisma.$transaction(
      async (tx) => {
        // Longer than one provider token call (10 s) a lock holder may be waiting on; within the 30 s transaction.
        await tx.$executeRaw`SET LOCAL lock_timeout = '12s'`
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${accountId}))`
        const fresh = await tx.linkedAccount.findUnique({ where: { id: accountId }, select: accountSelect })
        return fn(fresh, {
          saveTokens: async (id, data) => {
            await tx.linkedAccount.update({ where: { id }, data: { ...data, lastUsedAt: new Date() } })
          },
          dropAccount: (account, reason) => dropAccountWith(tx, account, reason),
        })
      },
      { timeout: 30_000, maxWait: 15_000 },
    ),
  saveTokens: async (accountId, data) => {
    await prisma.linkedAccount.update({ where: { id: accountId }, data: { ...data, lastUsedAt: new Date() } })
  },
  dropAccount: (account, reason) => dropAccountWith(prisma, account, reason),
  touch: async (accountId) => {
    await prisma.linkedAccount.update({ where: { id: accountId }, data: { lastUsedAt: new Date() } })
  },
  now: () => new Date(),
  withAppLock: (appId, fn) =>
    prisma.$transaction(
      async (tx) => {
        // Longer than one provider token call (10 s) a lock holder may be waiting on; within the 30 s transaction.
        await tx.$executeRaw`SET LOCAL lock_timeout = '12s'`
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cc:${appId}`}))`
        const fresh = await tx.upstreamOAuthApp.findUnique({ where: { id: appId } })
        return fn(fresh, {
          saveAppToken: async (id, data) => {
            await tx.upstreamOAuthApp.update({ where: { id }, data })
          },
        })
      },
      { timeout: 30_000, maxWait: 15_000 },
    ),
  saveAppToken: async (appId, data) => {
    await prisma.upstreamOAuthApp.update({ where: { id: appId }, data })
  },
  loadConnectorHeaders: (organizationId, mcpServerId) =>
    prisma.mcpServer.findUnique({
      where: { organizationId_slug: { organizationId, slug: mcpServerId } },
      select: { headersCiphertext: true },
    }),
}
