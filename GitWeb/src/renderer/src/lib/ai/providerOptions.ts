import { HARNESS_NAMES, isHarnessProvider, type AiProvider } from '../../../../shared/ai'
import type { Messages } from '../../../../shared/i18n'

type AiSettingsMessages = Messages['aiSettings']

/** The providers reached with an API key or a server address: Settings › IA lists them all, the welcome screen the keyed ones. */
export function apiProviderOptions(t: AiSettingsMessages): { value: AiProvider; label: string }[] {
  return [
    { value: 'openai', label: 'OpenAI' },
    { value: 'claude', label: 'Claude' },
    { value: 'openrouter', label: 'OpenRouter' },
    { value: 'ollama', label: t.ollamaLocal },
    { value: 'lmstudio', label: t.lmStudioLocal },
    { value: 'local', label: t.localCompatible }
  ]
}

/** A provider's name as the user sees it: the program's for a harness, its label above otherwise. */
export function providerName(t: AiSettingsMessages, provider: AiProvider): string {
  if (isHarnessProvider(provider)) return HARNESS_NAMES[provider]
  return apiProviderOptions(t).find((o) => o.value === provider)?.label ?? provider
}
