'use client'

import { MyApiKeys } from '@/components/api-keys'

/** API keys (ADR-0025): for AI tools that can't sign in to the connector URL. */
export default function MyApiKeysPage() {
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <h1 className="m-0 text-[30px] leading-[38px] font-bold tracking-[-0.01em]">API keys</h1>
        <p className="m-0 text-muted-foreground">
          For AI tools that can’t sign in. A key acts as you, with your connectors and rules. Keep it secret, and revoke it when you stop using the tool.
        </p>
      </div>
      <MyApiKeys />
    </>
  )
}
