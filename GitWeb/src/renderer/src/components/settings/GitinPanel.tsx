import { Check, Palette, Pipette, Smile } from 'lucide-react'
import { GitinFace } from '../Gitin'
import { useAppSettingsStore } from '../../store/appSettingsStore'
import { useT } from '../../lib/i18n'
import { DEFAULT_APP_SETTINGS, GITIN_LOOKS, sanitizeHexColor } from '../../../../shared/settings'

// null is the app's own blue, which follows the theme.
const COLORS = [
  { id: 'default', value: null },
  { id: 'cyan', value: '#1fb8d8' },
  { id: 'green', value: '#2fbf71' },
  { id: 'violet', value: '#8b6cf6' },
  { id: 'pink', value: '#ec5c9a' },
  { id: 'orange', value: '#f2873a' }
] as const

/** Gitin's own tab: how it looks and the colour of its light, previewed on both themes. */
export default function GitinPanel(): JSX.Element {
  const t = useT().settings.gitin
  const settings = useAppSettingsStore((s) => s.settings)
  const updateSettings = useAppSettingsStore((s) => s.updateSettings)
  const look = settings?.gitinLook ?? DEFAULT_APP_SETTINGS.gitinLook
  const color = settings?.gitinColor ?? null
  const custom = color !== null && !COLORS.some((c) => c.value === color)

  return (
    <>
      <div className="gitin-preview" aria-hidden>
        <span className="gitin-preview-half is-dark">
          <GitinFace size={64} gaze live />
          <span>{t.previewDark}</span>
        </span>
        <span className="gitin-preview-half is-light">
          <GitinFace size={64} gaze live />
          <span>{t.previewLight}</span>
        </span>
      </div>

      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">
          <Smile size={14} aria-hidden /> {t.look}
        </h2>
        <div role="radiogroup" aria-label={t.lookAria} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {GITIN_LOOKS.map((option) => (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={look === option}
              aria-label={t[option]}
              onClick={() => updateSettings({ gitinLook: option })}
              className="choice-tile"
            >
              <span className="gitin-look-mock" aria-hidden>
                <span className="is-dark">
                  <GitinFace size={34} look={option} />
                </span>
                <span className="is-light">
                  <GitinFace size={34} look={option} />
                </span>
              </span>
              <span className="flex items-center justify-between gap-2 px-1 pt-2.5">
                <span className="text-body font-medium text-primary-text">{t[option]}</span>
                <span className="choice-check" aria-hidden>
                  <Check size={11} strokeWidth={3} />
                </span>
              </span>
            </button>
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">
          <Palette size={14} aria-hidden /> {t.color}
        </h2>
        <div role="radiogroup" aria-label={t.colorAria} className="flex flex-wrap items-center gap-2.5">
          {COLORS.map((option) => (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={color === option.value}
              aria-label={t.colors[option.id]}
              title={t.colors[option.id]}
              onClick={() => updateSettings({ gitinColor: option.value })}
              className="gitin-swatch"
              style={{ background: option.value ?? 'var(--color-command-blue)' }}
            >
              <Check size={13} strokeWidth={3} aria-hidden />
            </button>
          ))}
          <label
            className="gitin-swatch is-custom"
            title={t.custom}
            data-checked={custom || undefined}
            style={custom ? { background: color } : undefined}
          >
            <input
              type="color"
              role="radio"
              aria-checked={custom}
              aria-label={t.custom}
              value={color ?? '#479ffa'}
              onChange={(e) => {
                const value = sanitizeHexColor(e.target.value)
                if (value) void updateSettings({ gitinColor: value })
              }}
            />
            {custom ? <Check size={13} strokeWidth={3} aria-hidden /> : <Pipette size={13} aria-hidden />}
          </label>
        </div>
        <p className="text-caption text-tertiary-text">{t.colorHint}</p>
      </section>
    </>
  )
}
