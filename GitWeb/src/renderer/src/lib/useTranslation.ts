import { useState } from 'react'
import { useLocale } from './i18n'
import { translateText } from './ai/translate'
import { getActiveAiConfig } from '../store/aiStore'

interface Entry {
  busy?: boolean
  translated?: string
  shown?: boolean
  error?: string
}

export interface Translation {
  /** The translation while it is the one being read, null for the original. */
  text: string | null
  busy: boolean
  error: string | null
  /** Asked for at least once: what is on screen changed by a click, not by opening it. */
  touched: boolean
  toggle: () => Promise<void>
}

/**
 * Reads `text` in the app's language through the user's AI, only when asked. Each text keeps its
 * own answer while the view is open, so going back and forth, or to another one, asks only once.
 */
export function useTranslation(text: string): Translation {
  const locale = useLocale()
  const [entries, setEntries] = useState<Record<string, Entry>>({})
  const key = `${locale}\n${text}`
  const entry = entries[key] ?? {}

  async function toggle(): Promise<void> {
    if (entry.busy) return
    const put = (next: Entry): void => setEntries((all) => ({ ...all, [key]: next }))
    if (entry.translated !== undefined) {
      put({ ...entry, shown: !entry.shown })
      return
    }
    put({ busy: true })
    try {
      const { settings, apiKey } = await getActiveAiConfig()
      put({ translated: await translateText(settings, apiKey, text, locale), shown: true })
    } catch (err) {
      put({ error: err instanceof Error ? err.message : String(err) })
    }
  }

  return {
    text: entry.shown ? (entry.translated ?? null) : null,
    busy: entry.busy ?? false,
    error: entry.error ?? null,
    touched: entry.translated !== undefined,
    toggle
  }
}
