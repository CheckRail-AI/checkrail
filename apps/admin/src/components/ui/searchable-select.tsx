'use client'

import { useMemo } from 'react'
import { Combobox } from '@base-ui/react/combobox'
import { Check, ChevronDown, Search } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface SearchableSelectOption {
  value: string
  label: string
  hint?: string
}

export interface SearchableSelectProps {
  id?: string
  ariaLabel?: string
  value: string
  onValueChange: (value: string) => void
  options: SearchableSelectOption[]
  emptyOptionLabel?: string
  placeholder?: string
  searchPlaceholder?: string
  emptyText?: string
  size?: 'sm' | 'default'
  mono?: boolean
  disabled?: boolean
  className?: string
}

/**
 * Searchable single-select dropdown built on Base UI's Combobox primitive.
 * Keeps trigger styling aligned with `.select` / `.select-sm` while adding
 * type-to-filter search inside the popup for growing lists (members, connectors, tools).
 */
export function SearchableSelect({
  id,
  ariaLabel,
  value,
  onValueChange,
  options,
  emptyOptionLabel,
  placeholder = 'Choose…',
  searchPlaceholder = 'Search…',
  emptyText = 'No matches',
  size = 'default',
  mono = false,
  disabled = false,
  className,
}: SearchableSelectProps) {
  const items = useMemo<SearchableSelectOption[]>(() => {
    const base = emptyOptionLabel !== undefined ? [{ value: '', label: emptyOptionLabel }, ...options] : options
    if (value && !base.some((o) => o.value === value)) {
      return [...base, { value, label: value }]
    }
    return base
  }, [emptyOptionLabel, options, value])

  const selected = useMemo(
    () => items.find((item) => item.value === value) ?? (emptyOptionLabel !== undefined ? items[0]! : null),
    [items, value, emptyOptionLabel],
  )

  return (
    <Combobox.Root<SearchableSelectOption>
      items={items}
      value={selected}
      onValueChange={(next) => onValueChange(next ? next.value : '')}
      isItemEqualToValue={(a, b) => a.value === b.value}
      itemToStringLabel={(item) => item.label}
      autoHighlight
      disabled={disabled}
    >
      <Combobox.Trigger
        id={id}
        aria-label={ariaLabel}
        className={cn(
          'inline-flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-input bg-background text-left text-foreground transition-colors outline-none hover:border-allowed-line focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50',
          size === 'sm' ? 'h-[34px] min-w-[128px] px-2.5 text-[13px]' : 'h-10 w-full px-3 text-sm',
          className,
        )}
      >
        <span
          className={cn(
            'min-w-0 flex-1 truncate',
            !selected?.value && !emptyOptionLabel ? 'text-muted-foreground' : undefined,
            mono && selected?.value ? 'mono text-[13px]' : undefined,
          )}
        >
          {selected?.label ?? placeholder}
        </span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </Combobox.Trigger>

      <Combobox.Portal>
        <Combobox.Positioner side="bottom" sideOffset={4} align="start" className="isolate z-50">
          <Combobox.Popup className="w-[max(var(--anchor-width),230px)] max-w-[360px] overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none">
            <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-1.5">
              <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <Combobox.Input
                placeholder={searchPlaceholder}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="h-7 w-full min-w-0 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
              />
            </div>
            <Combobox.Empty>
              <span className="block px-3 py-4 text-center text-xs text-muted-foreground">{emptyText}</span>
            </Combobox.Empty>
            <Combobox.List className="max-h-60 overflow-y-auto p-1">
              {(item: SearchableSelectOption) => (
                <Combobox.Item
                  key={item.value || '__empty__'}
                  value={item}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm outline-none select-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
                >
                  <span className="min-w-0 flex-1 truncate">
                    <span className={mono && item.value ? 'mono text-[13px]' : undefined}>{item.label}</span>
                    {item.hint ? <span className="ml-1.5 text-xs text-muted-foreground">{item.hint}</span> : null}
                  </span>
                  <Combobox.ItemIndicator className="shrink-0 text-allowed">
                    <Check className="size-3.5" aria-hidden />
                  </Combobox.ItemIndicator>
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  )
}
