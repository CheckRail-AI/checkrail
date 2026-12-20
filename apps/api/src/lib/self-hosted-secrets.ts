const PLACEHOLDER_PATTERNS = [
  'change-me',
  'replace-with',
  'dev-only',
  'smoke-build-only',
  'changeme',
  'placeholder',
  'dev-secret',
  'test-secret',
  'your-secret',
  'example-secret',
  'dev-blob-secret',
] as const

export function isPlaceholderSecret(value: string): boolean {
  const lower = value.toLowerCase()
  return PLACEHOLDER_PATTERNS.some((pattern) => lower.includes(pattern))
}

export function assertStrongSecret(name: string, value: string, modeLabel = 'production'): void {
  if (isPlaceholderSecret(value)) {
    throw new Error(
      `${name} must be a unique secret — do not use .env.example placeholders on ${modeLabel}`,
    )
  }
  if (value.length < 32) {
    throw new Error(`${name} must be at least 32 characters for ${modeLabel}`)
  }
}

export function isLocalhostOrigin(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase()
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '127.0.0.1' ||
      host === '[::1]' ||
      host === '::1'
    )
  } catch {
    return true
  }
}

export interface ProductionSecretsInput {
  betterAuthSecret: string
  deviceJwtSecret: string
  blobSigningSecret?: string
  connectorHostSecret?: string
  platformBootstrapSecret?: string
}

/** Reject weak, placeholder, or reused secrets in production (cloud & self_hosted) and self_hosted installs. */
export function assertProductionSecrets(
  secrets: ProductionSecretsInput,
  modeLabel = 'production',
): void {
  const seen = new Map<string, string>()
  for (const [name, value] of Object.entries(secrets)) {
    if (value === undefined) continue
    assertStrongSecret(name, value, modeLabel)
    const existing = seen.get(value)
    if (existing) {
      throw new Error(`${name} and ${existing} must be distinct for ${modeLabel}`)
    }
    seen.set(value, name)
  }
}

/** Reject .env.example placeholders, short values, and reused keys on self_hosted installs. */
export function assertSelfHostedSecrets(secrets: ProductionSecretsInput): void {
  assertProductionSecrets(secrets, 'self_hosted')
}
