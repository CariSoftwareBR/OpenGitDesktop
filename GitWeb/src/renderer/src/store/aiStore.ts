import { create } from 'zustand'
import { SensitiveBlockedError, withheldForAi } from '../lib/sensitive'
import { basename } from '../lib/path'
import { sanitizeRepositoryName } from '../../../shared/github'
import type { SensitiveFinding } from '../../../shared/sensitiveFiles'
import {
  DEFAULT_CHAT_REASONING_EFFORT,
  isHarnessProvider,
  normalizeMaxDiffChars,
  resolveActiveConfig,
  type AiProvider,
  type AiSettings,
  type ResolvedAiConfig
} from '../../../shared/ai'
import {
  aiNotConfiguredMessage,
  appSystemPrompt,
  personaReminder,
  askAsTeacherInstruction,
  askAsTeacherUserMessage,
  contactProviderFailedMessage,
  diffExplanationHeader,
  diffTruncationNote,
  explainBannerErrorInstruction,
  extractRejectedLargeFiles,
  formatFileLocationFacts,
  formatPublishFacts,
  explainBugDescriptionPrompt,
  explainBugFallback,
  explainDiffFallback,
  explainDiffPrompt,
  formatRepoContext,
  investigationFailedMessage,
  languageInstruction,
  openRepoBeforeFixMessage,
  proposeFixMaskedContentError,
  proposeFixMissingFileError,
  proposeFixStaleFileError,
  reasoningInstruction,
  shouldIncludePrSkills,
  selectScmSkills,
  type AiLanguage,
  type ScmSkillId,
  type WorkflowDraftContext,
  userRequestLabel
} from '../../../shared/aiPrompts'
import {
  TOOL_RULES_SECTION,
  availableTools,
  buildTextualToolsPrompt,
  looksLikeToolCall,
  parseTextualToolCall,
  type ToolCallRequest
} from '../../../shared/aiChat'
import { changedFilesText } from '../lib/ai/commitMessage'
import { listModels, sendToolAwareChatRequest, sendChatRequest, abortChatRequest, type ChatMessage } from '../lib/ai/providers'
import { AiRuleBlockedError, prepareToolCall, executeToolCall, toolSeverity, type ToolPreview } from '../lib/ai/tools'
import { useAppSettingsStore } from './appSettingsStore'
import { useWorkflowDraftStore } from './workflowDraftStore'
import type { AiActionDecision, AiActionOutcome } from '../../../shared/aiActionLog'
import { toToolOutput, type ToolVisual } from '../lib/ai/toolVisuals'
import { useRepoStore } from './repoStore'
import CREATE_PULL_REQUEST_SKILL_PT from '../lib/ai/skills/pt-BR/create-pull-request.md?raw'
import MERGE_PULL_REQUEST_SKILL_PT from '../lib/ai/skills/pt-BR/merge-pull-request.md?raw'
import REVIEW_PULL_REQUEST_SKILL_PT from '../lib/ai/skills/pt-BR/review-pull-request.md?raw'
import CREATE_PULL_REQUEST_SKILL_EN from '../lib/ai/skills/en/create-pull-request.md?raw'
import MERGE_PULL_REQUEST_SKILL_EN from '../lib/ai/skills/en/merge-pull-request.md?raw'
import REVIEW_PULL_REQUEST_SKILL_EN from '../lib/ai/skills/en/review-pull-request.md?raw'
import CREATE_PULL_REQUEST_SKILL_ES from '../lib/ai/skills/es/create-pull-request.md?raw'
import MERGE_PULL_REQUEST_SKILL_ES from '../lib/ai/skills/es/merge-pull-request.md?raw'
import REVIEW_PULL_REQUEST_SKILL_ES from '../lib/ai/skills/es/review-pull-request.md?raw'
import GIT_WORKFLOW_SKILL_PT from '../lib/ai/skills/pt-BR/git-workflow.md?raw'
import MERGE_BRANCH_SKILL_PT from '../lib/ai/skills/pt-BR/merge-branch.md?raw'
import CODEOWNERS_SKILL_PT from '../lib/ai/skills/pt-BR/codeowners.md?raw'
import REPOSITORY_RISK_SKILL_PT from '../lib/ai/skills/pt-BR/repository-risk.md?raw'
import UNWANTED_FILE_SKILL_PT from '../lib/ai/skills/pt-BR/unwanted-file.md?raw'
import PUBLISH_REPOSITORY_SKILL_PT from '../lib/ai/skills/pt-BR/publish-repository.md?raw'
import GIT_WORKFLOW_SKILL_EN from '../lib/ai/skills/en/git-workflow.md?raw'
import MERGE_BRANCH_SKILL_EN from '../lib/ai/skills/en/merge-branch.md?raw'
import CODEOWNERS_SKILL_EN from '../lib/ai/skills/en/codeowners.md?raw'
import REPOSITORY_RISK_SKILL_EN from '../lib/ai/skills/en/repository-risk.md?raw'
import UNWANTED_FILE_SKILL_EN from '../lib/ai/skills/en/unwanted-file.md?raw'
import PUBLISH_REPOSITORY_SKILL_EN from '../lib/ai/skills/en/publish-repository.md?raw'
import GIT_WORKFLOW_SKILL_ES from '../lib/ai/skills/es/git-workflow.md?raw'
import MERGE_BRANCH_SKILL_ES from '../lib/ai/skills/es/merge-branch.md?raw'
import CODEOWNERS_SKILL_ES from '../lib/ai/skills/es/codeowners.md?raw'
import REPOSITORY_RISK_SKILL_ES from '../lib/ai/skills/es/repository-risk.md?raw'
import UNWANTED_FILE_SKILL_ES from '../lib/ai/skills/es/unwanted-file.md?raw'
import PUBLISH_REPOSITORY_SKILL_ES from '../lib/ai/skills/es/publish-repository.md?raw'
import { investigateCommitWithWorkers } from '../lib/ai/commitInvestigation'
import type { InvestigationFinding, InvestigationStep } from '../lib/ai/commitInvestigation'
import { proposeFileFix } from '../lib/ai/proposeFix'
import { formatAiError } from '../lib/ai/errors'
import { getLocale, getT } from '../lib/i18n'

// Same language as the rest of the prompt: small models follow a playbook far
// better when it doesn't switch language mid-prompt.
const PR_SKILLS: Record<AiLanguage, string[]> = {
  'pt-BR': [CREATE_PULL_REQUEST_SKILL_PT, MERGE_PULL_REQUEST_SKILL_PT, REVIEW_PULL_REQUEST_SKILL_PT],
  en: [CREATE_PULL_REQUEST_SKILL_EN, MERGE_PULL_REQUEST_SKILL_EN, REVIEW_PULL_REQUEST_SKILL_EN],
  es: [CREATE_PULL_REQUEST_SKILL_ES, MERGE_PULL_REQUEST_SKILL_ES, REVIEW_PULL_REQUEST_SKILL_ES]
}

