export type Outcome = 'allowed' | 'error' | 'denied' | 'not_linked' | 'not_approved'

// Teal allowed, red denied, amber is the credential (not linked), dashed is "not yet"; always with a label.
export const OUTCOMES: Record<Outcome, { label: string; className: string }> = {
  allowed: { label: 'allowed', className: 'badge b-allow' },
  error: { label: 'allowed · failed', className: 'badge' },
  denied: { label: 'denied by policy', className: 'badge b-deny' },
  not_linked: { label: 'account not linked', className: 'badge b-key' },
  not_approved: { label: 'AI tool not approved', className: 'badge b-pend' },
}

export function OutcomeBadge({ outcome }: { outcome: Outcome }) {
  return <span className={OUTCOMES[outcome].className}>{OUTCOMES[outcome].label}</span>
}
