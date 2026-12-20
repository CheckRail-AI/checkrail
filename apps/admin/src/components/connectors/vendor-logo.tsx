'use client'

import { useState } from 'react'
import { CheckRailLogo } from '@/components/CheckRailLogo'
import { getApiUrl } from '@/lib/utils'
import { monogram } from './types'

/**
 * A vendor's icon, served by the API so the browser never calls the vendor or a favicon
 * service. No icon (a self-hosted install with no egress, a vendor without one) shows the monogram.
 */
export function VendorLogo({ name, icon, className = 'logo logo-md' }: { name: string; icon?: string | null; className?: string }) {
  // Keyed to the icon, so a different icon gets its own try.
  const [failedIcon, setFailedIcon] = useState<string | null>(null)
  if (!icon || failedIcon === icon) {
    return (
      <span className={className} aria-hidden>
        {monogram(name)}
      </span>
    )
  }
  return (
    <span className={`${className} overflow-hidden bg-white p-1.5`} aria-hidden>
      <img src={`${getApiUrl()}${icon}`} alt="" className="size-full object-contain" loading="lazy" onError={() => setFailedIcon(icon)} />
    </span>
  )
}

/** The CheckRail connector (the Org endpoint and CheckRail's own tools) always wears CheckRail's mark, never a monogram. */
export function CheckRailMark({ className = 'logo logo-md' }: { className?: string }) {
  return (
    <span className={`${className} overflow-hidden bg-white p-1`} aria-hidden>
      <CheckRailLogo variant="icon" />
    </span>
  )
}

/**
 * AI tool name → icon domain on the API's icon route. First match wins, so specific names come
 * before the vendor's general one (Codex before ChatGPT, Copilot CLI before Microsoft 365 Copilot).
 * Every domain must be in the API's AI_TOOL_SITES (apps/api/src/marketplace/catalog.ts).
 */
const AI_TOOL_ICONS: [RegExp, string][] = [
  [/codex/i, 'openai.com'],
  [/chatgpt|openai/i, 'chatgpt.com'],
  [/github|copilot[- ]cli/i, 'github.com'],
  [/visual studio code|vs ?code/i, 'code.visualstudio.com'],
  [/copilot|microsoft|teams/i, 'copilot.microsoft.com'],
  [/antigravity/i, 'antigravity.google'],
  [/gemini|vertexai/i, 'gemini.google.com'],
  [/google/i, 'google.com'],
  [/mcp inspector/i, 'modelcontextprotocol.io'],
  [/opencode/i, 'opencode.ai'],
  [/cursor/i, 'cursor.com'],
  [/claude/i, 'claude.ai'],
]

/** An AI tool's icon path, or null (the monogram) for one we don't know. */
export function aiToolIcon(name: string): string | null {
  const site = AI_TOOL_ICONS.find(([re]) => re.test(name))?.[1]
  return site ? `/v1/public/marketplace-icons/${site}` : null
}