const SCM_SKILLS: Record<AiLanguage, Record<ScmSkillId, string>> = {
  'pt-BR': {
    'git-workflow': GIT_WORKFLOW_SKILL_PT,
    'merge-branch': MERGE_BRANCH_SKILL_PT,
    codeowners: CODEOWNERS_SKILL_PT,
    'repository-risk': REPOSITORY_RISK_SKILL_PT,
    'unwanted-file': UNWANTED_FILE_SKILL_PT,
    'publish-repository': PUBLISH_REPOSITORY_SKILL_PT
  },
  en: {
    'git-workflow': GIT_WORKFLOW_SKILL_EN,
    'merge-branch': MERGE_BRANCH_SKILL_EN,
    codeowners: CODEOWNERS_SKILL_EN,
    'repository-risk': REPOSITORY_RISK_SKILL_EN,
    'unwanted-file': UNWANTED_FILE_SKILL_EN,
    'publish-repository': PUBLISH_REPOSITORY_SKILL_EN
  },
  es: {
    'git-workflow': GIT_WORKFLOW_SKILL_ES,
    'merge-branch': MERGE_BRANCH_SKILL_ES,
    codeowners: CODEOWNERS_SKILL_ES,
    'repository-risk': REPOSITORY_RISK_SKILL_ES,
    'unwanted-file': UNWANTED_FILE_SKILL_ES,
    'publish-repository': PUBLISH_REPOSITORY_SKILL_ES
  }
}

export type ToolCallStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
export type AssistantPhase = 'idle' | 'thinking' | 'executing'

export interface UiToolCall {
  call: ToolCallRequest
  preview: ToolPreview
  // What prepareToolCall resolved (generated commit message, detected head
  // branch, etc.) — this, not the model's raw arguments, is what actually
  // gets executed on approval.
  resolvedArgs: Record<string, string>
  /**
   * The repository open when the card was prepared. Execute acts on whatever
   * repo is open: approving after switching would run it on another one.
   */
  repoPath: string | null
  status: ToolCallStatus
  result?: string
  /** Card the chat draws for the result; the model only ever sees `result`. */
  visual?: ToolVisual
  /** Commit refused by the sensitive-file check: the chat draws its own card. */
  sensitive?: SensitiveFinding[]
}

export interface ToolFeedbackEntry {
  name: string
  result: string
}

export interface ChatUiMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  toolCalls?: UiToolCall[]
  // Present only on synthetic follow-up messages that report tool results
  // back into the conversation — lets the UI render a friendly icon/label
  // per tool instead of the raw "[Tool feedback] tool_name: ..." text that
  // still goes into `content` for the model to read.
  toolFeedback?: ToolFeedbackEntry[]
  /** Sent to the model only — never rendered in the chat UI. */
  modelInstruction?: string
  /** Live per-file progress for the specialized commit bug investigation. */
  investigation?: {
    /** Where the findings were made: their paths mean nothing in another repository. */
    repoPath: string
    completed: number
    total: number
    active: number
    stage: 'exploring' | 'consolidating' | 'completed'
    steps: InvestigationStep[]
    problemPaths: string[]
    findings: InvestigationFinding[]
  }
}

export interface PendingFix {
  finding: InvestigationFinding
  /** Repository the fix was computed in; it is never written into another one. */
  repoPath: string
  path: string
  diff: string
  newContent: string
  /** File content the proposal was computed from, to detect edits made while it waited. */
  baseContent: string
  status: 'proposing' | 'ready' | 'applying'
}

/**
 * Approval gates waiting on the user. Read-only tools run without asking (see the
 * auto-approve loop below), so they pass through pending/running in a blink —
 * counting them would flash an approval that was never being waited on.
 */
export function countPendingGates(messages: ChatUiMessage[]): number {
  return messages.reduce(
    (n, m) => n + (m.toolCalls?.filter((c) => c.status === 'pending' && toolSeverity(c.call.name) !== 'read').length ?? 0),
    0
  )
}

export function credentialKey(provider: string): string {
  return `GitWeb/AI/${provider}`
}

// Self-hosted servers (Ollama, LM Studio, a local OpenAI-compatible endpoint) typically
// don't check auth at all, so an empty key there is a valid, configured
// state — only the cloud providers actually require one.
export const KEYLESS_PROVIDERS = new Set<AiProvider>(['ollama', 'lmstudio', 'local'])

// The one place that decides "is there a usable AI provider right now" —
// every gate that disables an AI feature (chat composer, commit-message
// button, …) must go through this, so a fresh install with a default model
// but no API key reads as NOT configured instead of sailing through to a
// 401 from the provider.
export function isAiConfigured(settings: AiSettings | null, apiKey: string): boolean {
  if (!settings) return false
  // A local harness signs in on its own, and no model means the one it is set to use.
  if (isHarnessProvider(settings.activeProvider)) return true
  const hasModel = Boolean(settings.providers[settings.activeProvider].model.trim())
  if (!hasModel) return false
  if (KEYLESS_PROVIDERS.has(settings.activeProvider)) return true
  return apiKey.trim().length > 0
}

// The single place every call site (chat, commit-message generation, tool
// execution) goes through to get a validated AI config. Centralizing this
// here is what stops each caller from re-implementing its own settings/apiKey
// check — and drifting out of sync, like the commit tool's stale `!apiKey`
// check once did, breaking self-hosted servers that don't require a key.
export async function getActiveAiConfig(): Promise<{ settings: AiSettings; apiKey: string; config: ResolvedAiConfig }> {
  let { settings, apiKey } = useAiStore.getState()
  if (!settings) {
    await useAiStore.getState().loadSettings()
    ;({ settings, apiKey } = useAiStore.getState())
  }
  if (!settings || !isAiConfigured(settings, apiKey)) {
    throw new Error(aiNotConfiguredMessage(getLocale()))
  }
  return { settings, apiKey, config: resolveActiveConfig(settings) }
}

// Providers that rejected a native `tools` array, keyed by provider|baseUrl|model.
// Remembered for the app session so the retry penalty is paid only once —
// ported from AiChatService's NativeToolsUnsupported dictionary.
const nativeToolsUnsupported = new Set<string>()
const UNSUPPORTED_TOOLS_STATUS_CODES = new Set([400, 404, 422, 501])
// Models that rejected `reasoning_effort` (gpt-4o, many Ollama/local servers),
// keyed like nativeToolsUnsupported; the chat then sends requests without it.
const reasoningEffortUnsupported = new Set<string>()
const UNSUPPORTED_REASONING_STATUS_CODES = new Set([400, 422])
const MAX_TOOL_ROUNDS_PER_REQUEST = 25

