import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { useClickOutside } from '../lib/useClickOutside'
import { opensUpward } from '../lib/dropdownPlacement'
import { useT } from '../lib/i18n'

export interface ComboboxOption {
  value: string
  label: string
}

interface ComboboxProps {
  value: string
  onChange: (value: string) => void
  options: ComboboxOption[]
  placeholder?: string
  /** Accessible name when the trigger's visible text is only the current value. */
  ariaLabel?: string
  /** Id of a hint that describes the field (kept on both the trigger and the search input). */
  ariaDescribedBy?: string
  disabled?: boolean
  className?: string
}

// max-h-64 and the height of one option row, for deciding where the list fits.
const LIST_MAX_HEIGHT = 256
const OPTION_HEIGHT = 34

/** Room on each side of the element inside whatever clips it, not just the window. */
function roomAround(element: HTMLElement): { above: number; below: number } {
  const rect = element.getBoundingClientRect()
  let top = 0
  let bottom = window.innerHeight
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (getComputedStyle(parent).overflowY === 'visible') continue
    const bounds = parent.getBoundingClientRect()
    top = Math.max(top, bounds.top)
    bottom = Math.min(bottom, bounds.bottom)
  }
  return { above: rect.top - top, below: bottom - rect.bottom }
}

function Combobox({
  value,
  onChange,
  options,
  placeholder,
  ariaLabel,
  ariaDescribedBy,
  disabled,
  className
}: ComboboxProps): JSX.Element {
  const listboxId = useId()
  const optionIdPrefix = useId()
  const [open, setOpen] = useState(false)
  const [openUpward, setOpenUpward] = useState(false)
  const [search, setSearch] = useState('')
  const t = useT().ui
  const [highlighted, setHighlighted] = useState(0)
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  useClickOutside(ref, () => setOpen(false))

  const selected = options.find((o) => o.value === value)

  const filtered = useMemo(
    () => (search.trim() ? options.filter((o) => o.label.toLowerCase().includes(search.trim().toLowerCase())) : options),
    [options, search]
  )

  const activeDescendantId =
    open && filtered[highlighted] ? `${optionIdPrefix}-${filtered[highlighted].value}` : undefined
  const accessibleName = ariaLabel ?? placeholder

  function openDropdown(): void {
    if (disabled) return
    setSearch('')
    const selectedIndex = options.findIndex((o) => o.value === value)
    setHighlighted(Math.max(0, selectedIndex))
    if (ref.current) {
      const listHeight = Math.min(LIST_MAX_HEIGHT, options.length * OPTION_HEIGHT + 10)
      const { above, below } = roomAround(ref.current)
      setOpenUpward(opensUpward(above, below, listHeight))
    }
    setOpen(true)
  }

  function choose(optionValue: string): void {
    onChange(optionValue)
    setOpen(false)
    setSearch('')
    triggerRef.current?.focus()
  }

  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  // A new search starts the highlight over at the top, decided during render.
  const [searchShown, setSearchShown] = useState(search)
  if (searchShown !== search) {
    setSearchShown(search)
    setHighlighted(0)
  }

  function handleKeyDown(e: React.KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault()
      // Only the list closes: a dialog around it also listens for Escape (useFocusTrap).
      e.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlighted((h) => Math.min(h + 1, filtered.length - 1))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlighted((h) => Math.max(h - 1, 0))
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const option = filtered[highlighted]
      if (option) choose(option.value)
    }
  }

  return (
    <div className={`relative ${className ?? ''}`} ref={ref}>
      {open ? (
        <div className="field flex h-[34px] w-full items-center gap-2 py-0">
          <input
            ref={inputRef}
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={selected?.label ?? placeholder ?? t.searchPlaceholder}
            aria-label={accessibleName ?? t.searchOption}
            aria-describedby={ariaDescribedBy}
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={activeDescendantId}
            aria-autocomplete="list"
            className="w-full bg-transparent text-body text-primary-text placeholder:text-tertiary-text outline-none"
          />
          <ChevronDown size={14} className="shrink-0 rotate-180 text-tertiary-text" aria-hidden />
        </div>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          onClick={openDropdown}
          aria-haspopup="listbox"
          aria-expanded={false}
          aria-controls={listboxId}
          aria-label={accessibleName}
          aria-describedby={ariaDescribedBy}
          className="field flex h-[34px] w-full items-center justify-between gap-2 py-0 text-left disabled:opacity-40"
        >
          <span className={`truncate ${selected ? 'text-primary-text' : 'text-tertiary-text'}`}>
            {selected?.label ?? placeholder ?? t.selectPlaceholder}
          </span>
          <ChevronDown size={14} className="shrink-0 text-tertiary-text" aria-hidden />
        </button>
      )}

      {open && (
        <ul
          id={listboxId}
          role="listbox"
          className={`absolute left-0 ${openUpward ? 'bottom-[calc(100%+4px)]' : 'top-[calc(100%+4px)]'} z-30 max-h-64 w-full min-w-max overflow-y-auto rounded-md border border-default-border bg-coal-raised p-1 shadow-floating`}
        >
          {filtered.length === 0 && (
            <li className="px-3 py-2 text-caption text-tertiary-text" role="presentation">
              {t.noResults}
            </li>
          )}
          {filtered.map((option, index) => (
            <li
              key={option.value}
              id={`${optionIdPrefix}-${option.value}`}
              role="option"
              aria-selected={option.value === value}
            >
              <button
                type="button"
                tabIndex={-1}
                onMouseEnter={() => setHighlighted(index)}
                onClick={() => choose(option.value)}
                className={
                  index === highlighted
                    ? 'flex w-full items-center justify-between gap-2 rounded-sm bg-active-overlay px-2.5 py-1.5 text-left text-body text-command-blue'
                    : 'flex w-full items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-left text-body text-primary-text'
                }
              >
                <span className="truncate">{option.label}</span>
                {option.value === value && <Check size={14} className="shrink-0" aria-hidden />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export default Combobox
