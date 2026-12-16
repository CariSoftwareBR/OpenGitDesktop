import { readJson, updateJson, writeJson } from './appDataStore'
import { listRecentRepositories } from './recentRepositories'
import {
  DEFAULT_INVESTIGATION_CONCURRENCY,
  DEFAULT_INVESTIGATION_CONTEXT_TOKENS,
  DEFAULT_MAX_DIFF_CHARS,
  SYSTEM_SAMPLING,
  normalizeMaxDiffChars,
  normalizeReasoningEffort,
  normalizeSampling,
  normalizeSamplingMode,
  isHarnessProvider,
  type AiProvider,
  type AiSettings
} from '../shared/ai'
import {
  DEFAULT_APP_SETTINGS,
  GITIN_LOOKS,
  MAX_CLONE_BASE_FOLDERS,
  sanitizeBranchList,
  sanitizeHexColor,
  type AppSettings
} from '../shared/settings'
import { sanitizeProfiles } from '../shared/identity'
import { isLanguagePreference } from '../shared/i18n/locales'

const FILE_NAME = 'settings.json'
const DEFAULTS: AppSettings = DEFAULT_APP_SETTINGS

function sanitizeCloneBaseFolders(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) continue
    const key = item.trim().replace(/[\\/]+$/, '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(item.trim())
  }
  return result.slice(0, MAX_CLONE_BASE_FOLDERS)
}

// Merged field-by-field (not just a fallback for a missing file) so a
// settings.json written before a new field existed still picks up its
// default instead of coming back `undefined`.
function normalizeSettings(stored: Partial<AppSettings>): AppSettings {
  const language = isLanguagePreference(stored.language) ? stored.language : DEFAULTS.language
  const colorScheme: AppSettings['colorScheme'] =
    stored.colorScheme === 'dark' || stored.colorScheme === 'light' || stored.colorScheme === 'system'
      ? stored.colorScheme
      : DEFAULTS.colorScheme
  const lastCloneBaseFolder =
    typeof stored.lastCloneBaseFolder === 'string' && stored.lastCloneBaseFolder.trim()
      ? stored.lastCloneBaseFolder.trim()
      : null
  return {
    ...DEFAULTS,
    ...stored,
    colorScheme,
    language,
    coAuthorProject: typeof stored.coAuthorProject === 'boolean' ? stored.coAuthorProject : DEFAULTS.coAuthorProject,
    sensitiveCheck: typeof stored.sensitiveCheck === 'boolean' ? stored.sensitiveCheck : DEFAULTS.sensitiveCheck,
    sensitiveCheckMode:
      stored.sensitiveCheckMode === 'warn' || stored.sensitiveCheckMode === 'block'
        ? stored.sensitiveCheckMode
        : DEFAULTS.sensitiveCheckMode,
    cloneBaseFolders: sanitizeCloneBaseFolders(stored.cloneBaseFolders),
    lastCloneBaseFolder,
    cloneOrganizeByOwner:
      typeof stored.cloneOrganizeByOwner === 'boolean' ? stored.cloneOrganizeByOwner : DEFAULTS.cloneOrganizeByOwner,
    identityProfiles: sanitizeProfiles(stored.identityProfiles),
    aiProtectedBranches: sanitizeBranchList(stored.aiProtectedBranches),
    aiConfirmDanger: typeof stored.aiConfirmDanger === 'boolean' ? stored.aiConfirmDanger : DEFAULTS.aiConfirmDanger,
    gitinLook: GITIN_LOOKS.find((look) => look === stored.gitinLook) ?? DEFAULTS.gitinLook,
    gitinColor: sanitizeHexColor(stored.gitinColor),
    gitinBodyColor: sanitizeHexColor(stored.gitinBodyColor),
    welcomePending: stored.welcomePending === true
  }
}

export async function getSettings(): Promise<AppSettings> {
  return normalizeSettings(await readJson<Partial<AppSettings>>(FILE_NAME, DEFAULTS))
}

/**
 * Only someone with nothing set up yet gets the welcome screen: no settings, no
 * AI settings and no repositories. Runs before anything writes settings.json,
 * or every install would look like an old one.
 */
export async function markFreshInstall(): Promise<void> {
  const app = await readJson<Partial<AppSettings> | null>(FILE_NAME, null)
  const ai = await readJson<unknown>(AI_FILE_NAME, null)
  if (app !== null || ai !== null) return
  if ((await listRecentRepositories()).repos.length > 0) return
  await setAppSettings({ welcomePending: true })
}

// Before the app-wide language existed, only the AI had one ('pt-BR' | 'en',
// in ai-settings.json). Someone who had switched it to English keeps English
// instead of being moved to the OS language. Runs once: afterwards
// settings.json carries `language`, which short-circuits it.
export async function migrateLegacyAiLanguage(): Promise<void> {
  // No fallback to DEFAULTS here: it carries `language`, so a missing
  // settings.json would look already migrated.
  const app = await readJson<Partial<AppSettings>>(FILE_NAME, {})
  if (isLanguagePreference(app.language)) return
  const ai = await readJson<{ language?: unknown }>(AI_FILE_NAME, {})
  await setAppSettings({ language: ai.language === 'en' ? 'en' : 'system' })
}