function configKey(config: ResolvedAiConfig): string {
  return `${config.provider}|${config.apiBaseUrl}|${config.model}`
}

/**
 * Config for a model call a chat tool makes on the chat's behalf (e.g. the
 * resolve_conflict proposal). It follows the chat's effort selector, the one
 * the user is looking at, instead of the saved setting, and drops the effort
 * for a model the chat already found rejects it.
 */
export function chatToolAiConfig(settings: AiSettings): ResolvedAiConfig {
  const config = resolveActiveConfig(settings, useAiStore.getState().chatReasoningEffort)
  return reasoningEffortUnsupported.has(configKey(config)) ? resolveActiveConfig(settings, 'off') : config
}

function workflowDraftContext(): WorkflowDraftContext | null {
  // What Gitin is shown here is what an edit_workflow_draft it sends back was written against.
  useWorkflowDraftStore.getState().markSeenByGitin()
  const { draft, beforeGitin } = useWorkflowDraftStore.getState()
  return draft ? { ...draft, gitinChanged: beforeGitin !== null } : null
}

function buildRepoContext(language: AiLanguage): string {
  const repo = useRepoStore.getState()
  const branch = repo.branches.find((b) => b.isCurrent)?.name ?? (repo.status ? (repo.status.branch ?? getT().tools.detachedHead) : '?')
  const changed = repo.status?.entries ?? []
  const lastCommits = repo.log
    .slice(0, 5)
    .map((c) => `${c.shortHash} ${c.summary}`)
    .join('\n')

  return formatRepoContext(language, {
    repoPath: repo.currentRepoPath,
    branch,
    upstream: repo.status?.upstream
      ? { name: repo.status.upstream, ahead: repo.status.ahead, behind: repo.status.behind }
      : null,
    statusLines: changedFilesText(changed),
    lastCommits,
    caseCollisions: repo.status?.caseCollisions,
    protectedBranches: useAppSettingsStore.getState().settings?.aiProtectedBranches ?? [],
    workflowDraft: workflowDraftContext(),
    onActionsTab: repo.view === 'actions'
  })
}

/**
 * Records a decision on an action that changes something (Settings › Ações da
 * IA › Registro). Read-only lookups are not logged. Best effort: a failed
 * write must never get in the way of the action itself.
 */
function logAiAction(uiCall: UiToolCall, decision: AiActionDecision, outcome: AiActionOutcome | null, detail: string | null): void {
  const severity = uiCall.preview.severity ?? toolSeverity(uiCall.call.name)
  if (severity === 'read') return
  void window.api.aiLog
    .record({
      repoPath: uiCall.repoPath,
      tool: uiCall.call.name,
      headline: uiCall.preview.headline,
      severity,
      decision,
      outcome,
      detail
    })
    .catch(() => undefined)
}

// Recomputed every turn from the whole conversation (the error may be many
// messages back) so the facts follow the repo as each tool runs. Best effort:
// a failed lookup only means the model gets the skill without the facts.
async function unwantedFileFacts(messages: ChatUiMessage[], language: AiLanguage): Promise<string> {
  const repoPath = useRepoStore.getState().currentRepoPath
  if (!repoPath) return ''
  const userText = messages
    .filter((m) => m.role === 'user' && !m.toolFeedback)
    .map((m) => m.content)
    .join('\n')
  const paths = extractRejectedLargeFiles(userText)
  if (paths.length === 0) return ''

  try {
    const facts = await Promise.all(
      paths.map(async (path) => ({
        ...(await window.api.git.locateFileInHistory(repoPath, path)),
        ignored: await window.api.git.isPathIgnored(repoPath, path)
      }))
    )
    return formatFileLocationFacts(language, facts)
  } catch {
    return ''
  }
}

// Read fresh each turn while the publish skill is active, so the next step
// follows the repo (a commit made, a sign-in done). Best effort, like above.
async function publishFacts(language: AiLanguage): Promise<string> {
  const repoPath = useRepoStore.getState().currentRepoPath
  if (!repoPath) return ''
  try {
    const [origin, status, log, user] = await Promise.all([
      window.api.git.remoteUrl(repoPath),
      window.api.git.status(repoPath),
      window.api.git.log(repoPath, 100),
      window.api.github.getSession('github.com').catch(() => null)
    ])
    return formatPublishFacts(language, {
      hasOrigin: Boolean(origin),
      branch: status.branch,
      commits: log.length,
      uncommitted: status.entries.length,
      githubLogin: user?.login ?? null,
      folderName: sanitizeRepositoryName(basename(repoPath))
    })
  } catch {
    return ''
  }
}

interface AiState {
  settings: AiSettings | null
  apiKey: string
  messages: ChatUiMessage[]
  isBusy: boolean
  phase: AssistantPhase
  error: string | null
  /** The last "Test connection" in the AI settings; kept apart from the chat's error. */
  testResult: { ok: true; model: string } | { ok: false; message: string } | null
  models: string[]
  /** Docked chat panel open alongside the current Git view. */
  panelOpen: boolean
  /** Chat detached into a freely movable/resizable floating window. */
  floating: boolean
  pendingFix: PendingFix | null

  loadSettings: () => Promise<void>
  saveSettings: (settings: AiSettings) => Promise<void>
  updateInvestigationSettings: (partial: Partial<Pick<AiSettings, 'investigationConcurrency' | 'investigationContextTokens'>>) => Promise<void>
  /** Chat-only effort: starts at the chat default on every new chat and is never saved to settings. */
  chatReasoningEffort: AiSettings['reasoningEffort']
  setChatReasoningEffort: (effort: AiSettings['reasoningEffort']) => void
  setApiKey: (key: string) => void
  testConnection: () => Promise<void>
  loadModels: () => Promise<void>
  explainBugDescription: (description: string) => Promise<string>
  /** Explains one visible file diff in an isolated AI request. */
  explainDiff: (path: string, diff: string) => Promise<void>
  /** Explains a red-banner error via a system prompt; the reply appears in chat. */
  explainBannerError: (errorText: string) => Promise<void>
  sendMessage: (text: string) => Promise<void>
  /** Opens the chat and asks about a topic; the teacher framing is hidden from the UI. */
  askAsTeacher: (topic: string) => Promise<void>
  investigateCommit: (commit: { hash: string; shortHash: string; summary: string }) => Promise<void>
  proposeFix: (finding: InvestigationFinding) => Promise<void>
  applyPendingFix: () => Promise<void>
  dismissPendingFix: () => void
  approveToolCall: (messageId: string, callId: string) => Promise<void>
  cancelToolCall: (messageId: string, callId: string) => void
  retryToolCall: (messageId: string, callId: string) => Promise<void>
  retryAssistantTurn: () => Promise<void>
  stopGeneration: () => void
  clearChat: () => void
  clearError: () => void
  /** The message being written: it outlives the chat's own screen, closed or swapped by any navigation. */
  chatDraft: string
  setChatDraft: (text: string) => void
  setPanelOpen: (open: boolean) => void
  setFloating: (floating: boolean) => void
}

