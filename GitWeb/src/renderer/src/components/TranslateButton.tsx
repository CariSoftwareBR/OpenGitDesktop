import { Languages, Loader2 } from 'lucide-react'
import { useT } from '../lib/i18n'
import type { Translation } from '../lib/useTranslation'
import { isAiConfigured, useAiStore } from '../store/aiStore'

/** Beside something another person wrote: reads it in the app's language, and back. Only with an AI set up. */
export default function TranslateButton({ translation, className = '' }: { translation: Translation; className?: string }): JSX.Element | null {
  const t = useT().common
  const aiReady = useAiStore((s) => isAiConfigured(s.settings, s.apiKey))
  if (!aiReady) return null
  const { busy, error, toggle } = translation
  const shown = translation.text !== null
  const action = shown ? t.showOriginal : t.translate
  return (
    <span className={`translate ${className}`}>
      {error ? (
        <span role="alert" className="min-w-0 text-danger-red">
          {error}
        </span>
      ) : (
        shown && <span>{t.translatedByAi}</span>
      )}
      <button type="button" onClick={() => void toggle()} disabled={busy} aria-pressed={shown} aria-label={action} title={action} className="translate-button">
        {busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Languages size={14} aria-hidden />}
      </button>
    </span>
  )
}
