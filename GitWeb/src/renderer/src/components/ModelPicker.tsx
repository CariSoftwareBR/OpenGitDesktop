import { useEffect, useRef, useState } from 'react'
import { Check, Cpu, RotateCcw, Search } from 'lucide-react'
import { isHarnessProvider } from '../../../shared/ai'
import { useAiStore } from '../store/aiStore'
import { modelChoices } from '../lib/ai/modelChoices'
import { useAiUi } from '../lib/useAiUi'
import { useClickOutside } from '../lib/useClickOutside'

/** Past this many models the list gets a search field. */
const SEARCH_FROM = 8

/** "anthropic/claude-sonnet-4" reads as "claude-sonnet-4" on the chip; the list shows it whole. */
function shortName(model: string): string {
  return model.slice(model.lastIndexOf('/') + 1)
}

// Chat-composer control for the active provider's model, beside the effort one.
// Same store calls as Settings › IA (loadModels, saveSettings): it is the same setting.
function ModelPicker({ disabled }: { disabled?: boolean }): JSX.Element | null {
  const settings = useAiStore((s) => s.settings)
  const models = useAiStore((s) => s.models)
  const isBusy = useAiStore((s) => s.isBusy)
  const loadModels = useAiStore((s) => s.loadModels)
  const saveSettings = useAiStore((s) => s.saveSettings)
  const ui = useAiUi()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  useClickOutside(ref, () => setOpen(false))

  const provider = settings?.activeProvider

  const withSearch = models.length > SEARCH_FROM

  // The search field appears once the list is in; it takes the typing right away.
  useEffect(() => {
    if (open && withSearch) searchRef.current?.focus()
  }, [open, withSearch])

  if (!settings || !provider) return null
  const current = settings.providers[provider].model.trim()
  const harness = isHarnessProvider(provider)

  function toggle(): void {
    // saveSettings empties the list, so an empty one is always stale (or never loaded).
    if (!open && models.length === 0) void loadModels()
    setSearch('')
    setOpen((o) => !o)
  }

  async function choose(model: string): Promise<void> {
    setOpen(false)
    if (!settings || !provider || model === current) return
    await saveSettings({ ...settings, providers: { ...settings.providers, [provider]: { ...settings.providers[provider], model } } })
  }

  const options = modelChoices(models, current, harness)
  const query = search.trim().toLowerCase()
  // '' is a harness's own default model: a label, not a name to search.
  const shown = query ? options.filter((m) => m && m.toLowerCase().includes(query)) : options

  const row = (value: string, label: string): JSX.Element => (
    <li key={value || '\0default'} role="option" aria-selected={value === current}>
      <button
        type="button"
        onClick={() => void choose(value)}
        className={`flex w-full items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-left text-body hover:bg-active-overlay ${
          value === current ? 'text-command-blue' : 'text-primary-text'
        }`}
      >
        <span className="truncate" title={label}>
          {label}
        </span>
        {value === current && <Check size={14} className="shrink-0" aria-hidden />}
      </button>
    </li>
  )

  return (
    // Not `relative`, like the effort control: the popover anchors to the composer.
    <div className="min-w-0 shrink" ref={ref}>
      <button
        type="button"
        onClick={toggle}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${ui.chatModel}: ${current || ui.chatModelDefault}`}
        title={current || ui.chatModel}
        className="chat-chip max-w-full text-secondary-text"
      >
        <Cpu size={14} className="shrink-0" aria-hidden />
        <span className="truncate text-caption">{current ? shortName(current) : ui.chatModelDefault}</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={ui.chatModel}
          className="effort-panel-in absolute bottom-[calc(100%+8px)] left-0 z-30 flex max-h-[min(360px,60vh)] w-[min(320px,calc(100cqw-1rem))] origin-bottom-left flex-col rounded-lg border border-default-border bg-coal-raised p-2 shadow-floating"
        >
          <div className="flex items-center gap-2 px-1.5 pb-2">
            <Cpu size={15} className="shrink-0 text-command-blue" aria-hidden />
            <p className="flex-1 text-body font-semibold text-primary-text">{ui.chatModel}</p>
            <button
              type="button"
              onClick={() => void loadModels()}
              disabled={isBusy}
              className="hit-area effort-reset shrink-0 rounded-sm p-0.5 text-tertiary-text hover:text-primary-text disabled:opacity-40"
              aria-label={ui.chatModelReload}
              title={ui.chatModelReload}
            >
              <RotateCcw size={14} className={isBusy ? 'animate-spin' : ''} aria-hidden />
            </button>
          </div>

          {withSearch && (
            <label className="field mb-1.5 flex h-[32px] items-center gap-2 py-0">
              <Search size={13} className="shrink-0 text-tertiary-text" aria-hidden />
              <input
                ref={searchRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
                placeholder={ui.chatModelSearch}
                aria-label={ui.chatModelSearch}
                className="w-full bg-transparent text-body text-primary-text outline-none placeholder:text-tertiary-text"
              />
            </label>
          )}

          <ul role="listbox" aria-label={ui.chatModel} className="min-h-0 flex-1 overflow-y-auto">
            {shown.map((m) => row(m, m || ui.chatModelDefault))}
            {isBusy && models.length === 0 && (
              <li className="px-2.5 py-1.5 text-caption text-tertiary-text">{ui.chatModelLoading}</li>
            )}
            {!isBusy && shown.length === 0 && <li className="px-2.5 py-1.5 text-caption text-tertiary-text">{ui.chatModelEmpty}</li>}
          </ul>
        </div>
      )}
    </div>
  )
}

export default ModelPicker
