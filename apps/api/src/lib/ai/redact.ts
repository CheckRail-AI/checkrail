import { looksLikeRawSecret } from '@checkrail-ai/manifest-schema'
import { AiRedactionError } from './errors.js'

const KEYCHAIN_REF = /\$\{KEYCHAIN:[^}]+\}/
/** JWT-shaped bearer tokens (device access / MCP). */
const JWTISH = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/
/** Better Auth session cookie material. */
const SESSION_COOKIE = /\bbetter-auth\.session_token\b/i

function inspectString(value: string, path: string): void {
  if (KEYCHAIN_REF.test(value)) {
    throw new AiRedactionError(path, `AI request rejected: keychain reference at ${path}`)
  }
  if (looksLikeRawSecret(value)) {
    throw new AiRedactionError(path, `AI request rejected: raw secret pattern at ${path}`)
  }
  if (JWTISH.test(value)) {
    throw new AiRedactionError(path, `AI request rejected: token-like value at ${path}`)
  }
  if (SESSION_COOKIE.test(value)) {
    throw new AiRedactionError(path, `AI request rejected: session material at ${path}`)
  }
}

function walk(value: unknown, path: string): void {
  if (typeof value === 'string') {
    inspectString(value, path || '/')
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => walk(item, `${path}/${i}`))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      walk(child, `${path}/${key}`)
    }
  }
}

/** Hard reject — never warn. Call before any provider network I/O. */
export function assertAiInputSafe(input: Record<string, unknown>): void {
  walk(input, '')
}
