'use client'

import { useMemo } from 'react'
import CodeMirror from '@uiw/react-codemirror'
import { yaml } from '@codemirror/lang-yaml'
import { autocompletion } from '@codemirror/autocomplete'
import type { Extension } from '@codemirror/state'
import { useIsMobile } from '@/hooks/use-mobile'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { useTheme } from '@/components/theme-provider'
import {
  createBundleManifestCompletions,
  type SkillPackCatalogEntry,
} from '@/lib/bundle-manifest-completions'

export function YamlEditor({
  value,
  onChange,
  readOnly = false,
  skillPackCatalog = [],
}: {
  value: string
  onChange?: (value: string) => void
  readOnly?: boolean
  skillPackCatalog?: SkillPackCatalogEntry[]
}) {
  const isMobile = useIsMobile()
  const { resolvedTheme } = useTheme()

  const extensions = useMemo((): Extension[] => {
    const base: Extension[] = [yaml()]
    if (!readOnly) {
      base.push(
        autocompletion({
          override: [createBundleManifestCompletions(skillPackCatalog)],
          activateOnTyping: true,
          defaultKeymap: true,
        }),
      )
    }
    return base
  }, [readOnly, skillPackCatalog])

  return (
    <div className="space-y-3">
      {isMobile ? (
        <Alert>
          <AlertDescription>Bundle editing works best on desktop.</AlertDescription>
        </Alert>
      ) : null}
      <CodeMirror
        value={value}
        height="480px"
        theme={resolvedTheme}
        extensions={extensions}
        editable={!readOnly}
        onChange={onChange}
        className="overflow-hidden rounded-md border text-sm"
      />
      {!readOnly ? (
        <p className="text-xs text-zinc-500">
          Tab or Enter to accept suggestions · Ctrl-Space to open the menu
        </p>
      ) : null}
    </div>
  )
}