// Both writers go through updateJson: as two separate read-then-write steps,
// opening a repo (lastRepositoryPath) racing a settings change could have
// either one clobber the other with its stale snapshot.
export async function setLastRepositoryPath(path: string | null): Promise<void> {
  await updateJson<Partial<AppSettings>>(FILE_NAME, DEFAULTS, (current) => ({
    ...normalizeSettings(current),
    lastRepositoryPath: path
  }))
}

export async function setAppSettings(partial: Partial<AppSettings>): Promise<AppSettings> {
  const next = await updateJson<Partial<AppSettings>>(FILE_NAME, DEFAULTS, (current) => ({
    ...normalizeSettings(current),
    ...partial
  }))
  return next as AppSettings
}

// AI provider/model preferences only — API keys are never written here, they
// live exclusively in the OS-backed secret store (see credentials.ts).
const AI_FILE_NAME = 'ai-settings.json'
const AI_DEFAULTS: AiSettings = {
  activeProvider: 'openai',
  keyProvider: 'openai',
  samplingMode: 'system',
  userSampling: SYSTEM_SAMPLING,
  maxDiffChars: DEFAULT_MAX_DIFF_CHARS,
  investigationConcurrency: DEFAULT_INVESTIGATION_CONCURRENCY,
  investigationContextTokens: DEFAULT_INVESTIGATION_CONTEXT_TOKENS,
  reasoningEffort: 'off',
  providers: {
    openai: { model: 'gpt-4o-mini', apiBaseUrl: 'https://api.openai.com/v1' },
    claude: { model: 'claude-sonnet-5', apiBaseUrl: 'https://api.anthropic.com/v1' },
    openrouter: { model: '', apiBaseUrl: 'https://openrouter.ai/api/v1' },
    ollama: { model: 'llama3', apiBaseUrl: 'http://localhost:11434/v1' },
    // No model: LM Studio serves whichever one the user loads.
    lmstudio: { model: '', apiBaseUrl: 'http://localhost:1234/v1' },
    // Same starting point as Ollama — the most common "local server" case —
    // the user overwrites it with their own address if they run something else.
    local: { model: '', apiBaseUrl: 'http://localhost:11434/v1' },
    // No model = the one the harness itself is set to use; no URL, it is a local program.
    'claude-code': { model: '', apiBaseUrl: '' },
    codex: { model: '', apiBaseUrl: '' },
    opencode: { model: '', apiBaseUrl: '' },
    cursor: { model: '', apiBaseUrl: '' },
    copilot: { model: '', apiBaseUrl: '' },
    antigravity: { model: '', apiBaseUrl: '' }
  }
}

export async function getAiSettings(): Promise<AiSettings> {
  const stored = await readJson<AiSettings>(AI_FILE_NAME, AI_DEFAULTS)
  // Merge in defaults field-by-field rather than replacing whole provider
  // blocks, so a settings file saved before default base URLs existed still
  // picks them up instead of staying stuck on an empty string forever.
  const providers = {} as AiSettings['providers']
  for (const key of Object.keys(AI_DEFAULTS.providers) as AiProvider[]) {
    const defaults = AI_DEFAULTS.providers[key]
    const savedProvider = stored.providers?.[key]
    providers[key] = {
      model: savedProvider?.model || defaults.model,
      apiBaseUrl: savedProvider?.apiBaseUrl || defaults.apiBaseUrl
    }
  }
  // An unknown name (hand-edited file, a provider since removed) would make
  // providers[activeProvider] undefined and break the whole AI area.
  const known = (name: unknown): name is AiProvider => typeof name === 'string' && Object.hasOwn(AI_DEFAULTS.providers, name)
  const activeProvider = known(stored.activeProvider) ? stored.activeProvider : AI_DEFAULTS.activeProvider
  // Files from before keyProvider: the active provider when it uses a key.
  const keyProvider =
    known(stored.keyProvider) && !isHarnessProvider(stored.keyProvider)
      ? stored.keyProvider
      : isHarnessProvider(activeProvider)
        ? AI_DEFAULTS.keyProvider
        : activeProvider
  return {
    ...AI_DEFAULTS,
    ...stored,
    // Installs from before sampling profiles have neither field: both fall back
    // to the system profile instead of breaking.
    samplingMode: normalizeSamplingMode(stored.samplingMode),
    userSampling: normalizeSampling(stored.userSampling),
    maxDiffChars: normalizeMaxDiffChars(stored.maxDiffChars),
    investigationConcurrency: clampInteger(stored.investigationConcurrency, 0, 8, AI_DEFAULTS.investigationConcurrency),
    investigationContextTokens: clampInteger(
      stored.investigationContextTokens,
      32_768,
      131_072,
      AI_DEFAULTS.investigationContextTokens
    ),
    reasoningEffort: normalizeReasoningEffort(stored.reasoningEffort),
    activeProvider,
    keyProvider,
    providers
  }
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

export async function setAiSettings(settings: AiSettings): Promise<void> {
  await writeJson(AI_FILE_NAME, settings)
}
