import type { ReactNode } from 'react'
import { Check, Monitor } from 'lucide-react'
import { GitinFace } from '../Gitin'
import { useT } from '../../lib/i18n'
import { PULL_REQUEST_LAYOUTS, type PullRequestLayout } from '../../lib/pullRequestList'
import { GITIN_LOOKS, type ColorSchemePreference, type GitinLook } from '../../../../shared/settings'
import { LOCALE_NATIVE_NAMES, SUPPORTED_LOCALES, type LanguagePreference } from '../../../../shared/i18n/locales'

// The tile pickers shared by Settings and the welcome screen.

function TileCheck(): JSX.Element {
  return (
    <span className="choice-check" aria-hidden>
      <Check size={11} strokeWidth={3} />
    </span>
  )
}

/** A miniature of the app in one theme: top bar, sidebar and the lane motif. */
function ThemeMock({ variant }: { variant: 'dark' | 'light' }): JSX.Element {
  return (
    <span className={`theme-mock is-${variant}`} aria-hidden>
      <span className="tm-top">
        <i />
        <i />
      </span>
      <span className="tm-body">
        <span className="tm-side">
          <i className="is-active" />
          <i />
          <i />
          <i />
        </span>
        <span className="tm-main">
          <svg viewBox="0 0 120 54" preserveAspectRatio="xMidYMid meet" className="h-full w-full">
            <path d="M 8 27 L 40 27 C 52 27, 48 12, 62 12 L 108 12" className="tm-lane is-remote" />
            <path d="M 40 27 C 52 27, 48 42, 62 42 L 96 42" className="tm-lane is-local" />
            <circle cx="40" cy="27" r="3.4" className="tm-node" />
            <circle cx="80" cy="12" r="3.4" className="tm-node is-remote" />
            <circle cx="94" cy="12" r="3.4" className="tm-node is-remote" />
            <circle cx="78" cy="42" r="3.4" className="tm-node is-local" />
          </svg>
        </span>
      </span>
    </span>
  )
}

export function ThemePicker({
  value,
  onChange
}: {
  value: ColorSchemePreference
  onChange: (value: ColorSchemePreference) => void
}): JSX.Element {
  const tAll = useT().settings
  const t = tAll.appearance
  const options: { value: ColorSchemePreference; label: string }[] = [
    { value: 'system', label: t.themeSystem },
    { value: 'dark', label: t.themeDark },
    { value: 'light', label: t.themeLight }
  ]
  return (
    <div role="radiogroup" aria-label={tAll.themeAria} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          onClick={() => onChange(option.value)}
          className="choice-tile"
        >
          {option.value === 'system' ? (
            <span className="theme-mock-split" aria-hidden>
              <ThemeMock variant="dark" />
              <span className="theme-mock-half">
                <ThemeMock variant="light" />
              </span>
            </span>
          ) : (
            <ThemeMock variant={option.value} />
          )}
          <span className="flex items-center justify-between gap-2 px-1 pt-2.5">
            <span className="text-body font-medium text-primary-text">{option.label}</span>
            <TileCheck />
          </span>
        </button>
      ))}
    </div>
  )
}

/** Each layout of the Pull Requests list in miniature: what leads the rows, and the text as bars. */
const LAYOUT_MOCKS: Record<PullRequestLayout, JSX.Element> = {
  tree: (
    <>
      <path d="M 22 15 V 68 Q 22 74 28 74 H 34 M 22 24 Q 22 32 28 32 H 34 M 38 36 V 47 Q 38 53 44 53 H 50" className="plm-line" />
      <circle cx="22" cy="12" r="3" className="plm-trunk" />
      <circle cx="38" cy="32" r="4" className="plm-open" />
      <circle cx="54" cy="53" r="4" className="plm-open" />
      <circle cx="38" cy="74" r="4" className="plm-open" />
      <path d="M 50 32 H 122 M 66 53 H 132 M 50 74 H 108" className="plm-title" />
    </>
  ),
  plain: (
    <>
      <circle cx="26" cy="19" r="7" className="plm-face" />
      <circle cx="26" cy="45" r="7" className="plm-face" />
      <circle cx="26" cy="71" r="7" className="plm-face" />
      <circle cx="32" cy="25" r="3.5" className="plm-open" />
      <circle cx="32" cy="51" r="3.5" className="plm-open" />
      <circle cx="32" cy="77" r="3.5" className="plm-open" />
      <path d="M 46 16 H 124 M 46 42 H 110 M 46 68 H 130" className="plm-title" />
      <path d="M 46 24 H 82 M 46 50 H 92 M 46 76 H 78" className="plm-meta" />
    </>
  ),
  grouped: (
    <>
      <path d="M 20 13 H 42 M 20 58 H 58" className="plm-meta" />
      <circle cx="24" cy="27" r="3.5" className="plm-open" />
      <circle cx="24" cy="42" r="3.5" className="plm-open" />
      <circle cx="24" cy="74" r="3.5" className="plm-open" />
      <path d="M 36 27 H 116 M 36 42 H 100 M 36 74 H 124" className="plm-title" />
    </>
  )
}

