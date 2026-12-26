import type { Context, MiddlewareHandler } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

/**
 * The look of the pages the API renders itself (sign-in, consent, "not approved"),
 * from the Agent Identity design: dark by default, light when the browser
 * asks, teal allowed, amber credentials. No external assets (CSP-friendly).
 */
const CSS = `
:root{--bg:#0b1113;--surface:#111a1d;--surface-2:#162226;--border:#223237;--border-strong:#33474d;--text:#e6eeec;--muted:#9fb0ad;--teal:#2dd4bf;--teal-ink:#5eead4;--teal-soft:#0d2a27;--teal-line:#1d6b60;--amber:#f2b441;--amber-soft:#2a210e;--amber-line:#7a5b1a;--red:#f87171;--red-soft:#2b1516;--red-line:#7f2d2d;--on-teal:#03201c;--on-amber:#1e1503;color-scheme:dark}
@media (prefers-color-scheme: light){:root{--bg:#f5f7f6;--surface:#fff;--surface-2:#eef3f2;--border:#d7e0de;--border-strong:#b8c6c3;--text:#0e1917;--muted:#4c5c59;--teal:#0f766e;--teal-ink:#0f766e;--teal-soft:#e0f2ef;--teal-line:#9fd6cd;--amber:#8a5a00;--amber-soft:#fbf0d9;--amber-line:#e0bd72;--red:#b42318;--red-soft:#fdeae7;--red-line:#f0b0a8;--on-teal:#fff;--on-amber:#fff;color-scheme:light}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--text);font:14px/20px Inter,system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;flex-direction:column;align-items:center;gap:20px;padding:56px 16px}
a{color:var(--teal-ink)}a:hover{color:var(--text)}
.brand{display:flex;align-items:center;gap:10px}.brand .s{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:8px;background:var(--teal);color:var(--on-teal);font-weight:700}
main{width:100%;max-width:600px;padding:32px;border-radius:16px;border:1px solid var(--border);background:var(--surface);display:flex;flex-direction:column;gap:24px}
main.narrow{max-width:520px}main.key{border-color:var(--amber-line)}main.ok{border-color:var(--teal-line)}
h1{margin:0;font-size:26px;line-height:34px;font-weight:700;letter-spacing:-.01em}
p{margin:0}.muted{color:var(--muted)}.small{font-size:13px}
.mono{font-family:"IBM Plex Mono",ui-monospace,Menlo,monospace}
.kicker{font-family:"IBM Plex Mono",ui-monospace,Menlo,monospace;font-size:12px;line-height:16px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);margin:0;font-weight:400}
.who{display:flex;align-items:center;gap:12px;padding:14px 16px;border-radius:12px;background:var(--surface-2)}
.avatar{width:40px;height:40px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;background:var(--teal-soft);border:1px solid var(--teal-line);font-weight:600;flex:none}
.stack{display:flex;flex-direction:column;gap:10px}.row{display:flex;gap:14px;align-items:flex-start;padding:14px 16px;border-radius:12px;border:1px solid var(--border)}
.grow{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.logo{display:inline-flex;align-items:center;justify-content:center;flex:none;width:40px;height:40px;border-radius:10px;font-family:"IBM Plex Mono",monospace;font-weight:500;font-size:12px;background:var(--surface-2);border:1px solid var(--border-strong);text-transform:uppercase}
.note{display:flex;gap:10px;align-items:flex-start;padding:12px 14px;border-radius:10px;border:1px dashed var(--border-strong);font-size:13px;color:var(--muted)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:44px;padding:0 18px;border-radius:8px;border:1px solid var(--border-strong);background:var(--surface-2);color:var(--text);font:inherit;font-weight:500;text-decoration:none;cursor:pointer;white-space:nowrap}
.btn:hover{filter:brightness(1.1)}.btn:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--teal);outline-offset:2px}
.btn-sm{height:36px;padding:0 14px;font-size:13px}
.btn-primary{background:var(--teal);border-color:var(--teal);color:var(--on-teal)}
.btn-key{background:var(--amber-soft);border-color:var(--amber-line);color:var(--amber)}
.btn-ghost{background:transparent;border-color:transparent;color:var(--muted)}
.actions{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap}
.badge{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;font-size:12px;font-weight:500;border:1px solid var(--border-strong);color:var(--muted);white-space:nowrap;align-self:flex-start}
.b-allow{color:var(--teal-ink);background:var(--teal-soft);border-color:var(--teal-line)}.b-key{color:var(--amber);background:var(--amber-soft);border-color:var(--amber-line)}.b-deny{color:var(--red);background:var(--red-soft);border-color:var(--red-line)}.b-pend{color:var(--text);background:var(--surface-2);border-style:dashed}
.warn{color:var(--amber)}.ok-text{color:var(--teal-ink)}
form.inline{display:inline;margin:0}
label{font-size:13px;font-weight:500}
input,textarea{width:100%;height:44px;padding:0 12px;border-radius:8px;border:1px solid var(--border-strong);background:var(--bg);color:var(--text);font:inherit}
textarea{height:auto;padding:10px 12px;resize:vertical;min-height:84px}
.err{color:var(--red);font-size:13px}.err:empty,[role=status]:empty{display:none}
[hidden]{display:none!important}.center{text-align:center}.stack.center{align-items:center}h1[tabindex]{outline:none}
.to{color:var(--text);font-size:16px;line-height:24px;overflow-wrap:anywhere}
.icon{display:inline-flex;align-items:center;justify-content:center;width:56px;height:56px;border-radius:999px;background:var(--teal-soft);border:1px solid var(--teal-line);color:var(--teal-ink)}
.btn:disabled{opacity:.55;cursor:default;filter:none}
code{font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:13px;word-break:break-all}
ul{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px}
footer{font-size:12px;color:var(--muted)}
`

