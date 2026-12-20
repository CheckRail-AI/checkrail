/** ASCII control characters (browsers strip tab/CR/LF when parsing URLs) and backslashes. */
const UNSAFE_NEXT_CHARS = new RegExp('[\\u0000-\\u001f\\\\]')

/**
 * Same-origin path to return to after login (e.g. a review deep link). Resolved with the
 * URL parser, since a string check alone lets `/%09/evil.com` leave the site.
 */
export function safeNextPath(next: string | null, origin: string): string {
  if (!next || !next.startsWith('/') || UNSAFE_NEXT_CHARS.test(next)) return '/'
  try {
    const url = new URL(next, origin)
    if (url.origin !== origin) return '/'
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return '/'
  }
}

export function nextPathFromLocation(): string {
  return safeNextPath(new URLSearchParams(window.location.search).get('next'), window.location.origin)
}