function newId(): string {
  return Math.random().toString(36).slice(2)
}

/** Bumped on stop / new send so in-flight turns discard their result. */
let activeTurn = 0
let activeRequestId: string | null = null
const activeInvestigationRequestIds = new Set<string>()

function abortActiveRequest(): void {
  if (activeRequestId) void abortChatRequest(activeRequestId)
  activeRequestId = null
}

function abortInvestigationRequests(): void {
  for (const requestId of activeInvestigationRequestIds) void abortChatRequest(requestId)
  activeInvestigationRequestIds.clear()
}

/** Marks the assistant busy for a request made outside the chat; the function returned ends it. */
function holdBusy(): () => void {
  const turn = activeTurn
  const wasBusy = useAiStore.getState().isBusy
  useAiStore.setState({ isBusy: true })
  return () => {
    // A chat turn, running before or started meanwhile, and an approved action clear their own.
    if (!wasBusy && turn === activeTurn && !hasRunningCall()) useAiStore.setState({ isBusy: false })
  }
}

function nextRequestId(): string {
  return `req-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/**
 * One the system can no longer decrypt (another computer, a lost keyring) counts as none, with the
 * reason: the settings must still open, or there would be nowhere to type it again.
 */
async function readApiKey(provider: AiProvider): Promise<{ apiKey: string; error?: string }> {
  try {
    return { apiKey: (await window.api.secrets.get(credentialKey(provider))) ?? '' }
  } catch (err) {
    return { apiKey: '', error: formatAiError(err) }
  }
}

export const useAiStore = create<AiState>((set, get) => ({
  settings: null,
  apiKey: '',
  messages: [],
  chatReasoningEffort: DEFAULT_CHAT_REASONING_EFFORT,
  isBusy: false,
  phase: 'idle',
  error: null,
  testResult: null,
  models: [],
  chatDraft: '',
  panelOpen: false,
  // Opens as a card beside the island; the pin docks it as a side panel.
  floating: true,
  pendingFix: null,

  loadSettings: async () => {
    const settings = await window.api.ai.getSettings()
    set({ settings, ...(await readApiKey(settings.activeProvider)) })
  },

  saveSettings: async (settings: AiSettings) => {
    const live = get().settings
    const merged = {
      ...settings,
      // The one place it follows the choice: every save that picks a key provider remembers it.
      keyProvider: isHarnessProvider(settings.activeProvider) ? settings.keyProvider : settings.activeProvider,
      // Same floor main applies on read, so this session uses what the next one will.
      maxDiffChars: normalizeMaxDiffChars(settings.maxDiffChars),
      investigationConcurrency: live?.investigationConcurrency ?? settings.investigationConcurrency,
      investigationContextTokens: live?.investigationContextTokens ?? settings.investigationContextTokens
    }
    await window.api.ai.setSettings(merged)
    set({ settings: merged, ...(await readApiKey(merged.activeProvider)), models: [] })
  },

  updateInvestigationSettings: async (partial) => {
    const current = get().settings
    if (!current) return
    const settings = { ...current, ...partial }
    set({ settings })
    await window.api.ai.setSettings(settings)
  },

  setChatReasoningEffort: (effort) => set({ chatReasoningEffort: effort }),

  setApiKey: (key: string) => {
    const { settings } = get()
    set({ apiKey: key })
    if (settings) {
      void window.api.secrets.save(credentialKey(settings.activeProvider), key).catch((err) => {
        set({ error: err instanceof Error ? err.message : String(err) })
      })
    }
  },

  testConnection: async () => {
    const { settings, apiKey } = get()
    if (!settings) return
    const release = holdBusy()
    set({ testResult: null })
    try {
      const config = resolveActiveConfig(settings)
      await sendChatRequest(config, apiKey, [{ role: 'user', content: getT().stores.aiPing }])
      set({ testResult: { ok: true, model: config.model.trim() } })
    } catch (err) {
      set({ testResult: { ok: false, message: formatAiError(err) } })
    } finally {
      release()
    }
  },

  loadModels: async () => {
    const { settings, apiKey } = get()
    if (!settings) return
    const release = holdBusy()
    set({ error: null })
    try {
      const models = await listModels(resolveActiveConfig(settings), apiKey)
      if (get().settings?.activeProvider === settings.activeProvider) set({ models })
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) })
    } finally {
      release()
    }
  },

  explainBugDescription: async (description: string) => {
    const { settings, apiKey } = get()
    if (!settings || !isAiConfigured(settings, apiKey)) {
    throw new Error(aiNotConfiguredMessage(getLocale()))
  }
    const response = await sendChatRequest(resolveActiveConfig(settings), apiKey, [
      {
        role: 'system',
        content: explainBugDescriptionPrompt(getLocale())
      },
      { role: 'user', content: description }
    ])
    return response.content.trim() || explainBugFallback(getLocale())
  },

  explainDiff: async (path: string, diff: string) => {
    const { settings, apiKey } = get()
    if (!settings || !diff.trim() || !isAiConfigured(settings, apiKey)) return

    // Each explanation starts a fresh conversation: drop whatever was there
    // (and abort anything still running) so the answer is the whole chat.
    get().clearChat()

    const turn = ++activeTurn
    const maxChars = normalizeMaxDiffChars(settings.maxDiffChars)
    const wasTruncated = diff.length > maxChars
    // A new file's "diff" is its raw content, with no header for the main
    // process to recognize a .env or a key by — mask it here, by path.
    const masked = withheldForAi(path, diff)
    const diffForAnalysis = masked.slice(0, maxChars)
    const requestId = nextRequestId()

    set({ panelOpen: true, isBusy: true, phase: 'thinking', error: null })
    activeRequestId = requestId
    try {
      const response = await sendChatRequest(
        resolveActiveConfig(settings),
        apiKey,
        [
          {
            role: 'system',
            content: explainDiffPrompt(getLocale())
          },
          {
            role: 'user',
            content: `Arquivo: ${path}\n\nDiff:\n\`\`\`diff\n${diffForAnalysis}\n\`\`\``
          }
        ],
        [],
        requestId
      )
      if (activeRequestId === requestId) activeRequestId = null
      if (turn !== activeTurn) return

      const truncationNote = wasTruncated ? diffTruncationNote(getLocale()) : ''
      const content = response.content.trim() || explainDiffFallback(getLocale())
      set((state) => ({
        messages: [
          ...state.messages,
          {
            id: newId(),
            role: 'assistant',
            content: `${diffExplanationHeader(getLocale(), path)}${content}${truncationNote}`
          }
        ]
      }))
    } catch (error) {
      if (turn !== activeTurn) return
      set({ error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (activeRequestId === requestId) activeRequestId = null
      if (turn === activeTurn) set({ isBusy: false, phase: 'idle' })
    }
  },

  explainBannerError: async (errorText: string) => {
    const { settings, apiKey, messages } = get()
    if (!settings || !errorText.trim() || !isAiConfigured(settings, apiKey)) return

    // A regular tool-aware turn with the error as the user's message: it stays
    // in the history, so the skill for it is detected now and on every follow-up.
    const turn = ++activeTurn
    const userMessage: ChatUiMessage = {
      id: newId(),
      role: 'user',
      content: errorText.trim(),
      modelInstruction: explainBannerErrorInstruction(getLocale())
    }
    set({ panelOpen: true, messages: [...messages, userMessage], isBusy: true, phase: 'thinking', error: null })

    await requestAssistantTurn(get, set, turn)
    if (turn !== activeTurn) return
    set({ isBusy: false, phase: 'idle' })
  },

  sendMessage: async (text: string) => {
    const { settings, messages } = get()
    if (!settings || !text.trim()) return

    const turn = ++activeTurn
    const userMessage: ChatUiMessage = { id: newId(), role: 'user', content: text.trim() }
    set({ messages: [...messages, userMessage], isBusy: true, phase: 'thinking', error: null })

    await requestAssistantTurn(get, set, turn)
    if (turn !== activeTurn) return
    set({ isBusy: false, phase: 'idle' })
  },

  askAsTeacher: async (topic: string) => {
    const { settings, messages } = get()
    if (!settings || !topic.trim()) return

    const turn = ++activeTurn
    const subject = topic.trim()
    const userMessage: ChatUiMessage = {
      id: newId(),
      role: 'user',
      content: askAsTeacherUserMessage(getLocale(), subject),
      modelInstruction: askAsTeacherInstruction(getLocale(), subject)
    }
    set({
      panelOpen: true,
      messages: [...messages, userMessage],
      isBusy: true,
      phase: 'thinking',
      error: null
    })

    await requestAssistantTurn(get, set, turn)
    if (turn !== activeTurn) return
    set({ isBusy: false, phase: 'idle' })
  },

  investigateCommit: async (commit: { hash: string; shortHash: string; summary: string }) => {
    const { settings, apiKey } = get()
    const repoPath = useRepoStore.getState().currentRepoPath
    if (!settings || !repoPath || !isAiConfigured(settings, apiKey)) return

    abortActiveRequest()
    abortInvestigationRequests()

    const turn = ++activeTurn
    const progressMessageId = newId()
    const progressMessage: ChatUiMessage = {
      id: progressMessageId,
      role: 'assistant',
      content: ''
    }
    set({
      panelOpen: true,
      messages: [progressMessage],
      isBusy: true,
      phase: 'executing',
      error: null
    })

    try {
      const result = await investigateCommitWithWorkers({
        repoPath,
        commit,
        settings,
        apiKey,
        config: resolveActiveConfig(settings),
        isCancelled: () => turn !== activeTurn,
        registerRequest: (requestId) => activeInvestigationRequestIds.add(requestId),
        unregisterRequest: (requestId) => activeInvestigationRequestIds.delete(requestId),
        onProgress: ({ completed, total, active, stage, steps, problemPaths, findings }) => {
          if (turn !== activeTurn) return
          set((state) => ({
            messages: state.messages.map((message) =>
              message.id === progressMessageId
                ? { ...message, investigation: { repoPath, completed, total, active, stage, steps, problemPaths, findings } }
                : message
            )
          }))
        }
      })
      if (turn !== activeTurn || result === null) return
      set((state) => ({
        messages: state.messages.map((message) => (message.id === progressMessageId ? { ...message, content: result } : message))
      }))
    } catch (error) {
      if (turn !== activeTurn) return
      const message = formatAiError(error)
      set((state) => ({
        messages: state.messages.map((item) =>
          item.id === progressMessageId
            ? {
                ...item,
                content: investigationFailedMessage(getLocale(), message),
                investigation: item.investigation
                  ? { ...item.investigation, stage: 'completed', active: 0 }
                  : item.investigation
              }
            : item
        ),
        error: message
      }))
    } finally {
      if (turn === activeTurn) set({ isBusy: false, phase: 'idle' })
    }
  },

  proposeFix: async (finding) => {
    const repoPath = useRepoStore.getState().currentRepoPath
    const { settings, apiKey } = get()
    if (!repoPath) {
      set({ error: openRepoBeforeFixMessage(getLocale()) })
      return
    }
    const madeIn = get().messages.find((m) => m.investigation?.findings.includes(finding))?.investigation?.repoPath
    if (madeIn && madeIn !== repoPath) {
      set({ error: getT().stores.actionRepoChanged(madeIn) })
      return
    }
    if (!settings || !isAiConfigured(settings, apiKey)) {
      set({ error: aiNotConfiguredMessage(getLocale()) })
      return
    }
    const requestId = nextRequestId()
    activeInvestigationRequestIds.add(requestId)
    set({
      pendingFix: { finding, repoPath, path: finding.path, diff: '', newContent: '', baseContent: '', status: 'proposing' },
      isBusy: true,
      error: null
    })
    // Dismissed or replaced meanwhile: the proposal is no longer wanted. Another
    // repository opened: it was computed from files that are not on screen.
    const superseded = (): boolean => {
      if (get().pendingFix?.finding !== finding) return true
      if (useRepoStore.getState().currentRepoPath === repoPath) return false
      set({ pendingFix: null, isBusy: false })
      return true
    }
    try {
      const fileContent = await window.api.fs.readRepoFile(repoPath, finding.path)
      if (withheldForAi(finding.path, fileContent) !== fileContent) throw new Error(proposeFixMaskedContentError(getLocale()))
      const proposed = await proposeFileFix({
        finding,
        fileContent,
        language: getLocale(),
        config: resolveActiveConfig(settings),
        apiKey,
        requestId
      })
      if (superseded()) return
      set({
        pendingFix: {
          finding,
          repoPath,
          path: finding.path,
          diff: proposed.diff,
          newContent: proposed.content,
          baseContent: fileContent,
          status: 'ready'
        },
        isBusy: false
      })
    } catch (error) {
      if (superseded()) return
      const formatted = formatAiError(error)
      const missing = /ENOENT|no such file or directory/i.test(formatted)
      set({
        pendingFix: null,
        isBusy: false,
        error: missing
          ? proposeFixMissingFileError(getLocale(), finding.path)
          : formatted
      })
    } finally {
      activeInvestigationRequestIds.delete(requestId)
    }
  },

  applyPendingFix: async () => {
    const pending = get().pendingFix
    const repoPath = useRepoStore.getState().currentRepoPath
    if (!pending || pending.status !== 'ready' || !repoPath) return
    if (pending.repoPath !== repoPath) {
      set({ pendingFix: null, error: getT().stores.actionRepoChanged(pending.repoPath) })
      return
    }
    const language = getLocale()
    set({ pendingFix: { ...pending, status: 'applying' }, isBusy: true, error: null })
    try {
      // The dialog can sit open for a long time; writing the whole file blindly would
      // silently drop anything that changed on disk meanwhile (editor, pull, other fix).
      const current = await window.api.fs.readRepoFile(repoPath, pending.path)
      if (current !== pending.baseContent) {
        set({
          pendingFix: { ...pending, status: 'ready' },
          isBusy: false,
          error: proposeFixStaleFileError(language, pending.path)
        })
        return
      }
      await window.api.fs.writeRepoFile(repoPath, pending.path, pending.newContent)
      set({ pendingFix: null, isBusy: false })
      await useRepoStore.getState().refreshStatus()
      useRepoStore.getState().setView('changes')
      await useRepoStore.getState().selectFile(pending.path, false)
    } catch (error) {
      set({
        pendingFix: { ...pending, status: 'ready' },
        isBusy: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  },

  dismissPendingFix: () => set({ pendingFix: null }),

  approveToolCall: async (messageId: string, callId: string) => {
    const message = get().messages.find((m) => m.id === messageId)
    const uiCall = message?.toolCalls?.find((c) => c.call.id === callId)
    // Only a card waiting for approval can be approved: anything else (a
    // failed card, a double click) must not run the action.
    if (!uiCall || uiCall.status !== 'pending') return
    // Not bumped: two cards approved together must not cancel each other; a Stop must.
    const turn = activeTurn
    set({ isBusy: true, phase: 'executing' })

    // Logged from the run itself: the chat may have been cleared meanwhile.
    const { status, result, blocked } = await runToolCall(set, messageId, callId, uiCall)
    if (blocked) logAiAction(uiCall, 'blocked', null, result)
    else logAiAction(uiCall, 'approved', status, result)
    if (turn !== activeTurn) return
    await continueIfAllResolved(get, set, messageId)
    // The turn it started has settled the state itself, or a newer one owns it.
    if (turn !== activeTurn) return
    // Another card approved together is still running: the last one finishes the turn.
    if (hasRunningCall()) return
    set({ isBusy: false, phase: 'idle' })
  },

  cancelToolCall: (messageId: string, callId: string) => {
    const uiCall = get()
      .messages.find((m) => m.id === messageId)
      ?.toolCalls?.find((c) => c.call.id === callId)
    if (uiCall?.status === 'pending') logAiAction(uiCall, 'rejected', null, null)
    updateToolCall(set, messageId, callId, 'cancelled', getT().stores.actionCancelled)
    void continueIfAllResolved(get, set, messageId)
  },

  // Retry prepares the action again instead of running it: the card comes
  // back for approval (with the danger double-click), with arguments resolved
  // against the repository as it is now. A card that failed in prepare —
  // including one blocked by a rule — never had resolved arguments at all.
  retryToolCall: async (messageId: string, callId: string) => {
    const uiCall = get()
      .messages.find((m) => m.id === messageId)
      ?.toolCalls?.find((c) => c.call.id === callId)
    if (!uiCall || uiCall.status !== 'failed') return
    const [fresh] = await buildUiToolCalls([uiCall.call], useRepoStore.getState().currentRepoPath)
    // Only over the card that was retried: a second click's answer must not bring back one already approved.
    const shown = get().messages.find((m) => m.id === messageId)?.toolCalls?.includes(uiCall)
    if (!shown) return
    set((state) => ({
      messages: state.messages.map((m) =>
        m.id !== messageId ? m : { ...m, toolCalls: m.toolCalls?.map((c) => (c === uiCall ? fresh : c)) }
      )
    }))
    // Read-only lookups never wait for approval.
    if (fresh.status === 'pending' && toolSeverity(fresh.call.name) === 'read') await get().approveToolCall(messageId, callId)
  },

  retryAssistantTurn: async () => {
    const { settings, messages, phase, isBusy } = get()
    if (!settings || isBusy || phase !== 'idle') return
    if (messages.length === 0) return
    const turn = ++activeTurn
    set({ isBusy: true, phase: 'thinking', error: null })
    await requestAssistantTurn(get, set, turn)
    if (turn !== activeTurn) return
    set({ isBusy: false, phase: 'idle' })
  },

  stopGeneration: () => {
    activeTurn++
    abortActiveRequest()
    abortInvestigationRequests()
    set((state) => ({
      messages: state.messages.map((message) =>
        message.investigation
          ? {
              ...message,
              investigation: {
                ...message.investigation,
                active: 0,
                steps: message.investigation.steps.map((step) =>
                  step.status === 'pending' || step.status === 'running' ? { ...step, status: 'cancelled' } : step
                )
              }
            }
          : message
      ),
      isBusy: false,
      phase: 'idle',
      error: null
    }))
  },

  clearChat: () => {
    activeTurn++
    abortActiveRequest()
    abortInvestigationRequests()
    set({
      messages: [],
      isBusy: false,
      phase: 'idle',
      error: null,
      pendingFix: null,
      chatReasoningEffort: DEFAULT_CHAT_REASONING_EFFORT
    })
  },
  clearError: () => set({ error: null }),
  setChatDraft: (text) => set({ chatDraft: text }),
  setPanelOpen: (open) => set({ panelOpen: open }),
  setFloating: (floating) => set({ floating })
}))

/**
 * Actions still running, with the turn each started in: one left behind by a
 * Stop runs to its end, but nothing waits for it any more.
 */
const runningCalls = new Set<{ messageId: string; turn: number }>()

function hasRunningCall(messageId?: string): boolean {
  return [...runningCalls].some((c) => c.turn === activeTurn && (!messageId || c.messageId === messageId))
}

/** `blocked`: a Settings rule refused it at run time (the branch changed while the card waited). */
async function runToolCall(
  set: (partial: Partial<AiState> | ((state: AiState) => Partial<AiState>)) => void,
  messageId: string,
  callId: string,
  uiCall: UiToolCall
): Promise<{ status: 'completed' | 'failed'; result: string; blocked: boolean }> {
  updateToolCall(set, messageId, callId, 'running', uiCall.result ?? '')

  const openRepo = useRepoStore.getState().currentRepoPath
  if (toolSeverity(uiCall.call.name) !== 'read' && uiCall.repoPath !== openRepo) {
    const refusal = getT().stores.actionRepoChanged(uiCall.repoPath ?? '—')
    updateToolCall(set, messageId, callId, 'failed', refusal)
    return { status: 'failed', result: refusal, blocked: false }
  }

  const running = { messageId, turn: activeTurn }
  runningCalls.add(running)
  let result: string
  let visual: ToolVisual | undefined
  let status: 'completed' | 'failed'
  let blocked = false
  try {
    const output = toToolOutput(await executeToolCall({ ...uiCall.call, arguments: uiCall.resolvedArgs }))
    result = output.text
    visual = output.visual
    status = 'completed'
  } catch (err) {
    result = err instanceof Error ? err.message : String(err)
    status = 'failed'
    blocked = err instanceof AiRuleBlockedError
  }
  runningCalls.delete(running)

  updateToolCall(set, messageId, callId, status, result, visual)
  return { status, result, blocked }
}

function updateToolCall(
  set: (partial: Partial<AiState> | ((state: AiState) => Partial<AiState>)) => void,
  messageId: string,
  callId: string,
  status: ToolCallStatus,
  result: string,
  visual?: ToolVisual
): void {
  set((state) => ({
    messages: state.messages.map((m) =>
      m.id !== messageId
        ? m
        : {
            ...m,
            toolCalls: m.toolCalls?.map((c) => (c.call.id === callId ? { ...c, status, result, visual } : c))
          }
    )
  }))
}

async function continueIfAllResolved(
  get: () => AiState,
  set: (partial: Partial<AiState> | ((state: AiState) => Partial<AiState>)) => void,
  messageId: string
): Promise<void> {
  const message = get().messages.find((m) => m.id === messageId)
  if (!message?.toolCalls || message.toolCalls.some((c) => c.status === 'pending') || hasRunningCall(messageId)) return

  // Read-only tools run without an approval click, so a model that keeps
  // calling them would loop (and bill) forever. Stop after a bounded number of
  // tool rounds since the user last typed something.
  const messages = get().messages
  let roundsSinceUser = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'user' && !m.toolFeedback) break
    if (m.role === 'user') roundsSinceUser++
  }
  if (roundsSinceUser >= MAX_TOOL_ROUNDS_PER_REQUEST) {
    set({
      isBusy: false,
      phase: 'idle',
      error: getT().stores.tooManyToolRounds(MAX_TOOL_ROUNDS_PER_REQUEST)
    })
    return
  }

  const noResult = getT().stores.noResult
  const summary = message.toolCalls
    .map((c) => `[Tool feedback] ${c.call.name}: ${c.result ?? noResult}`)
    .join('\n')
  const toolFeedback: ToolFeedbackEntry[] = message.toolCalls.map((c) => ({
    name: c.call.name,
    result: c.result ?? noResult
  }))
  const followUp: ChatUiMessage = { id: newId(), role: 'user', content: summary, toolFeedback }
  // A question asked while this card waited: the new turn answers both.
  abortActiveRequest()
  const turn = ++activeTurn
  set((state) => ({ messages: [...state.messages, followUp], isBusy: true, phase: 'thinking' }))
  await requestAssistantTurn(get, set, turn)
  if (turn !== activeTurn) return
  set({ isBusy: false, phase: 'idle' })
}