/**
 * Strict security headers for API-rendered HTML pages (OAuth consent, device login,
 * sign-in, not-approved). Intentionally omits `form-action 'self'` so Chromium does
 * not block 302 redirects from OAuth consent form POSTs to client `redirect_uri`s.
 */
export const API_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

export const API_HTML_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Security-Policy': API_HTML_CSP,
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // Not no-referrer: browsers then send `Origin: null` on form POSTs, which the consent routes reject.
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
})

export function apiHtmlSecurityHeaders(opts?: { scriptNonce?: string }): Record<string, string> {
  if (!opts?.scriptNonce) return { ...API_HTML_SECURITY_HEADERS }
  return {
    ...API_HTML_SECURITY_HEADERS,
    'Content-Security-Policy': API_HTML_CSP.replace(
      "script-src 'unsafe-inline'",
      `script-src 'nonce-${opts.scriptNonce}'`,
    ),
  }
}

/** Sends an HTML response with anti-clickjacking, CSP, referrer, and no-store headers attached. */
export function htmlPage(
  c: Context,
  html: string,
  status: ContentfulStatusCode = 200,
  opts?: { scriptNonce?: string },
): Response {
  const headers = apiHtmlSecurityHeaders(opts)
  for (const [name, value] of Object.entries(headers)) {
    c.header(name, value)
  }
  return c.html(html, status)
}

/** Hono middleware ensuring every `text/html` response carries strict API HTML security headers. */
export function apiHtmlSecurityMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    await next()
    const contentType = c.res.headers.get('content-type')?.toLowerCase() ?? ''
    if (!contentType.startsWith('text/html')) return
    for (const [name, value] of Object.entries(API_HTML_SECURITY_HEADERS)) {
      if (!c.res.headers.has(name)) {
        c.res.headers.set(name, value)
      }
    }
  }
}

export function encode(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

/** A whole page: brand line, then `body` (trusted HTML the caller already encoded). */
export function pageShell({ title, org, body }: { title: string; org?: string | null; body: string }): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="same-origin">
<title>${encode(title)}</title><style>${CSS}</style></head><body>
<div class="brand"><span class="s" aria-hidden="true">C</span><b>${encode(org || 'CheckRail')}</b>${org ? '<span class="muted">· secured by CheckRail</span>' : ''}</div>
${body}
</body></html>`
}

/** Two letters for an avatar or logo tile. */
export function initials(name: string): string {
  const words = name.replace(/[^A-Za-z0-9@. ]/g, ' ').split(/[\s@.]+/).filter(Boolean)
  return ((words[0]?.[0] ?? '?') + (words[1]?.[0] ?? '')).toUpperCase()
}