/** How the Pull Requests list is drawn. */
export function PullRequestLayoutPicker({ value, onChange }: { value: PullRequestLayout; onChange: (value: PullRequestLayout) => void }): JSX.Element {
  const t = useT().settings.appearance
  return (
    <div role="radiogroup" aria-label={t.prLayout} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      {PULL_REQUEST_LAYOUTS.map((option) => (
        <button key={option} type="button" role="radio" aria-checked={value === option} onClick={() => onChange(option)} className="choice-tile">
          <svg viewBox="0 0 144 90" className="pr-layout-mock" aria-hidden>
            {LAYOUT_MOCKS[option]}
          </svg>
          <span className="flex items-center justify-between gap-2 px-1 pt-2.5">
            <span className="text-body font-medium text-primary-text">{t.prLayouts[option].name}</span>
            <TileCheck />
          </span>
          <span className="px-1 pt-0.5 text-caption text-secondary-text">{t.prLayouts[option].hint}</span>
        </button>
      ))}
    </div>
  )
}

const LANGUAGE_SAMPLES: Record<string, string> = { 'pt-BR': 'Olá', en: 'Hello', es: 'Hola' }

/** withSystem adds the "follow the OS" tile Settings offers; the welcome screen asks for a language. */
export function LanguagePicker({
  value,
  onChange,
  withSystem = true
}: {
  value: LanguagePreference
  onChange: (value: LanguagePreference) => void
  withSystem?: boolean
}): JSX.Element {
  const tAll = useT().settings
  const options: { value: LanguagePreference; label: string }[] = [
    ...(withSystem ? [{ value: 'system' as const, label: tAll.appearance.languageSystem }] : []),
    ...SUPPORTED_LOCALES.map((locale) => ({ value: locale, label: LOCALE_NATIVE_NAMES[locale] }))
  ]
  return (
    <div
      role="radiogroup"
      aria-label={tAll.languageAria}
      className={`grid grid-cols-2 gap-3 ${withSystem ? 'sm:grid-cols-4' : 'sm:grid-cols-3'}`}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          onClick={() => onChange(option.value)}
          className="choice-tile is-compact text-left"
          title={option.value === 'system' ? tAll.followsSystem : undefined}
        >
          <span className="flex items-start justify-between gap-2">
            <span className="language-sample">
              {option.value === 'system' ? <Monitor size={20} aria-hidden /> : LANGUAGE_SAMPLES[option.value]}
            </span>
            <TileCheck />
          </span>
          <span className="mt-3 block truncate text-body font-medium text-primary-text">{option.label}</span>
        </button>
      ))}
    </div>
  )
}

/** Gitin's three looks, each shown on a dark and a light background. */
export function GitinLookPicker({ value, onChange }: { value: GitinLook; onChange: (value: GitinLook) => void }): JSX.Element {
  const t = useT().settings.gitin
  return (
    <div role="radiogroup" aria-label={t.lookAria} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      {GITIN_LOOKS.map((option) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={value === option}
          aria-label={t[option]}
          onClick={() => onChange(option)}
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
            <TileCheck />
          </span>
        </button>
      ))}
    </div>
  )
}

/** One AI to use, as a radio tile: an installed program or the API-key route. `detail` is its status line. */
export function AiChoiceTile({
  checked,
  icon,
  name,
  detail,
  disabled,
  className,
  onPick
}: {
  className?: string
  checked: boolean
  icon: ReactNode
  name: string
  detail: ReactNode
  disabled?: boolean
  onPick: () => void
}): JSX.Element {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      onClick={onPick}
      className={`choice-tile ai-choice-tile ${className ?? ''}`}
    >
      <span className="ai-choice-icon">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-body font-semibold text-primary-text">{name}</span>
        {typeof detail === 'string' ? <span className="block truncate text-caption text-secondary-text">{detail}</span> : detail}
      </span>
      <TileCheck />
    </button>
  )
}