// Builds UiToolCall entries for every tool call the assistant proposed,
// running prepareToolCall (live, read-only git/GitHub calls) for each one.
// A tool whose prepare step throws (e.g. missing param, no GitHub remote)
// is surfaced as an already-failed card instead of a crash, mirroring how
// AiToolService.PrepareAsync exceptions became tool failures in the C# app.
// `repoPath`: the repository the request was about. Calls that arrive with
// another one open would be prepared, and approved, for the wrong one.
async function buildUiToolCalls(calls: ToolCallRequest[], repoPath: string | null): Promise<UiToolCall[]> {
  return Promise.all(
    calls.map(async (call): Promise<UiToolCall> => {
      try {
        if (useRepoStore.getState().currentRepoPath !== repoPath) throw new Error(getT().stores.actionRepoChanged(repoPath ?? '—'))
        const { preview, resolvedArgs } = await prepareToolCall(call)
        return { call, preview, resolvedArgs, repoPath, status: 'pending' }
      } catch (err) {
        const failed: UiToolCall = {
          call,
          preview: { headline: getT().tools.label[call.name] ?? call.name, fields: [], severity: toolSeverity(call.name) },
          resolvedArgs: call.arguments,
          repoPath,
          status: 'failed',
          result: err instanceof Error ? err.message : String(err),
          sensitive: err instanceof SensitiveBlockedError ? err.findings : undefined
        }
        if (err instanceof AiRuleBlockedError) logAiAction(failed, 'blocked', null, err.message)
        return failed
      }
    })
  )
}

