import { STATUS_LABEL, type ConnectorStatus } from './types'

// Teal = enabled; amber = waiting on a credential (sign-in setup); dashed = not yet; red = off.
const STYLE: Record<ConnectorStatus, string> = {
  draft: 'badge b-pend',
  needs_sign_in_setup: 'badge b-key',
  in_review: 'badge b-pend',
  enabled: 'badge b-allow',
  disabled: 'badge b-deny',
}

export function ConnectorStatusBadge({ status }: { status: ConnectorStatus }) {
  return <span className={STYLE[status]}>{STATUS_LABEL[status]}</span>
}

/** A tool's hints as the server states them; unannotated ones are flagged, never guessed (ADR-0021 §3). */
export function ToolHints({ readOnlyHint, destructiveHint }: { readOnlyHint: boolean | null; destructiveHint: boolean | null }) {
  if (readOnlyHint === null && destructiveHint === null) {
    return (
      <span
        className="badge b-pend"
        title="The server gave no readOnly or destructive hint: annotation rules do not cover it. Use a name rule for anything high-stakes."
      >
        unannotated
      </span>
    )
  }
  return (
    <span className="inline-flex gap-1">
      {readOnlyHint ? <span className="badge">readOnly</span> : null}
      {destructiveHint ? <span className="badge b-deny">destructive</span> : null}
      {!readOnlyHint && !destructiveHint ? <span className="badge">writes</span> : null}
    </span>
  )
}

/** Allowed / denied with a text label, never colour alone. */
export function EffectBadge({ effect }: { effect: 'allow' | 'deny' }) {
  return effect === 'allow' ? <span className="badge b-allow">allowed</span> : <span className="badge b-deny">denied</span>
}
