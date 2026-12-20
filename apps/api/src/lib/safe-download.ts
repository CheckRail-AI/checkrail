/** Allowlist for download basenames — blocks header injection via `"`, `\r`, `\n`, `\`. */
const SAFE_BASENAME = /^[\w.-]+$/

export function safeDownloadBasename(input: string, fallback = 'device'): string {
  const stripped = input.replace(/["\r\n\\]/g, '')
  const sanitized = stripped.replace(/[^\w.-]/g, '_').slice(0, 200)
  if (sanitized.length > 0 && SAFE_BASENAME.test(sanitized)) return sanitized
  return fallback
}

/** RFC 5987 Content-Disposition for attachment downloads. */
export function contentDispositionAttachment(filename: string): string {
  const safe = safeDownloadBasename(filename.replace(/\.csv$/i, ''), 'device')
  const full = `${safe}-inventory.csv`
  return `attachment; filename="${full}"; filename*=UTF-8''${encodeURIComponent(full)}`
}

/** Hostname at device registration — same allowlist as download basenames. */
export const DEVICE_HOSTNAME_PATTERN = /^[\w.-]+$/