function buildApiHistory(messages: ChatUiMessage[], useNative: boolean, language: AiLanguage): ChatMessage[] {
  const history: ChatMessage[] = []

  for (const m of messages) {
    if (m.role === 'user' && m.toolFeedback) {
      // Native protocol replays tool results from the preceding assistant
      // message; the synthetic user summary is only for textual fallback.
      if (!useNative) history.push({ role: 'user', content: m.content })
      continue
    }

    if (m.role === 'user') {
      // Neutral label: modelInstruction now carries more than the teacher
      // persona, and each instruction names its own role/context anyway.
      const content = m.modelInstruction
        ? `${m.modelInstruction}\n\n${userRequestLabel(language)}: ${m.content}`
        : m.content
      history.push({ role: 'user', content })
      continue
    }

    const resolved = m.toolCalls?.filter(
      (c) => c.status === 'completed' || c.status === 'failed' || c.status === 'cancelled'
    )
    if (useNative && resolved && resolved.length > 0) {
      history.push({
        role: 'assistant',
        content: m.content,
        toolCalls: resolved.map((c) => c.call)
      })
      for (const c of resolved) {
        history.push({
          role: 'tool',
          toolCallId: c.call.id,
          toolName: c.call.name,
          content: c.result ?? ''
        })
      }
    } else if (m.content.trim()) {
      // Only cards still waiting, or an answer that came empty: providers refuse a message with nothing in it.
      history.push({ role: 'assistant', content: m.content })
    }
  }

  // An older card answered after a newer reply: its result went back to its own
  // place, and a request may not end with the assistant's turn.
  const last = messages.at(-1)
  if (useNative && last?.toolFeedback && history.at(-1)?.role === 'assistant') history.push({ role: 'user', content: last.content })

  return history
}

async function requestAssistantTurn(
  get: () => AiState,
  set: (partial: Partial<AiState> | ((state: AiState) => Partial<AiState>)) => void,
  turn: number
): Promise<void> {
  const { settings, apiKey, messages } = get()
  if (!settings) return
  const activeSettings = settings
  const repoPath = useRepoStore.getState().currentRepoPath
  const tools = availableTools(repoPath !== null)

  // The chat uses its own effort, not the saved setting (that one still drives
  // commit messages, explanations and investigations).
  const chatEffort = get().chatReasoningEffort
  // Resolved with the chat effort so the sampling set (thinking / non-thinking) follows it too.
  let config: ResolvedAiConfig = resolveActiveConfig(activeSettings, chatEffort)
  const key = configKey(config)
  // Re-resolved (not just effort flipped) so sampling also switches to the
  // non-thinking set, matching what the settings hint promises for effort off.
  if (reasoningEffortUnsupported.has(key)) config = resolveActiveConfig(activeSettings, 'off')
  const reasoning = reasoningInstruction(getLocale(), chatEffort)
  const language = languageInstruction(getLocale())
  const includePrSkills = shouldIncludePrSkills(messages)
  const scmSkillIds = selectScmSkills(messages)
  const scmSkills = scmSkillIds.map((id) => SCM_SKILLS[getLocale()][id])
  const fileFacts = scmSkillIds.includes('unwanted-file') ? await unwantedFileFacts(messages, getLocale()) : ''
  const repoFacts = scmSkillIds.includes('publish-repository') ? await publishFacts(getLocale()) : ''
  // No request is registered yet, so a Stop meanwhile has nothing to abort.
  if (turn !== activeTurn) return

  function buildSystemContent(useNative: boolean): string {
    return [
      appSystemPrompt(getLocale()),
      language,
      useNative ? TOOL_RULES_SECTION : buildTextualToolsPrompt(tools),
      ...(includePrSkills ? PR_SKILLS[getLocale()] : []),
      ...scmSkills,
      fileFacts,
      repoFacts,
      reasoning,
      buildRepoContext(getLocale()),
      personaReminder(getLocale())
    ]
      .filter(Boolean)
      .join('\n\n')
  }

  async function attempt(
    useNative: boolean
  ): Promise<{ content: string; toolCalls: ToolCallRequest[]; malformed?: boolean; truncated?: boolean } | null> {
    const history = buildApiHistory(messages, useNative, getLocale())
    const fullHistory: ChatMessage[] = [{ role: 'system', content: buildSystemContent(useNative) }, ...history]
    const requestId = nextRequestId()
    activeRequestId = requestId
    const outcome = await sendToolAwareChatRequest(config, apiKey, fullHistory, useNative ? tools : [], requestId)
    if (activeRequestId === requestId) activeRequestId = null

    if (outcome.ok && outcome.response) {
      // Cut at the output limit: the text is still worth reading, a tool call is not worth running.
      if (outcome.response.truncated) {
        const { textWithoutCall } = useNative ? { textWithoutCall: outcome.response.content } : parseTextualToolCall(outcome.response.content)
        return { content: textWithoutCall, toolCalls: [], truncated: true }
      }
      if (useNative) return { content: outcome.response.content, toolCalls: outcome.response.toolCalls }

      // Textual fallback: no native tool_calls come back, so parse the
      // <tool_call> block out of the assistant's own text instead.
      const { call, textWithoutCall } = parseTextualToolCall(outcome.response.content)
      // A <tool_call> block that does not parse even repaired: said, rather
      // than left in the reply as if the model had meant to run nothing.
      const malformed = !call && looksLikeToolCall(outcome.response.content)
      return { content: textWithoutCall, toolCalls: call ? [call] : [], malformed }
    }

    // Checked before the tools fallback: a 400 here may be the effort field, and
    // dropping native tools would not fix that. Retry once without it, and only
    // remember the model as effort-less if that retry got past the 400.
    if (
      config.reasoningEffort !== 'off' &&
      outcome.statusCode !== undefined &&
      UNSUPPORTED_REASONING_STATUS_CODES.has(outcome.statusCode)
    ) {
      // Stopped while the rejected request was out: no second, billed one.
      if (turn !== activeTurn) return null
      const withEffort = config
      config = resolveActiveConfig(activeSettings, 'off')
      const retried = await attempt(useNative)
      if (retried === null) {
        // Still rejected, now as a native-tools problem: the effort field was not
        // the cause, so keep it for the textual fallback request.
        config = withEffort
      } else {
        reasoningEffortUnsupported.add(key)
      }
      return retried
    }

    if (useNative && outcome.statusCode !== undefined && UNSUPPORTED_TOOLS_STATUS_CODES.has(outcome.statusCode)) {
      return null // signal: caller should retry with the textual fallback
    }

    throw new Error(outcome.errorMessage ?? contactProviderFailedMessage(getLocale()))
  }

  try {
    const useNative = !nativeToolsUnsupported.has(key)
    let result = await attempt(useNative)
    if (turn !== activeTurn) return
    if (result === null) {
      result = await attempt(false)
      // Only a fallback that worked says the tools were the problem, not the request.
      nativeToolsUnsupported.add(key)
    }
    if (turn !== activeTurn) return
    // attempt(false) never returns null (that only happens on the native-tools
    // rejection path, which requires useNative=true) — this satisfies the type
    // checker for what is otherwise an unreachable case.
    if (result === null) throw new Error(contactProviderFailedMessage(getLocale()))

    // Cards and results are paired by id, which some servers leave out or repeat.
    const seenIds = new Set<string>()
    const calls = result.toolCalls.map((call) => {
      const id = call.id && !seenIds.has(call.id) ? call.id : newId()
      seenIds.add(id)
      return { ...call, id }
    })
    const toolCalls = calls.length > 0 ? await buildUiToolCalls(calls, repoPath) : undefined
    if (turn !== activeTurn) return
    const assistantMessage: ChatUiMessage = {
      id: newId(),
      role: 'assistant',
      content: result.content,
      toolCalls
    }
    set((state) => ({ messages: [...state.messages, assistantMessage] }))
    if (result.malformed) set({ error: getT().stores.malformedToolCall })
    if (result.truncated) set({ error: getT().stores.aiAnswerCut })

    // Read-only tools (list branches, check incoming commits, read a PR, …)
    // don't touch the repo or a remote, so they run immediately instead of
    // waiting on the approve/cancel gate — that gate exists for writes.
    const readCalls = toolCalls?.filter((c) => c.status === 'pending' && toolSeverity(c.call.name) === 'read') ?? []
    for (const uiCall of readCalls) {
      await runToolCall(set, assistantMessage.id, uiCall.call.id, uiCall)
      if (turn !== activeTurn) return
    }
    // Also covers a tool that failed during prepare (bad params, branch
    // conflict, etc.) — it never becomes 'pending', so the model should see
    // the failure and react instead of the turn silently ending.
    await continueIfAllResolved(get, set, assistantMessage.id)
  } catch (err) {
    if (turn !== activeTurn) return
    set({ error: err instanceof Error ? err.message : String(err) })
  }
}
