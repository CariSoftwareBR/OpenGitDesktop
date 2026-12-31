import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  ExternalLink,
  CircleHelp,
  CircleCheck,
  FileDiff,
  GitBranch,
  GitBranchPlus,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Loader2,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Sparkles,
  X
} from 'lucide-react'
import Github from '../components/icons/Github'
import PostMergeActions from '../components/PostMergeActions'
import { isFromFork, pullRequestForBranch, usePullRequestStore } from '../store/pullRequestStore'
import { splitStatus, useRepoStore } from '../store/repoStore'
import { useAppSettingsStore } from '../store/appSettingsStore'
import { getActiveAiConfig, isAiConfigured, useAiStore } from '../store/aiStore'
import { changedFilesText, generateCommitMessage } from '../lib/ai/commitMessage'
import { reviewPrDraft } from '../lib/ai/prReview'
import { useClickOutside } from '../lib/useClickOutside'
import { NARROW_LAYOUT_QUERY, useMediaQuery } from '../lib/useMediaQuery'
import DiffViewer from '../components/DiffViewer'
import Combobox from '../components/Combobox'
import Switch from '../components/Switch'
import ConfirmDialog, { PromptDialog } from '../components/ConfirmDialog'
import GithubLoginModal from '../components/GithubLoginModal'
import Markdown from '../components/Markdown'
import Pagination from '../components/Pagination'
import type { PullRequest, PullRequestFile, PullRequestState } from '../lib/github'
import { relativeTime } from '../lib/relativeTime'
import type { Messages } from '../../../shared/i18n'
import { useFormatters, useLocale, useT } from '../lib/i18n'
import SegmentThumb from '../components/SegmentThumb'
import Avatar from '../components/Avatar'
import PullRequestComment from '../components/PullRequestComment'
import TranslateButton from '../components/TranslateButton'
import { joinTitled, splitTitled } from '../lib/ai/translate'
import { useTranslation } from '../lib/useTranslation'
import { ignoreSensitive, stagedFindings, unstageSensitive } from '../lib/sensitive'
import { openSettings } from '../lib/openAiSettings'
import { DEFAULT_APP_SETTINGS } from '../../../shared/settings'
import type { SensitiveFinding } from '../../../shared/sensitiveFiles'
import SensitiveFilesDialog from '../components/SensitiveFilesDialog'
import { orbInCorner, useOrbSpot } from '../lib/orbPosition'
import PullRequestList, { PrStateIcon, prTone } from '../components/PullRequestList'
import { arrangePullRequests, loadPullRequestLayout } from '../lib/pullRequestList'
import { singleClick } from '../lib/singleClick'
import EmptyState from '../components/EmptyState'

type PrMessages = Messages['pullRequests']

const STATE_FILTERS = ['open', 'closed', 'all'] as const

const MERGE_METHODS = ['merge', 'squash', 'rebase'] as const
type MergeMethod = (typeof MERGE_METHODS)[number]

function mergeMethodOptions(t: PrMessages): { value: MergeMethod; label: string }[] {
  return MERGE_METHODS.map((value) => ({ value, label: t.mergeMethod[value] }))
}

// What the title, its count and the two buttons take on one line, in the longest language.
const MIN_LIST_WIDTH = 336
const MAX_LIST_WIDTH = 640
const DEFAULT_LIST_WIDTH = 360

const MIN_FILES_WIDTH = 180
const MAX_FILES_WIDTH = 560
const DEFAULT_FILES_WIDTH = 280

const MIN_COMMENTS_HEIGHT = 120
const MAX_COMMENTS_HEIGHT = 520
const DEFAULT_COMMENTS_HEIGHT = 196
const COMPOSER_HEIGHT = 90

const MIN_HEADER_HEIGHT = 120
const MAX_HEADER_HEIGHT = 480

const PR_PAGE_SIZE = 10

function MergeMethodHint({ method }: { method: MergeMethod }): JSX.Element {
  const t = useT().pullRequests
  const [open, setOpen] = useState(false)
  const hintId = useId()
  const rootRef = useRef<HTMLSpanElement>(null)
  const settings = useAiStore((s) => s.settings)
  const apiKey = useAiStore((s) => s.apiKey)
  const loadSettings = useAiStore((s) => s.loadSettings)
  const askAsTeacher = useAiStore((s) => s.askAsTeacher)
  const isBusy = useAiStore((s) => s.isBusy)
  const aiReady = isAiConfigured(settings, apiKey)

  useClickOutside(rootRef, () => setOpen(false))

  useEffect(() => {
    if (!settings) void loadSettings()
  }, [settings, loadSettings])

  async function askAiAbout(topicLabel: string): Promise<void> {
    if (!aiReady || isBusy) return
    setOpen(false)
    await askAsTeacher(topicLabel)
  }

  return (
    <span ref={rootRef} className="relative inline-flex shrink-0 items-center">
      <button
        type="button"
        className="hit-area rounded-sm p-1 text-tertiary-text transition-colors hover:text-secondary-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-command-blue"
        aria-label={t.mergeMethodHintAria}
        aria-expanded={open}
        aria-controls={hintId}
        onClick={() => setOpen((v) => !v)}
      >
        <CircleHelp size={15} aria-hidden />
      </button>
      {open && (
        <div
          id={hintId}
          role="tooltip"
          className="absolute left-0 top-full z-30 mt-1 w-80 rounded-md border border-default-border bg-coal-raised px-2 py-2 text-caption leading-snug text-secondary-text shadow-floating"
        >
          <ul className="flex flex-col gap-0.5">
            {mergeMethodOptions(t).map((o) => {
              const selected = o.value === method
              return (
                <li
                  key={o.value}
                  className={`group flex items-start gap-2 rounded-md px-2 py-1.5 transition-colors ${
                    selected ? 'bg-active-overlay' : 'hover:bg-hover-overlay'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-primary-text">{o.label}</p>
                    <p className="mt-0.5">{t.mergeMethodHelp[o.value]}</p>
                  </div>
                  {aiReady && (
                    <button
                      type="button"
                      title={t.askAiAbout(o.label)}
                      aria-label={t.askAiAbout(o.label)}
                      disabled={isBusy}
                      onClick={() => void askAiAbout(o.label)}
                      className="hit-area mt-0.5 shrink-0 rounded-sm p-1 text-command-blue opacity-0 transition-[opacity,background-color,transform] duration-100 hover:bg-command-blue-soft group-hover:opacity-100 touch:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 active:scale-90 disabled:opacity-30"
                    >
                      <Bot size={14} aria-hidden />
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </span>
  )
}

export function LoginForm({ hint }: { hint?: string }): JSX.Element {
  const remote = usePullRequestStore((s) => s.remote)
  const isBusy = usePullRequestStore((s) => s.isBusy)
  const loginWithToken = usePullRequestStore((s) => s.loginWithToken)
  const loginSuccess = usePullRequestStore((s) => s.loginSuccess)
  const [token, setToken] = useState('')
  const [loginModalOpen, setLoginModalOpen] = useState(false)
  const t = useT().pullRequests

  return (
    <div className="rise-in w-full max-w-md rounded-lg border border-default-border bg-obsidian-panel p-6 shadow-[var(--shadow-raised)]">
      <span className="empty-medallion mb-4 text-primary-text">
        <Github size={20} />
      </span>
      <p className="mb-4 text-body text-secondary-text">
        {t.remoteDetected} <strong className="text-primary-text">{remote?.owner}/{remote?.repo}</strong> {t.remoteOn}{' '}
        <span className="text-tertiary-text">{remote?.host}</span>. {hint ?? t.loginHint}
      </p>

      <button
        onClick={() => setLoginModalOpen(true)}
        disabled={isBusy}
        className="btn-primary mb-3 flex w-full items-center justify-center gap-2"
      >
        <Github size={16} /> {t.continueGithub}
      </button>

      <div className="mb-2 flex items-center gap-2 text-label uppercase tracking-wide text-tertiary-text">
        <span className="h-px flex-1 bg-default-border" /> {t.orUseToken} <span className="h-px flex-1 bg-default-border" />
      </div>

      <div className="flex gap-2">
        <input
          type="password"
          placeholder={t.tokenPlaceholder}
          aria-label={t.tokenAria}
          value={token}
          onChange={(e) => setToken(e.target.value)}
          className="field flex-1"
        />
        <button onClick={() => loginWithToken(token.trim())} disabled={!token.trim() || isBusy} className="btn-secondary shrink-0">
          {t.signIn}
        </button>
      </div>

      <GithubLoginModal
        open={loginModalOpen}
        onClose={() => setLoginModalOpen(false)}
        host={remote?.host ?? 'github.com'}
        onSuccess={(user) => {
          loginSuccess(user)
          setLoginModalOpen(false)
        }}
      />
    </div>
  )
}

const PR_WIZARD_STEPS = [1, 2, 3, 4] as const

// Only the conventional default names are guessed; anything else keeps "main",
// which GitHub accepts as long as it exists on the remote.
function pickDefaultBase(branches: { name: string }[], head: string): string {
  const names = branches.map((b) => b.name).filter((n) => n !== head)
  const preferred = ['main', 'master', 'develop'].find((n) => names.includes(n))
  if (preferred) return preferred
  if (head !== 'main') return 'main'
  return names[0] ?? ''
}

// A subset of `git check-ref-format`, enough to catch what people actually
// type (spaces, "..", trailing slash) before git rejects it with a raw error.
function branchNameProblem(
  t: PrMessages,
  name: string,
  branches: { name: string }[],
  currentBranch?: string
): string | null {
  if (!name) return null
  if (/\s/.test(name)) return t.branchSpaces
  if (/[~^:?*[\\]/.test(name) || name.includes('..') || name.includes('@{')) {
    return t.branchInvalidChars
  }
  if (
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.startsWith('-') ||
    name.endsWith('.') ||
    name.endsWith('.lock') ||
    name.includes('//') ||
    name.split('/').some((part) => part.startsWith('.'))
  ) {
    return t.branchInvalid
  }
  if (name !== currentBranch && branches.some((b) => b.name === name)) return t.branchExists
  return null
}

// The review prompt asks for a one-line ✅/⚠️ verdict first; lifting it out of
// the markdown lets the panel show it as a headline. Anything else renders as-is.
function splitReviewVerdict(text: string): { tone: 'success' | 'attention' | 'neutral'; verdict: string | null; rest: string } {
  const trimmed = text.trim()
  const newline = trimmed.indexOf('\n')
  const first = (newline >= 0 ? trimmed.slice(0, newline) : trimmed).trim()
  const tone = first.startsWith('✅') ? 'success' : first.startsWith('⚠') ? 'attention' : 'neutral'
  if (tone === 'neutral') return { tone, verdict: null, rest: trimmed }
  return {
    tone,
    verdict: first.replace(/^(✅|⚠️?)\s*/u, ''),
    rest: newline >= 0 ? trimmed.slice(newline + 1).trim() : ''
  }
}

const REVIEW_TONE = {
  success: { medallion: 'border-success-green/30 bg-success-green-soft text-success-green', verdict: 'text-success-green' },
  attention: { medallion: 'border-attention-orange/30 bg-attention-orange-soft text-attention-orange', verdict: 'text-attention-orange' },
  neutral: { medallion: 'border-command-blue/30 bg-command-blue-soft text-command-blue', verdict: 'text-secondary-text' }
} as const

export function BranchChip({ name }: { name: string }): JSX.Element {
  return (
    <span className="inline-flex min-w-0 items-center gap-1 rounded-sm border border-default-border bg-coal-raised px-2 py-0.5 font-mono text-[12px] leading-4 text-primary-text">
      <GitBranch size={11} className="shrink-0 text-tertiary-text" aria-hidden />
      <span className="truncate">{name || '—'}</span>
    </span>
  )
}

function PrStatePill({ pr }: { pr: PullRequest }): JSX.Element {
  const t = useT().pullRequests
  const tone = prTone(pr)
  const label = tone === 'merged' ? t.merged : tone === 'closed' ? t.closed : tone === 'draft' ? t.draft : t.open
  return (
    <span className={`pr-state is-${tone}`}>
      <PrStateIcon pr={pr} size={13} />
      {label}
    </span>
  )
}

function BranchFlow({ head, base }: { head: string; base: string }): JSX.Element {
  return (
    <span className="branch-flow">
      <span className="branch-token" title={head}>
        {head}
      </span>
      <ArrowRight size={12} className="shrink-0 text-tertiary-text" aria-hidden />
      <span className="branch-token is-base" title={base}>
        {base}
      </span>
    </span>
  )
}

/** GitHub's five-block +/- meter: the share of additions vs deletions at a glance. */
function DiffBlocks({ additions, deletions }: { additions: number; deletions: number }): JSX.Element {
  const total = additions + deletions
  const green = total === 0 ? 0 : Math.round((additions / total) * 5)
  return (
    <span className="flex shrink-0 gap-[2px]" aria-hidden>
      {Array.from({ length: 5 }, (_, i) => (
        <span key={i} className={`diff-block ${total === 0 ? '' : i < green ? 'is-add' : 'is-del'}`} />
      ))}
    </span>
  )
}

const FILE_STATUS_CODE: Record<string, string> = { added: 'A', removed: 'D', modified: 'M', renamed: 'R', copied: 'C', changed: 'M' }

/** Memoized: the list is drawn again at each letter of a comment, and a PR can have thousands of files. */
const PrFileRow = memo(function PrFileRow({ file, selected, onSelect }: { file: PullRequestFile; selected: boolean; onSelect: (filename: string) => void }): JSX.Element {
  const t = useT().pullRequests
  const slash = file.filename.lastIndexOf('/')
  const name = slash < 0 ? file.filename : file.filename.slice(slash + 1)
  const dir = slash < 0 ? '' : file.filename.slice(0, slash)
  const code = FILE_STATUS_CODE[file.status] ?? 'M'
  return (
    <li>
      <button type="button" onClick={() => onSelect(file.filename)} className={`list-row w-full gap-2.5 text-left ${selected ? 'is-selected' : ''}`} title={file.filename} data-tooltip-side="right">
        <span className={`file-status is-${code}`} aria-label={t.fileStatus[file.status] ?? file.status}>
          {code}
        </span>
        <span className="flex min-w-0 flex-1 flex-col leading-tight">
          <span className="truncate text-body text-primary-text">{name}</span>
          {dir && <span className="truncate text-caption text-tertiary-text">{dir}</span>}
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1">
          <span className="text-caption tabular-nums" aria-label={t.linesAria(file.additions, file.deletions)}>
            <span className="text-diff-add-ink">+{file.additions}</span> <span className="text-danger-red">−{file.deletions}</span>
          </span>
          <DiffBlocks additions={file.additions} deletions={file.deletions} />
        </span>
      </button>
    </li>
  )
})

/**
 * The wizard's trail: one column per step, a node and a rail that fills toward
 * the next as each step is done. Done steps keep what was decided in them
 * (origin branch, title, destination) right under their name, so the whole
 * PR can be read off the trail without stepping back.
 */
function WizardSteps({ step, summaries }: { step: 1 | 2 | 3 | 4; summaries: string[] }): JSX.Element {
  const t = useT().pullRequests
  const last = PR_WIZARD_STEPS.length - 1
  return (
    <>
      <p className="sr-only" aria-live="polite">
        {t.stepOf(step, PR_WIZARD_STEPS.length, t.wizardSteps[step - 1])}
      </p>
      <ol className="grid grid-cols-[1fr_1fr_1fr_auto]" aria-hidden>
        {PR_WIZARD_STEPS.map((n, i) => {
          const done = step > n
          const active = step === n
          const summary = done ? summaries[i] : ''
          return (
            <li key={n} className="flex min-w-0 flex-col gap-2">
              <span className="flex items-center">
                <span
                  className={`flex size-8 shrink-0 items-center justify-center rounded-full border text-caption font-semibold tabular-nums transition-[background-color,border-color,color,box-shadow] duration-300 ${
                    active
                      ? 'wizard-node-active border-command-blue bg-command-blue text-on-command shadow-[0_0_0_4px_var(--color-command-blue-soft)]'
                      : done
                        ? 'border-command-blue/40 bg-command-blue-soft text-command-blue'
                        : 'border-default-border bg-coal-raised text-tertiary-text'
                  }`}
                >
                  {done ? <Check size={14} strokeWidth={2.5} className="animate-[pop_0.35s_ease-out]" aria-hidden /> : n}
                </span>
                {i < last && (
                  <span className="mx-3 h-0.5 flex-1 overflow-hidden rounded-full bg-default-border">
                    <span
                      className="wizard-rail-fill block h-full origin-left rounded-full bg-command-blue transition-transform duration-500 ease-[var(--ease-out-expo)]"
                      style={{ transform: `scaleX(${done ? 1 : 0})` }}
                    />
                  </span>
                )}
              </span>
              <span className={`hidden min-w-0 flex-col gap-0.5 @[520px]:flex ${i < last ? 'pr-4' : ''}`}>
                <span
                  className={`truncate text-caption font-medium transition-colors duration-300 ${
                    active ? 'text-primary-text' : done ? 'text-secondary-text' : 'text-tertiary-text'
                  }`}
                >
                  {t.wizardSteps[n - 1]}
                </span>
                <span
                  className={`min-h-4 truncate text-meta leading-4 text-tertiary-text ${i === 1 ? '' : 'font-mono'} ${
                    summary ? 'animate-[wizard-panel-in_0.25s_ease-out]' : ''
                  }`}
                  title={summary || undefined}
                >
                  {summary}
                </span>
              </span>
            </li>
          )
        })}
      </ol>
    </>
  )
}

/** The "Redigir pelo diff" glyph: additions and deletions as a git stat bar. */
const DIFF_GLYPH: { add: boolean; h: number }[] = [
  { add: true, h: 9 },
  { add: true, h: 13 },
  { add: false, h: 7 },
  { add: true, h: 11 },
  { add: false, h: 10 }
]

const UNTRACKED_PREVIEW_CHARS = 20_000
const MAX_UNTRACKED_FILES = 50

// Everything fase 3 will turn into the PR: commits already on the branch, plus
// staged and unstaged edits, plus new untracked files (which `git diff` omits),
// rendered as additions so the model sees their content.
async function getDraftDiff(
  repoPath: string,
  base: string,
  head: string,
  entries: { path: string; index: string; worktree: string }[]
): Promise<string> {
  // git status lists a brand-new folder as a single "dir/" entry; expand it to
  // the files inside (all untracked, since nothing in it is tracked yet).
  const untrackedEntries = entries.filter((e) => e.index === '?' && e.worktree === '?')
  const untracked = (
    await Promise.all(
      untrackedEntries.map((e) =>
        e.path.endsWith('/')
          ? window.api.git.listFiles(repoPath, e.path).catch((): string[] => [])
          : Promise.resolve([e.path])
      )
    )
  )
    .flat()
    .slice(0, MAX_UNTRACKED_FILES)
  const [committed, staged, unstaged, newFiles] = await Promise.all([
    // The branch may not exist on the base yet (e.g. a just-created branch); the
    // working-tree parts still make a usable draft.
    window.api.git.branchDiff(repoPath, base, head).catch(() => ''),
    window.api.git.diffStagedAll(repoPath),
    window.api.git.diffUnstagedAll(repoPath),
    Promise.all(
      untracked.map(async (path) => {
        const content = await window.api.fs.readRepoFile(repoPath, path, UNTRACKED_PREVIEW_CHARS * 4 + 4).catch(() => '')
        const preview = content.length > UNTRACKED_PREVIEW_CHARS ? content.slice(0, UNTRACKED_PREVIEW_CHARS) : content
        const lines = preview.split('\n').map((line) => `+${line}`)
        return `diff --git a/${path} b/${path}\nnew file\n--- /dev/null\n+++ b/${path}\n${lines.join('\n')}`
      })
    )
  ])
  return [committed, staged, unstaged, ...newFiles].filter((d) => d.trim()).join('\n')
}

function NewPullRequestWizard({
  onClose,
  onBusyChange
}: {
  onClose: () => void
  /** Lets the parent refuse to close the wizard mid commit/push/branch creation. */
  onBusyChange: (busy: boolean) => void
}): JSX.Element {
  const branches = useRepoStore((s) => s.branches)
  const currentRepoPath = useRepoStore((s) => s.currentRepoPath)
  const status = useRepoStore((s) => s.status)
  const createBranch = useRepoStore((s) => s.createBranch)
  const stagePaths = useRepoStore((s) => s.stagePaths)
  const commitChanges = useRepoStore((s) => s.commitChanges)
  const syncBranch = useRepoStore((s) => s.sync)
  const isBusy = usePullRequestStore((s) => s.isBusy)
  const createPullRequest = usePullRequestStore((s) => s.createPullRequest)
  const aiSettings = useAiStore((s) => s.settings)
  const aiApiKey = useAiStore((s) => s.apiKey)
  const loadAiSettings = useAiStore((s) => s.loadSettings)
  const aiReady = isAiConfigured(aiSettings, aiApiKey)
  const currentBranch = branches.find((b) => b.isCurrent)?.name

  // Without this the "generate with the agent" button silently stays hidden
  // whenever the store has no settings yet, even with the AI fully configured.
  useEffect(() => {
    if (!aiSettings) void loadAiSettings()
  }, [aiSettings, loadAiSettings])

  const hasUncommittedChanges = (status?.entries.length ?? 0) > 0
  const messages = useT()
  const t = messages.pullRequests

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1)
  const [direction, setDirection] = useState<'forward' | 'back'>('forward')
  // In the store: opening a pull request of the list or another screen unmounts the wizard.
  const { title, body } = usePullRequestStore((s) => s.newPullRequest)
  const setNewPullRequest = usePullRequestStore((s) => s.setNewPullRequest)
  const setTitle = (text: string): void => setNewPullRequest({ title: text })
  const setBody = (text: string): void => setNewPullRequest({ body: text })
  const [head, setHead] = useState(currentBranch ?? '')
  const [base, setBase] = useState(() => pickDefaultBase(branches, currentBranch ?? ''))
  const [draft, setDraft] = useState(false)
  const [branchMode, setBranchMode] = useState<'current' | 'new'>('current')
  const [newBranchName, setNewBranchName] = useState('')
  const draftLabelId = useId()
  const titleId = useId()
  const newBranchInputId = useId()
  const newBranchProblem =
    branchMode === 'new' ? branchNameProblem(t, newBranchName.trim(), branches, currentBranch) : null

  function goToStep(next: 1 | 2 | 3 | 4): void {
    setDirection(next > step ? 'forward' : 'back')
    setStep(next)
  }

  const [preparingBranch, setPreparingBranch] = useState(false)
  const [branchError, setBranchError] = useState<string | null>(null)

  // Fase 1 settles what "origem" actually is before anything else happens:
  // if the user asked for a new branch, create+checkout it right here (from
  // whatever's currently checked out) so every later phase — the diff fase 2
  // drafts from, the branch fase 4 commits/pushes — already sees the real
  // branch, never a placeholder.
  async function handleOriginAdvance(): Promise<void> {
    if (preparingBranch) return
    if (branchMode === 'current') {
      setHead(currentBranch ?? '')
      goToStep(2)
      return
    }
    const name = newBranchName.trim()
    if (!name) {
      setBranchError(t.newBranchRequired)
      return
    }
    if (newBranchProblem) return
    // Coming back to fase 1 after the branch was already created and checked
    // out: creating it again would fail with "already exists".
    if (currentBranch === name) {
      setHead(name)
      goToStep(2)
      return
    }
    setPreparingBranch(true)
    setBranchError(null)
    try {
      // Clear any unrelated earlier repo error so the check below only sees this operation's.
      useRepoStore.setState({ error: null })
      await createBranch(name, true)
      const err = useRepoStore.getState().error
      if (err) throw new Error(err)
      setHead(name)
      goToStep(2)
    } catch (err) {
      setBranchError(err instanceof Error ? err.message : String(err))
    } finally {
      setPreparingBranch(false)
    }
  }

  const [descTab, setDescTab] = useState<'normal' | 'preview'>('normal')

  const [generating, setGenerating] = useState(false)
  const [generateError, setGenerateError] = useState<string | null>(null)
  const [justGenerated, setJustGenerated] = useState(false)
  const [flashKey, setFlashKey] = useState(0)

  async function handleGenerateDraft(): Promise<void> {
    if (!currentRepoPath || generating) return
    const effectiveHead = head || currentBranch || ''
    const effectiveBase = base || 'main'
    setGenerating(true)
    setGenerateError(null)
    try {
      const { settings, apiKey } = await getActiveAiConfig()
      const entries = useRepoStore.getState().status?.entries ?? []
      const diff = hasUncommittedChanges
        ? await getDraftDiff(currentRepoPath, effectiveBase, effectiveHead, entries)
        : await window.api.git.branchDiff(currentRepoPath, effectiveBase, effectiveHead)
      if (!diff.trim()) throw new Error(t.noDiff)
      // The same generator as a commit, so a PR reads like the commits it carries.
      const statusText = changedFilesText(entries)
      const generated = await generateCommitMessage(settings, apiKey, effectiveHead, statusText, diff)
      // Another repository, or text typed meanwhile: neither is replaced.
      const now = usePullRequestStore.getState().newPullRequest
      if (useRepoStore.getState().currentRepoPath !== currentRepoPath || now.title !== title || now.body !== body) return
      setNewPullRequest({ title: generated.summary, body: generated.description })
      setFlashKey((k) => k + 1)
      setJustGenerated(true)
      window.setTimeout(() => setJustGenerated(false), 1400)
    } catch (err) {
      setGenerateError(err instanceof Error ? err.message : String(err))
    } finally {
      setGenerating(false)
    }
  }

  const [preparing, setPreparing] = useState(false)
  const [prepareError, setPrepareError] = useState<string | null>(null)
  const sensitiveCheckMode = useAppSettingsStore((s) => s.settings?.sensitiveCheckMode ?? DEFAULT_APP_SETTINGS.sensitiveCheckMode)
  const [sensitiveFindings, setSensitiveFindings] = useState<SensitiveFinding[] | null>(null)

  // Fase 3's "Próximo" doesn't just flip a step: it makes the branch match
  // what fase 4 is about to show (commit whatever's dirty, push) so the
  // review is always of something that could actually become a PR — the
  // wizard never expects the user to leave it to prep the branch elsewhere.
  // The options are the answers to the likely-secrets dialog: commit them anyway, or
  // take them out (`first`) and go on without the ones that stay changed (`leaveOut`).
  async function handleDestinationAdvance(options: {
    skipSensitiveCheck?: boolean
    first?: () => Promise<void>
    leaveOut?: string[]
  } = {}): Promise<void> {
    if (!currentRepoPath || preparing || !canGoNext) return
    setPreparing(true)
    setPrepareError(null)
    // Every step acts on the open repository: another one opened meanwhile ends it here.
    const left = (): boolean => useRepoStore.getState().currentRepoPath !== currentRepoPath
    // Commit and push act on whatever is checked out: a branch switched here or
    // in a terminal since fase 1 would get this PR's changes instead.
    const onHead = async (): Promise<void> => {
      await useRepoStore.getState().refreshStatus()
      const branch = useRepoStore.getState().status?.branch ?? ''
      if (!left() && branch !== head) throw new Error(t.wizardBranchChanged(head, branch || 'HEAD'))
    }
    try {
      await options.first?.()
      await onHead()
      if (left()) return
      // Each step reports failure only through repoStore.error, so clear it
      // before every step — otherwise an unrelated earlier error blocks the wizard.
      const currentStatus = useRepoStore.getState().status
      const leaveOut = new Set(options.leaveOut)
      if (currentStatus?.entries.some((e) => !leaveOut.has(e.path))) {
        useRepoStore.setState({ error: null })
        // Only what is not staged yet: git refuses to add a deletion already staged.
        // A conflict is not staged either, or it would count as solved, markers and all.
        await stagePaths(splitStatus(currentStatus).unstaged.map((e) => e.path).filter((path) => !leaveOut.has(path)))
        if (left()) return
        const stageErr = useRepoStore.getState().error
        if (stageErr) throw new Error(stageErr)

        await onHead()
        if (left()) return
        const findings = options.skipSensitiveCheck ? [] : await stagedFindings(currentRepoPath)
        if (left()) return
        if (findings.length > 0) {
          setSensitiveFindings(findings)
          return
        }
        useRepoStore.setState({ error: null })
        await commitChanges(title.trim() || t.defaultCommitMessage, body.trim())
        if (left()) return
        const commitErr = useRepoStore.getState().error
        if (commitErr) throw new Error(commitErr)
      }

      await onHead()
      if (left()) return
      useRepoStore.setState({ error: null })
      await syncBranch()
      if (left()) return
      const syncErr = useRepoStore.getState().error
      if (syncErr) throw new Error(syncErr)
      // A rewritten history stops at the force-push question, with no error:
      // the branch is not on the remote yet.
      const forcePush = useRepoStore.getState().forcePushPrompt
      if (forcePush) throw new Error(t.wizardNeedsForcePush(forcePush.branch))

      goToStep(4)
    } catch (err) {
      setPrepareError(err instanceof Error ? err.message : String(err))
    } finally {
      setPreparing(false)
    }
  }

  const [reviewing, setReviewing] = useState(false)
  const [reviewError, setReviewError] = useState<string | null>(null)
  const [reviewResult, setReviewResult] = useState<string | null>(null)
  const [reviewExpanded, setReviewExpanded] = useState(true)
  const [reviewKey, setReviewKey] = useState(0)
  const [justReviewed, setJustReviewed] = useState(false)

  async function handleReview(): Promise<void> {
    if (!currentRepoPath || reviewing) return
    setReviewing(true)
    setReviewError(null)
    try {
      const { settings, apiKey } = await getActiveAiConfig()
      const diff = await window.api.git.branchDiff(currentRepoPath, base, head)
      const result = await reviewPrDraft(settings, apiKey, { title, body, headBranch: head, baseBranch: base, diff })
      setReviewResult(result)
      setReviewExpanded(true)
      setReviewKey((k) => k + 1)
      setJustReviewed(true)
      window.setTimeout(() => setJustReviewed(false), 1400)
    } catch (err) {
      setReviewError(err instanceof Error ? err.message : String(err))
    } finally {
      setReviewing(false)
    }
  }

  async function handleCreate(): Promise<void> {
    if (!title.trim() || !head || !base) return
    const ok = await createPullRequest({ title: title.trim(), body: body.trim(), head, base, draft })
    if (ok) onClose()
  }

  const canGoNext =
    step === 1
      ? branchMode === 'current'
        ? Boolean(currentBranch)
        : newBranchName.trim().length > 0 && !newBranchProblem
      : step === 2
        ? title.trim().length > 0
        : head.trim().length > 0 && base.trim().length > 0 && head !== base

  // The destination list never offers the origin itself, and arriving at fase
  // 3 with base === head (e.g. PR from "main" while on main) picks a sensible
  // default instead of greeting the user with an error they didn't cause.
  const baseOptions = branches.filter((b) => b.name !== head).map((b) => ({ value: b.name, label: b.name }))
  // Until the user picks a destination themselves, the default follows the
  // origin chosen in fase 1 (a branch created there must still target main).
  const [baseTouched, setBaseTouched] = useState(false)
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the target branch follows the default until the user picks one
    if (!baseTouched || !base || base === head) setBase(pickDefaultBase(branches, head))
  }, [head, base, branches, baseTouched])

  // Async steps that change the repository must not be walked away from.
  const stepBusy = preparingBranch || preparing || (step === 4 && isBusy)
  useEffect(() => {
    onBusyChange(stepBusy)
  }, [stepBusy, onBusyChange])
  useEffect(() => () => onBusyChange(false), [onBusyChange])

  const optionCard = (selected: boolean, disabled = false): string =>
    `wizard-card rounded-md border p-3.5 ${
      selected
        ? 'border-command-blue/60 bg-active-overlay'
        : disabled
          ? 'border-default-border bg-obsidian-panel opacity-60'
          : 'border-default-border bg-obsidian-panel hover:border-primary-text/20 hover:bg-hover-overlay'
    }`
  const fieldLabel = 'text-caption font-medium text-secondary-text'

  return (
    <div className="@container/wizard flex h-full min-h-0 flex-col overflow-hidden">
      <header className="@container shrink-0 border-b border-default-border px-5 pb-4 pt-4">
        <div className="mx-auto w-full max-w-[clamp(640px,76cqw,1080px)] flex flex-col gap-4">
          <div className="flex items-center gap-3">
            <span className="empty-medallion size-9 text-command-blue">
              <GitPullRequest size={17} aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-title font-semibold text-primary-text">{t.newPr}</h2>
              {step > 1 && (
                <div className="mt-1 flex min-w-0 items-center gap-1.5 text-caption text-tertiary-text">
                  <BranchChip name={head} />
                  <ArrowRight size={12} className="shrink-0" aria-hidden />
                  <BranchChip name={base} />
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={stepBusy}
              aria-label={messages.common.close}
              className="shrink-0 rounded-sm p-1.5 text-tertiary-text transition-colors hover:bg-hover-overlay hover:text-primary-text"
            >
              <X size={16} aria-hidden />
            </button>
          </div>
          <WizardSteps step={step} summaries={[head, title.trim(), base]} />
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <div
          key={step}
          className={`mx-auto w-full max-w-[clamp(640px,76cqw,1080px)] px-5 py-[clamp(24px,4vh,48px)] ${
            direction === 'forward' ? 'animate-[wizard-step-in-forward_0.28s_ease-out]' : 'animate-[wizard-step-in-back_0.28s_ease-out]'
          }`}
        >
          {step === 1 && (
            <fieldset className="grid items-start gap-3 @[880px]/wizard:grid-cols-2">
              <legend className="mb-3 text-body text-secondary-text">{t.originQuestion}</legend>

              <div
                className={optionCard(branchMode === 'current', !currentBranch)}
                data-selected={branchMode === 'current'}
                data-disabled={!currentBranch}
              >
                <label className={`flex items-start gap-3 ${currentBranch ? 'cursor-pointer' : 'cursor-not-allowed'}`}>
                  <input
                    type="radio"
                    name="pr-branch-mode"
                    checked={branchMode === 'current'}
                    onChange={() => setBranchMode('current')}
                    disabled={!currentBranch}
                    className="file-check mt-2.5"
                  />
                  <span className="empty-medallion size-9 shrink-0">
                    <GitBranch size={16} aria-hidden />
                  </span>
                  <span className="flex min-w-0 flex-col items-start gap-1">
                    <span className="text-body font-medium text-primary-text">{t.useCurrentBranch}</span>
                    {currentBranch ? (
                      <BranchChip name={currentBranch} />
                    ) : (
                      <span className="text-caption text-tertiary-text">{t.detachedHead}</span>
                    )}
                  </span>
                </label>
              </div>

              <div className={optionCard(branchMode === 'new')} data-selected={branchMode === 'new'} style={{ animationDelay: '70ms' }}>
                <label className="flex cursor-pointer items-start gap-3">
                  <input
                    type="radio"
                    name="pr-branch-mode"
                    checked={branchMode === 'new'}
                    onChange={() => setBranchMode('new')}
                    className="file-check mt-2.5"
                  />
                  <span className="empty-medallion size-9 shrink-0">
                    <GitBranchPlus size={16} aria-hidden />
                  </span>
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className="text-body font-medium text-primary-text">{t.createNewBranch}</span>
                    {currentBranch && (
                      <span className="flex min-w-0 items-center gap-1.5 text-caption text-tertiary-text">
                        {t.fromBranch} <BranchChip name={currentBranch} />
                      </span>
                    )}
                  </span>
                </label>
                {branchMode === 'new' && (
                  <div className="mt-3 flex flex-col gap-1.5 pl-[76px] animate-[wizard-panel-in_0.2s_ease-out]">
                    <label htmlFor={newBranchInputId} className="sr-only">
                      {t.newBranchName}
                    </label>
                    <input
                      id={newBranchInputId}
                      type="text"
                      placeholder="feature/…"
                      aria-label={t.newBranchName}
                      aria-invalid={Boolean(newBranchProblem)}
                      // The field only appears after "new branch" is chosen, so focus belongs here.
                      // oxlint-disable-next-line jsx-a11y/no-autofocus
                      autoFocus
                      spellCheck={false}
                      value={newBranchName}
                      onChange={(e) => {
                        setNewBranchName(e.target.value)
                        setBranchError(null)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && canGoNext && !preparingBranch) {
                          e.preventDefault()
                          void handleOriginAdvance()
                        }
                      }}
                      className={`field font-mono ${newBranchProblem ? 'border-danger-red!' : ''}`}
                    />
                    {newBranchProblem && (
                      <p className="flex items-center gap-1.5 text-caption text-danger-red">
                        <AlertTriangle size={12} className="shrink-0" aria-hidden />
                        {newBranchProblem}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {branchError && (
                <p role="alert" className="flex items-start gap-1.5 text-caption text-danger-red @[880px]/wizard:col-span-2">
                  <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
                  {branchError}
                </p>
              )}
            </fieldset>
          )}

          {step === 2 && (
            <div key={flashKey} className="flex flex-col gap-5">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={titleId} className={fieldLabel}>
                    {t.title}
                  </label>
                  {aiReady && (
                    <button
                      type="button"
                      onClick={() => void handleGenerateDraft()}
                      disabled={generating}
                      title={t.generateTitle}
                      aria-label={t.generateAria}
                      className={`agent-draft${generating ? ' is-reading' : ''}`}
                    >
                      {/* What the agent works from, drawn: a tiny diff meter whose
                          bars ripple on hover and keep rippling while it reads. */}
                      <span className="agent-draft-glyph" aria-hidden>
                        {justGenerated && !generating ? (
                          <Check size={12} strokeWidth={2.75} className="animate-[pop_0.3s_ease-out] text-success-green" />
                        ) : (
                          DIFF_GLYPH.map((bar, i) => (
                            <i key={i} className={bar.add ? 'is-add' : 'is-del'} style={{ height: bar.h, animationDelay: `${i * 90}ms` }} />
                          ))
                        )}
                      </span>
                      <span className={generating ? 'agent-busy-shimmer' : undefined}>
                        {generating ? t.generating : t.generateWithAgent}
                      </span>
                    </button>
                  )}
                </div>
                <input
                  id={titleId}
                  type="text"
                  placeholder={t.titlePlaceholder}
                  aria-label={t.titleAria}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && canGoNext) {
                      e.preventDefault()
                      goToStep(3)
                    }
                  }}
                  className={`field text-body font-medium ${flashKey > 0 ? 'animate-[wizard-field-flash_1s_ease-out]' : ''}`}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className={fieldLabel}>{t.description}</span>
                  <div
                    className="relative inline-flex w-44 shrink-0 overflow-hidden rounded-md bg-coal-raised p-1"
                    role="tablist"
                    aria-label={t.descModeAria}
                  >
                    <div
                      aria-hidden
                      className={`absolute inset-y-1 left-1 w-[calc(50%-4px)] rounded-sm bg-obsidian-panel shadow-[var(--shadow-raised)] transition-transform duration-200 ease-[var(--ease-out-expo)] ${
                        descTab === 'preview' ? 'translate-x-full' : 'translate-x-0'
                      }`}
                    />
                    <button
                      type="button"
                      role="tab"
                      aria-selected={descTab === 'normal'}
                      onClick={() => setDescTab('normal')}
                      className={`relative z-10 flex-1 rounded-sm py-1 text-center text-caption font-medium transition-colors duration-150 ${
                        descTab === 'normal' ? 'text-primary-text' : 'text-secondary-text hover:text-primary-text'
                      }`}
                    >
                      {t.normal}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={descTab === 'preview'}
                      onClick={() => setDescTab('preview')}
                      className={`relative z-10 flex-1 rounded-sm py-1 text-center text-caption font-medium transition-colors duration-150 ${
                        descTab === 'preview' ? 'text-primary-text' : 'text-secondary-text hover:text-primary-text'
                      }`}
                    >
                      {t.preview}
                    </button>
                  </div>
                </div>
                <div className="overflow-hidden">
                  <div
                    key={descTab}
                    className={
                      descTab === 'preview'
                        ? 'animate-[wizard-step-in-forward_0.22s_ease-out]'
                        : 'animate-[wizard-step-in-back_0.22s_ease-out]'
                    }
                  >
                    {descTab === 'normal' ? (
                      <textarea
                        placeholder={t.bodyPlaceholder}
                        aria-label={t.bodyAria}
                        value={body}
                        onChange={(e) => setBody(e.target.value)}
                        rows={10}
                        className={`field min-h-[clamp(236px,38vh,560px)] resize-y leading-relaxed ${flashKey > 0 ? 'animate-[wizard-field-flash_1s_ease-out]' : ''}`}
                      />
                    ) : (
                      <div className="min-h-[clamp(236px,38vh,560px)] rounded-sm border border-default-border bg-obsidian-panel px-3 py-2.5 text-body text-secondary-text">
                        {body.trim() ? (
                          <Markdown text={body} />
                        ) : (
                          <p className="text-caption text-tertiary-text">{t.nothingToPreview}</p>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              {generateError && (
                <p role="alert" className="flex items-start gap-1.5 text-caption text-danger-red">
                  <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
                  {generateError}
                </p>
              )}
            </div>
          )}

          {step === 3 && (
            <div className="flex flex-col gap-4">
              <div className="rounded-md border border-default-border bg-obsidian-panel p-4 shadow-[var(--shadow-raised)]">
                <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-3">
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <span className={fieldLabel}>{t.origin}</span>
                    <div className="flex h-[34px] min-w-0 items-center gap-2 rounded-sm border border-default-border bg-coal-raised px-3 text-primary-text">
                      <GitBranch size={13} className="shrink-0 text-tertiary-text" aria-hidden />
                      <span className="truncate font-mono text-[13px]">{head}</span>
                    </div>
                  </div>
                  <span className="mb-[5px] flex size-6 items-center justify-center rounded-full bg-command-blue-soft text-command-blue">
                    <ArrowRight size={13} aria-hidden />
                  </span>
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <span className={fieldLabel}>{t.destination}</span>
                    <Combobox
                      value={base}
                      onChange={(value) => {
                        setBaseTouched(true)
                        setBase(value)
                      }}
                      options={baseOptions}
                      ariaLabel={t.destinationBranch}
                      placeholder={t.destination}
                    />
                  </div>
                </div>
                {head && base && head === base && (
                  <p className="mt-3 flex items-center gap-1.5 text-caption text-danger-red">
                    <AlertTriangle size={12} className="shrink-0" aria-hidden />
                    {t.sameBranch}
                  </p>
                )}
                {baseOptions.length === 0 && (
                  <p className="mt-3 text-caption text-tertiary-text">
                    {t.noOtherBranch}
                  </p>
                )}
              </div>

              {hasUncommittedChanges && (
                <div className="flex items-start gap-2.5 rounded-md border border-attention-orange/25 bg-attention-orange-soft px-3.5 py-3 text-caption text-secondary-text">
                  <AlertTriangle size={14} className="mt-px shrink-0 text-attention-orange" aria-hidden />
                  <p>
                    {t.uncommittedNotice(status?.entries.length ?? 0)}{' '}
                    <strong className="font-medium text-primary-text">“{title.trim() || t.defaultCommitMessage}”</strong>.
                  </p>
                </div>
              )}

              <div className="flex items-center justify-between gap-4 rounded-md border border-default-border bg-obsidian-panel p-3.5">
                <div className="flex min-w-0 items-start gap-3">
                  <span className="empty-medallion size-9 shrink-0">
                    <GitPullRequestDraft size={16} aria-hidden />
                  </span>
                  <div className="min-w-0">
                    <p id={draftLabelId} className="text-body font-medium text-primary-text">
                      {t.draft}
                    </p>
                    <p className="text-caption text-secondary-text">{t.draftHint}</p>
                  </div>
                </div>
                <Switch checked={draft} onChange={setDraft} ariaLabelledBy={draftLabelId} />
              </div>

              {prepareError && (
                <p role="alert" className="flex items-start gap-1.5 text-caption text-danger-red">
                  <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
                  {prepareError}
                </p>
              )}
            </div>
          )}

          {step === 4 && (
            <div className="flex flex-col gap-4">
              <article className="overflow-hidden rounded-md border border-default-border bg-obsidian-panel shadow-[var(--shadow-raised)]">
                <header className="flex items-start gap-3 border-b border-default-border p-4">
                  {draft ? (
                    <GitPullRequestDraft size={18} className="mt-0.5 shrink-0 text-tertiary-text" aria-hidden />
                  ) : (
                    <GitPullRequest size={18} className="mt-0.5 shrink-0 text-success-green" aria-hidden />
                  )}
                  <div className="min-w-0 flex-1">
                    <h3 className="text-title font-semibold text-primary-text [overflow-wrap:anywhere]">
                      {title || t.untitled}
                    </h3>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-caption text-tertiary-text">
                      <BranchChip name={head} />
                      <ArrowRight size={12} className="shrink-0" aria-hidden />
                      <BranchChip name={base} />
                      {draft && (
                        <span className="rounded-sm border border-default-border px-2 py-0.5 text-label uppercase text-tertiary-text">
                          {t.draft}
                        </span>
                      )}
                    </div>
                  </div>
                </header>
                <div className="p-4 text-body text-secondary-text">
                  {body ? <Markdown text={body} /> : <p className="text-caption text-tertiary-text">{t.noDescription}</p>}
                </div>
              </article>

              {aiReady && (
                <div className="flex flex-col gap-3">
                  <button type="button" onClick={() => void handleReview()} disabled={reviewing} className="btn-agent w-fit">
                    {reviewing ? (
                      <Loader2 size={13} className="animate-spin" aria-hidden />
                    ) : justReviewed ? (
                      <Check size={13} className="animate-[pop_0.3s_ease-out] text-success-green" aria-hidden />
                    ) : (
                      <Sparkles size={13} aria-hidden />
                    )}
                    <span className={reviewing ? 'agent-busy-shimmer' : undefined}>
                      {reviewing ? t.analyzing : reviewResult ? t.analyzeAgain : t.analyzeWithAgent}
                    </span>
                  </button>
                  {reviewError && (
                    <p role="alert" className="flex items-start gap-1.5 text-caption text-danger-red">
                      <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
                      {reviewError}
                    </p>
                  )}
                  {reviewResult &&
                    ((): JSX.Element => {
                      const { tone, verdict, rest } = splitReviewVerdict(reviewResult)
                      return (
                        <section
                          key={reviewKey}
                          className="animate-[wizard-panel-in_0.25s_ease-out] overflow-hidden rounded-md border border-default-border bg-obsidian-panel shadow-[var(--shadow-raised)]"
                        >
                          <button
                            type="button"
                            onClick={() => setReviewExpanded((v) => !v)}
                            aria-expanded={reviewExpanded}
                            className="flex w-full items-center gap-3 px-4 pb-3 pt-4 text-left"
                          >
                            <span
                              className={`flex size-8 shrink-0 items-center justify-center rounded-md border shadow-[var(--shadow-raised)] ${REVIEW_TONE[tone].medallion}`}
                            >
                              {tone === 'success' ? <Check size={15} aria-hidden /> : tone === 'attention' ? <AlertTriangle size={15} aria-hidden /> : <Bot size={15} aria-hidden />}
                            </span>
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="text-body font-semibold text-primary-text">{t.aiVerdict}</span>
                              {verdict && <span className={`text-caption font-medium ${REVIEW_TONE[tone].verdict}`}>{verdict}</span>}
                            </span>
                            <ChevronDown
                              size={16}
                              className={`shrink-0 text-tertiary-text transition-transform duration-200 ${reviewExpanded ? '' : '-rotate-90'}`}
                              aria-hidden
                            />
                          </button>
                          {reviewExpanded && rest && (
                            <div className="animate-[wizard-panel-in_0.2s_ease-out] px-4 pb-4 pl-[60px] text-body leading-relaxed text-secondary-text">
                              <Markdown text={rest} />
                            </div>
                          )}
                        </section>
                      )
                    })()}
                </div>
              )}

            </div>
          )}
        </div>
      </div>

      <footer className="shrink-0 border-t border-default-border px-5 py-3">
        <div className="mx-auto w-full max-w-[clamp(640px,76cqw,1080px)] flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => (step === 1 ? onClose() : goToStep((step - 1) as 1 | 2 | 3))}
            disabled={stepBusy}
            className="btn-ghost"
          >
            {step === 1 ? messages.common.cancel : t.back}
          </button>
          <div className="flex items-center gap-2">
            {step === 4 && (
              <button type="button" onClick={onClose} disabled={stepBusy} className="btn-ghost">
                {messages.common.cancel}
              </button>
            )}
            {step === 1 && (
              <button
                type="button"
                onClick={() => void handleOriginAdvance()}
                disabled={!canGoNext || preparingBranch}
                className="btn-primary"
              >
                {preparingBranch ? (
                  <>
                    <Loader2 size={13} className="animate-spin" aria-hidden /> {t.creatingBranch}
                  </>
                ) : (
                  <>
                    {t.next} <ArrowRight size={14} aria-hidden />
                  </>
                )}
              </button>
            )}
            {step === 2 && (
              <button type="button" onClick={() => goToStep(3)} disabled={!canGoNext} className="btn-primary">
                {t.next} <ArrowRight size={14} aria-hidden />
              </button>
            )}
            {step === 3 && (
              <button
                type="button"
                onClick={singleClick(handleDestinationAdvance)}
                disabled={!canGoNext || preparing}
                className="btn-primary"
              >
                {preparing ? (
                  <>
                    <Loader2 size={13} className="animate-spin" aria-hidden /> {t.preparing}
                  </>
                ) : (
                  <>
                    {t.next} <ArrowRight size={14} aria-hidden />
                  </>
                )}
              </button>
            )}
            {step === 4 && (
              <button
                type="button"
                onClick={singleClick(handleCreate)}
                disabled={isBusy || !title.trim() || !head || !base}
                className="btn-primary"
              >
                {isBusy ? (
                  <>
                    <Loader2 size={13} className="animate-spin" aria-hidden /> {t.creating}
                  </>
                ) : (
                  <>
                    <GitPullRequest size={14} aria-hidden /> {t.createPr}
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </footer>
      <SensitiveFilesDialog
        findings={sensitiveFindings}
        mode={sensitiveCheckMode}
        onCancel={() => setSensitiveFindings(null)}
        onUnstage={(split) => {
          setSensitiveFindings(null)
          void handleDestinationAdvance({ first: () => unstageSensitive(split), leaveOut: split.allPaths })
        }}
        onIgnore={(split) => {
          setSensitiveFindings(null)
          void handleDestinationAdvance({ first: () => ignoreSensitive(split), leaveOut: split.unstageOnlyPaths })
        }}
        onCommitAnyway={() => {
          setSensitiveFindings(null)
          void handleDestinationAdvance({ skipSensitiveCheck: true })
        }}
        onOpenSettings={() => {
          setSensitiveFindings(null)
          openSettings('security')
        }}
      />
    </div>
  )
}

function PullRequestDetail(): JSX.Element | null {
  const detail = usePullRequestStore((s) => s.detail)
  const isBusy = usePullRequestStore((s) => s.isBusy)
  const isMerging = usePullRequestStore((s) => s.isMerging)
  const selectPullRequestFile = usePullRequestStore((s) => s.selectPullRequestFile)
  const addComment = usePullRequestStore((s) => s.addComment)
  const remote = usePullRequestStore((s) => s.remote)
  const merge = usePullRequestStore((s) => s.merge)
  const setState = usePullRequestStore((s) => s.setState)
  const submitReview = usePullRequestStore((s) => s.submitReview)
  const addLineComment = usePullRequestStore((s) => s.addLineComment)
  const user = usePullRequestStore((s) => s.user)
  const integrateBaseIntoBranch = useRepoStore((s) => s.integrateBaseIntoBranch)
  const repoBusy = useRepoStore((s) => s.isBusy)
  const drafts = usePullRequestStore((s) => s.drafts)
  const setDraft = usePullRequestStore((s) => s.setDraft)
  const unsentReview = usePullRequestStore((s) => s.unsentReview)
  const unsentLineComment = usePullRequestStore((s) => s.unsentLineComment)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const composeButtonRef = useRef<HTMLButtonElement>(null)
  const threadRef = useRef<HTMLDivElement>(null)
  const [mergeMethod, setMergeMethod] = useState<'merge' | 'squash' | 'rebase'>('merge')
  const [confirmAction, setConfirmAction] = useState<null | 'merge' | 'close' | 'approve' | 'changes'>(null)
  const [lineComment, setLineComment] = useState<{ line: number; path: string } | null>(null)
  // The PR on screen follows the current branch: a dialog opened on the
  // previous one closes with it, or it would act on this one.
  const [dialogsOf, setDialogsOf] = useState(detail?.pr.number)
  if (dialogsOf !== detail?.pr.number) {
    setDialogsOf(detail?.pr.number)
    setConfirmAction(null)
    setLineComment(null)
  }
  const narrow = useMediaQuery(NARROW_LAYOUT_QUERY)
  const tAll = useT()
  const t = tAll.pullRequests
  const fmt = useFormatters()
  const locale = useLocale()
  const MERGE_METHOD_OPTIONS = mergeMethodOptions(t)

  const [headerHeight, setHeaderHeight] = useState<number | null>(null)
  const headerRef = useRef<HTMLElement>(null)
  const headerDraggingRef = useRef(false)
  const handleHeaderResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      headerDraggingRef.current = true
      const startY = e.clientY
      const startHeight = headerHeight ?? headerRef.current?.getBoundingClientRect().height ?? MIN_HEADER_HEIGHT
      document.body.style.cursor = 'row-resize'
      document.body.style.userSelect = 'none'

      function onMouseMove(moveEvent: MouseEvent): void {
        if (!headerDraggingRef.current) return
        // Dragging the bottom edge: moving down grows the header.
        const next = startHeight + (moveEvent.clientY - startY)
        setHeaderHeight(Math.min(MAX_HEADER_HEIGHT, Math.max(MIN_HEADER_HEIGHT, next)))
      }
      function onMouseUp(): void {
        headerDraggingRef.current = false
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        document.removeEventListener('pointermove', onMouseMove)
        document.removeEventListener('pointerup', onMouseUp)
        document.removeEventListener('pointercancel', onMouseUp)
      }
      document.addEventListener('pointermove', onMouseMove)
      document.addEventListener('pointerup', onMouseUp)
      document.addEventListener('pointercancel', onMouseUp)
    },
    [headerHeight]
  )

  const [filesWidth, setFilesWidth] = useState(DEFAULT_FILES_WIDTH)
  const filesDraggingRef = useRef(false)
  const handleFilesResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      filesDraggingRef.current = true
      const startX = e.clientX
      const startWidth = filesWidth
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'

      function onMouseMove(moveEvent: MouseEvent): void {
        if (!filesDraggingRef.current) return
        const next = startWidth + (moveEvent.clientX - startX)
        setFilesWidth(Math.min(MAX_FILES_WIDTH, Math.max(MIN_FILES_WIDTH, next)))
      }
      function onMouseUp(): void {
        filesDraggingRef.current = false
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        document.removeEventListener('pointermove', onMouseMove)
        document.removeEventListener('pointerup', onMouseUp)
        document.removeEventListener('pointercancel', onMouseUp)
      }
      document.addEventListener('pointermove', onMouseMove)
      document.addEventListener('pointerup', onMouseUp)
      document.addEventListener('pointercancel', onMouseUp)
    },
    [filesWidth]
  )

  const [commentsHeight, setCommentsHeight] = useState(DEFAULT_COMMENTS_HEIGHT)
  const orbSpot = useOrbSpot((s) => s.spot)
  const translation = useTranslation(detail ? joinTitled(detail.pr.title, detail.pr.body ?? '') : '')
  const commentsDraggingRef = useRef(false)
  const handleCommentsResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      commentsDraggingRef.current = true
      const startY = e.clientY
      const startHeight = commentsHeight
      document.body.style.cursor = 'row-resize'
      document.body.style.userSelect = 'none'

      function onMouseMove(moveEvent: MouseEvent): void {
        if (!commentsDraggingRef.current) return
        // Dragging the top edge: moving up grows the panel.
        const next = startHeight - (moveEvent.clientY - startY)
        setCommentsHeight(Math.min(MAX_COMMENTS_HEIGHT, Math.max(MIN_COMMENTS_HEIGHT, next)))
      }
      function onMouseUp(): void {
        commentsDraggingRef.current = false
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        document.removeEventListener('pointermove', onMouseMove)
        document.removeEventListener('pointerup', onMouseUp)
        document.removeEventListener('pointercancel', onMouseUp)
      }
      document.addEventListener('pointermove', onMouseMove)
      document.addEventListener('pointerup', onMouseUp)
      document.addEventListener('pointercancel', onMouseUp)
    },
    [commentsHeight]
  )

  if (!detail) return null
  const selectedFile = detail.files.find((f) => f.filename === detail.selectedFile)
  const isOwnPr = !!user && user.login.toLowerCase() === detail.pr.authorLogin.toLowerCase()
  const isOpen = detail.pr.state === 'open' && !detail.pr.merged
  // Why GitHub would refuse the merge, said before the click instead of as an
  // English API error after it. mergeable/mergeableState arrive a moment after
  // the detail (see selectPullRequest); until then nothing is claimed.
  const mergeBlocker = !isOpen
    ? null
    : detail.pr.draft
      ? t.draftBlocker
      : detail.pr.mergeable === false && detail.pr.mergeableState === 'dirty'
        ? t.conflictBlocker(detail.pr.headRef, detail.pr.baseRef)
        : null
  const mergeWarning =
    !isOpen || mergeBlocker
      ? null
      : detail.pr.mergeableState === 'blocked'
        ? t.blocked
        : detail.pr.mergeableState === 'unstable'
          ? t.unstable
          : detail.pr.mergeableState === 'behind'
            ? t.behind(detail.pr.headRef, detail.pr.baseRef)
            : null

  const totalAdditions = detail.files.reduce((sum, f) => sum + f.additions, 0)
  const totalDeletions = detail.files.reduce((sum, f) => sum + f.deletions, 0)
  const mergeTone: 'ready' | 'checking' | 'blocked' | 'warning' | 'draft' | 'merged' | 'closed' = detail.pr.merged
    ? 'merged'
    : !isOpen
      ? 'closed'
      : detail.pr.draft
        ? 'draft'
        : mergeBlocker
          ? 'blocked'
          : mergeWarning
            ? 'warning'
            : detail.pr.mergeable === null
              ? 'checking'
              : 'ready'
  const mergeTitle = {
    merged: t.mergedState(detail.pr.baseRef),
    closed: t.closedState,
    draft: t.draftTitle,
    blocked: t.conflictTitle,
    warning: t.attentionTitle,
    checking: t.checkingMerge,
    ready: t.readyToMerge
  }[mergeTone]
  const mergeHint = {
    merged: t.mergedHint,
    closed: t.closedHint,
    draft: mergeBlocker,
    blocked: mergeBlocker,
    warning: mergeWarning,
    checking: null,
    ready: t.readyToMergeHint(detail.pr.headRef, detail.pr.baseRef)
  }[mergeTone]

  const { number } = detail.pr
  const comment = drafts[number]

  function openComposer(): void {
    setDraft(number, '')
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  function closeComposer(): void {
    setDraft(number, undefined)
    // Back to the button, unless the user is already somewhere else.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body || document.activeElement?.closest('.pr-composer')) composeButtonRef.current?.focus()
    })
  }

  async function handleComment(): Promise<void> {
    // Ctrl+Enter reaches here even while the first one is still going out.
    if (isBusy || !comment?.trim() || !(await addComment(comment.trim()))) return
    // Typed on, or another repository's draft for the same number: not what was published.
    if (usePullRequestStore.getState().drafts[number] !== comment) return
    closeComposer()
    requestAnimationFrame(() => threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight }))
  }

  const translated = translation.text === null ? null : splitTitled(translation.text)
  const prBody = translated?.body || detail.pr.body
  // The field opens on top of the thread's own height; in a short window the thread gives way, never the field.
  const threadHeight = commentsHeight + (comment === undefined ? 0 : COMPOSER_HEIGHT)

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <header
        ref={headerRef}
        className={`pr-hero shrink-0 px-6 pt-4 pb-4 ${narrow ? 'border-b border-default-border' : ''} ${headerHeight !== null ? 'overflow-y-auto' : 'max-h-[55%] overflow-y-auto'}`}
        style={headerHeight !== null ? { maxHeight: headerHeight } : undefined}
      >
        <div className="flex flex-wrap items-center gap-2">
          <PrStatePill pr={detail.pr} />
          <BranchFlow head={detail.pr.headRef} base={detail.pr.baseRef} />
          <span className="ml-auto flex flex-wrap items-center gap-0.5">
            {isOpen && (
              <>
                <button
                  type="button"
                  onClick={() => setConfirmAction('approve')}
                  disabled={isBusy || detail.pr.state !== 'open' || detail.pr.merged || isOwnPr}
                  title={isOwnPr ? t.cannotApproveOwn : undefined}
                  className="btn-ghost h-7 px-1.5 text-caption"
                >
                  <Check size={13} aria-hidden /> {t.approve}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmAction('changes')}
                  disabled={isBusy || detail.pr.state !== 'open' || detail.pr.merged || isOwnPr}
                  title={isOwnPr ? t.cannotRequestOwn : undefined}
                  className="btn-ghost h-7 px-1.5 text-caption"
                >
                  {t.requestChanges}
                </button>
              </>
            )}
            {!detail.pr.merged && (
              <button
                type="button"
                onClick={() => (detail.pr.state === 'open' ? setConfirmAction('close') : void setState('open'))}
                disabled={isBusy}
                className="btn-ghost h-7 px-1.5 text-caption"
              >
                {detail.pr.state === 'open' ? t.closePr : t.reopenPr}
              </button>
            )}
            <a href={detail.pr.htmlUrl} target="_blank" rel="noreferrer" className="btn-ghost inline-flex h-7 items-center gap-1.5 px-1.5 text-caption" title={t.openInBrowser}>
              <ExternalLink size={12} aria-hidden /> {t.openOnGithub}
            </a>
          </span>
        </div>
        <h2 className="mt-3 text-headline font-semibold text-primary-text">
          {translated?.title ?? detail.pr.title} <span className="font-normal text-tertiary-text">#{detail.pr.number}</span>
        </h2>
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-secondary-text">
          <Avatar login={detail.pr.authorLogin} size={18} />
          <span className="font-medium text-primary-text">{detail.pr.authorLogin}</span>
          <span aria-hidden>·</span>
          <time dateTime={detail.pr.createdAt}>{relativeTime(locale, detail.pr.createdAt)}</time>
          <span aria-hidden>·</span>
          <span>{t.filesShort(detail.files.length)}</span>
          <span className="tabular-nums" aria-label={t.linesAria(totalAdditions, totalDeletions)}>
            <span className="text-diff-add-ink">+{fmt.number(totalAdditions)}</span>{' '}
            <span className="text-danger-red">−{fmt.number(totalDeletions)}</span>
          </span>
          <TranslateButton translation={translation} />
        </p>
        {prBody && (
          <div key={String(translated !== null)} className={`${translation.touched ? 'diff-enter ' : ''}pr-body mt-3 max-h-24 overflow-y-auto text-body text-secondary-text`}>
            <Markdown text={prBody} images />
          </div>
        )}

        <section className={`merge-box mt-3.5 is-${mergeTone}`} aria-label={mergeTitle}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5">
            <span className="merge-box-icon" aria-hidden>
              {mergeTone === 'ready' ? (
                <CircleCheck size={16} />
              ) : mergeTone === 'merged' ? (
                <GitMerge size={16} />
              ) : mergeTone === 'closed' ? (
                <GitPullRequestClosed size={16} />
              ) : mergeTone === 'checking' ? (
                <Loader2 size={16} className="animate-spin" />
              ) : mergeTone === 'draft' ? (
                <GitPullRequestDraft size={16} />
              ) : (
                <AlertTriangle size={16} />
              )}
            </span>
            <div className="min-w-[12rem] flex-1" role="status">
              <p className="text-body font-semibold text-primary-text">{mergeTitle}</p>
              {mergeHint && <p className="mt-0.5 text-caption text-secondary-text">{mergeHint}</p>}
              {isOpen && detail.pr.mergeable === false && detail.pr.mergeableState === 'dirty' && remote && !isFromFork(detail.pr, remote.owner) && (
                <button
                  type="button"
                  className="btn-secondary mt-2.5 h-8 text-caption"
                  disabled={repoBusy}
                  onClick={() => void integrateBaseIntoBranch(detail.pr.headRef, detail.pr.baseRef)}
                  title={t.integrateTitle(detail.pr.headRef, detail.pr.baseRef)}
                >
                  <GitMerge size={13} aria-hidden /> {t.integrateBase(detail.pr.baseRef)}
                </button>
              )}
            </div>
            {isOpen && (
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <MergeMethodHint method={mergeMethod} />
                <Combobox
                  value={mergeMethod}
                  onChange={(v) => setMergeMethod(v as typeof mergeMethod)}
                  options={MERGE_METHOD_OPTIONS}
                  ariaLabel={t.mergeMethodAria}
                  className="w-44"
                />
                <button
                  type="button"
                  onClick={() => setConfirmAction('merge')}
                  disabled={isBusy || !isOpen || Boolean(mergeBlocker)}
                  title={mergeBlocker ?? undefined}
                  className="btn-primary flex items-center gap-1.5"
                >
                  {isMerging ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <GitMerge size={14} aria-hidden />}
                  {isMerging ? t.merging : t.mergePr}
                </button>
              </div>
            )}
          </div>

        </section>
      </header>

      {!narrow && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t.resizeDetails}
          aria-valuemin={MIN_HEADER_HEIGHT}
          aria-valuemax={MAX_HEADER_HEIGHT}
          aria-valuenow={headerHeight ?? MIN_HEADER_HEIGHT}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- an ARIA window splitter (separator with a value): focusable on purpose
          tabIndex={0}
          onPointerDown={handleHeaderResizeStart}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') {
              e.preventDefault()
              setHeaderHeight((h) => Math.max(MIN_HEADER_HEIGHT, (h ?? headerRef.current?.getBoundingClientRect().height ?? MIN_HEADER_HEIGHT) - 16))
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              setHeaderHeight((h) => Math.min(MAX_HEADER_HEIGHT, (h ?? headerRef.current?.getBoundingClientRect().height ?? MIN_HEADER_HEIGHT) + 16))
            }
          }}
          className="touch-none h-1.5 shrink-0 cursor-row-resize border-t border-default-border bg-transparent transition-colors hover:bg-command-blue/40 active:bg-command-blue/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-command-blue"
        />
      )}

      {detail.files.length === 0 ? (
        <EmptyState icon={FileDiff} title={t.noFiles} className="min-h-0 flex-1 justify-center" />
      ) : (
      <div className={`flex min-h-0 flex-1 overflow-hidden ${narrow ? 'flex-col' : ''}`}>
        <aside
          className={`min-h-0 flex-col ${narrow ? 'w-full' : 'shrink-0'} ${narrow && detail.selectedFile ? 'hidden' : 'flex'}`}
          style={narrow ? undefined : { width: filesWidth }}
        >
          <h3 className="flex shrink-0 items-center justify-between gap-2 px-3 py-2.5">
            <span className="flex items-center gap-1.5 text-caption font-semibold text-secondary-text">
              {t.files} <span className="count-badge">{detail.files.length}</span>
            </span>
            <DiffBlocks additions={totalAdditions} deletions={totalDeletions} />
          </h3>
          <div className="relative min-h-0 flex-1 overflow-y-auto">
            <SegmentThumb activeKey={`${detail.selectedFile}`} vertical />
            <ul className="flex flex-col gap-0.5 p-1.5">
              {detail.files.map((file) => (
                <PrFileRow
                  key={file.filename}
                  file={file}
                  selected={file.filename === detail.selectedFile}
                  onSelect={selectPullRequestFile}
                />
              ))}
            </ul>
          </div>
        </aside>

        {!narrow && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t.resizeFiles}
            aria-valuemin={MIN_FILES_WIDTH}
            aria-valuemax={MAX_FILES_WIDTH}
            aria-valuenow={filesWidth}
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- an ARIA window splitter (separator with a value): focusable on purpose
            tabIndex={0}
            onPointerDown={handleFilesResizeStart}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') {
                e.preventDefault()
                setFilesWidth((w) => Math.max(MIN_FILES_WIDTH, w - 16))
              } else if (e.key === 'ArrowRight') {
                e.preventDefault()
                setFilesWidth((w) => Math.min(MAX_FILES_WIDTH, w + 16))
              }
            }}
            className="touch-none w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-command-blue/40 active:bg-command-blue/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-command-blue"
          />
        )}

        <section
          className={`h-full min-h-0 min-w-0 flex-1 overflow-hidden ${narrow && !detail.selectedFile ? 'hidden' : ''}`}
          aria-label={t.fileDiff}
        >
          {narrow && detail.selectedFile && (
            <button
              type="button"
              onClick={() => selectPullRequestFile('')}
              className="flex h-10 w-full items-center gap-2 border-b border-default-border px-3 text-body text-secondary-text hover:bg-hover-overlay hover:text-primary-text"
              aria-label={t.backToFiles}
            >
              <ArrowLeft size={16} aria-hidden /> {t.files}
            </button>
          )}
          {selectedFile?.patch ? (
            // Per file, so each one comes in from its top instead of being swapped in place.
            <div key={selectedFile.filename} className="diff-enter h-full">
              <DiffViewer
                diffText={selectedFile.patch}
                onCommentLine={(line) => setLineComment({ line, path: selectedFile.filename })}
              />
            </div>
          ) : selectedFile ? (
            <div className="flex h-full items-center justify-center p-6 text-center text-body text-secondary-text">
              {t.noPatch}
            </div>
          ) : (
            <div className="flex h-full items-center justify-center p-6 text-center text-body text-tertiary-text">
              {t.selectFile}
            </div>
          )}
        </section>
      </div>
      )}

      {!narrow && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t.resizeComments}
          aria-valuemin={MIN_COMMENTS_HEIGHT}
          aria-valuemax={MAX_COMMENTS_HEIGHT}
          aria-valuenow={commentsHeight}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- an ARIA window splitter (separator with a value): focusable on purpose
          tabIndex={0}
          onPointerDown={handleCommentsResizeStart}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp') {
              e.preventDefault()
              setCommentsHeight((h) => Math.min(MAX_COMMENTS_HEIGHT, h + 16))
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              setCommentsHeight((h) => Math.max(MIN_COMMENTS_HEIGHT, h - 16))
            }
          }}
          className="touch-none h-1.5 shrink-0 cursor-row-resize border-t border-default-border bg-transparent transition-colors hover:bg-command-blue/40 active:bg-command-blue/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-command-blue"
        />
      )}

      <footer
        className="pr-thread flex min-h-0 flex-col px-6 py-3.5"
        data-beside-gitin={orbInCorner(orbSpot, threadHeight) || undefined}
        style={{ maxHeight: threadHeight }}
      >
        <div className="pr-thread-head flex h-7 shrink-0 items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-caption font-semibold text-secondary-text">
            {t.comments} <span className="count-badge">{detail.comments.length}</span>
          </h3>
          {comment === undefined && (
            <button ref={composeButtonRef} type="button" onClick={openComposer} className="btn-secondary size-7 px-0" aria-label={t.comment} title={t.comment}>
              <MessageSquarePlus size={14} aria-hidden />
            </button>
          )}
        </div>
        {/* Only the thread scrolls: the composer stays in view however long it gets.
            All three reach the edge, or stop short of Gitin while it sits in this corner (--gitin-gap). */}
        <div ref={threadRef} className="pr-comments flex min-h-0 flex-col gap-2 overflow-y-auto">
          {detail.comments.map((c) => (
            <PullRequestComment key={c.id} comment={c} />
          ))}
          {detail.comments.length === 0 && (
            <p className="text-caption text-tertiary-text">{t.noComments}</p>
          )}
        </div>
        {/* Always there, folded to nothing while closed, so it can slide both ways. */}
        <div className="pr-composer" data-open={comment !== undefined}>
          {user && <Avatar login={user.login} size={26} />}
          <div className="field flex min-w-0 flex-1 items-end gap-1 p-1.5 pl-3">
            <textarea
              ref={composerRef}
              placeholder={t.commentPlaceholder}
              aria-label={t.commentAria}
              value={comment ?? ''}
              onChange={(e) => setDraft(number, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void handleComment()
                // Only an empty field: Escape never throws text away.
                if (e.key === 'Escape' && !comment?.trim()) closeComposer()
              }}
              className="h-[60px] min-w-0 flex-1 resize-none self-stretch bg-transparent py-1 text-body text-primary-text outline-none placeholder:text-tertiary-text"
            />
            <button type="button" onClick={closeComposer} disabled={isBusy} className="btn-ghost size-[30px] shrink-0 px-0" aria-label={tAll.common.cancel} title={tAll.common.cancel}>
              <X size={15} aria-hidden />
            </button>
            <button type="button" onClick={handleComment} disabled={!comment?.trim() || isBusy} className="chat-send" aria-label={t.comment} title={t.comment}>
              <ArrowUp size={16} strokeWidth={2.4} aria-hidden />
            </button>
          </div>
        </div>
      </footer>

      <ConfirmDialog
        open={confirmAction === 'merge'}
        title={t.mergeDialogTitle}
        message={t.mergeDialogMessage(detail.pr.number, detail.pr.title, detail.pr.baseRef, t.mergeMethod[mergeMethod])}
        confirmLabel={t.mergePr}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          setConfirmAction(null)
          void merge(mergeMethod)
        }}
      />
      <ConfirmDialog
        open={confirmAction === 'close'}
        title={t.closeDialogTitle}
        message={t.closeDialogMessage(detail.pr.number, detail.pr.title)}
        confirmLabel={t.closeConfirm}
        danger
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          setConfirmAction(null)
          void setState('closed')
        }}
      />
      <ConfirmDialog
        open={confirmAction === 'approve'}
        title={t.approveDialogTitle}
        message={t.approveDialogMessage(detail.pr.number)}
        confirmLabel={t.approve}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          setConfirmAction(null)
          void submitReview('APPROVE', t.approvedBody)
        }}
      />
      <PromptDialog
        open={confirmAction === 'changes'}
        title={t.changesDialogTitle}
        message={t.changesDialogMessage(detail.pr.number)}
        label={t.changesLabel}
        placeholder={t.changesPlaceholder}
        initialValue={unsentReview?.number === detail.pr.number ? unsentReview.body : ''}
        confirmLabel={t.requestChanges}
        onCancel={() => setConfirmAction(null)}
        onConfirm={(body) => {
          setConfirmAction(null)
          void submitReview('REQUEST_CHANGES', body)
        }}
      />
      <PromptDialog
        open={lineComment !== null}
        title={t.lineCommentTitle(lineComment?.line ?? '')}
        message={lineComment ? `${lineComment.path}:${lineComment.line}` : undefined}
        label={t.commentLabel}
        placeholder={t.lineCommentPlaceholder}
        initialValue={
          unsentLineComment?.number === number && unsentLineComment.path === lineComment?.path && unsentLineComment.line === lineComment.line
            ? unsentLineComment.body
            : ''
        }
        confirmLabel={t.publishOnGithub}
        onCancel={() => setLineComment(null)}
        onConfirm={(body) => {
          const target = lineComment
          setLineComment(null)
          // A standalone review comment, not a review: a COMMENT review requires a
          // top-level body, so the same text would be published twice on the PR.
          if (target) void addLineComment(target.path, target.line, body)
        }}
      />
    </div>
  )
}

function PullRequestsView(): JSX.Element {
  const remote = usePullRequestStore((s) => s.remote)
  const user = usePullRequestStore((s) => s.user)
  const pullRequests = usePullRequestStore((s) => s.pullRequests)
  const stateFilter = usePullRequestStore((s) => s.stateFilter)
  const setStateFilter = usePullRequestStore((s) => s.setStateFilter)
  const selectPullRequest = usePullRequestStore((s) => s.selectPullRequest)
  const clearPullRequestDetail = usePullRequestStore((s) => s.clearPullRequestDetail)
  const detail = usePullRequestStore((s) => s.detail)
  const isBusy = usePullRequestStore((s) => s.isBusy)
  const refreshPullRequests = usePullRequestStore((s) => s.refreshPullRequests)
  const setNewPullRequest = usePullRequestStore((s) => s.setNewPullRequest)
  const [showNewForm, setShowNewForm] = useState(false)
  const [wizardBusy, setWizardBusy] = useState(false)
  const narrow = useMediaQuery(NARROW_LAYOUT_QUERY)
  const t = useT().pullRequests

  // The checked-out branch's own PR leads the list.
  const checkedOutBranch = useRepoStore((s) => s.status?.branch ?? null)
  const branchPr = pullRequestForBranch(pullRequests, checkedOutBranch, remote?.owner)
  const [layout] = useState(loadPullRequestLayout)
  // The one just clicked is the chosen one already, while GitHub answers.
  const [opening, setOpening] = useState<number | null>(null)
  const chosen = opening ?? detail?.pr.number ?? null
  const orderedPullRequests = arrangePullRequests(
    branchPr ? [branchPr, ...pullRequests.filter((pr) => pr !== branchPr)] : pullRequests,
    layout,
    remote?.owner ?? '',
    user?.login ?? ''
  )

  const [requestedPage, setPage] = useState(1)
  const [filterShown, setFilterShown] = useState(stateFilter)
  if (filterShown !== stateFilter) {
    setFilterShown(stateFilter)
    setPage(1)
  }
  const pageCount = Math.max(1, Math.ceil(pullRequests.length / PR_PAGE_SIZE))
  const page = Math.min(requestedPage, pageCount)
  const pagedPullRequests = orderedPullRequests.slice((page - 1) * PR_PAGE_SIZE, page * PR_PAGE_SIZE)

  const [listWidth, setListWidth] = useState(DEFAULT_LIST_WIDTH)
  const listDraggingRef = useRef(false)
  const handleListResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      listDraggingRef.current = true
      const startX = e.clientX
      const startWidth = listWidth
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'

      function onMouseMove(moveEvent: MouseEvent): void {
        if (!listDraggingRef.current) return
        const next = startWidth + (moveEvent.clientX - startX)
        setListWidth(Math.min(MAX_LIST_WIDTH, Math.max(MIN_LIST_WIDTH, next)))
      }
      function onMouseUp(): void {
        listDraggingRef.current = false
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        document.removeEventListener('pointermove', onMouseMove)
        document.removeEventListener('pointerup', onMouseUp)
        document.removeEventListener('pointercancel', onMouseUp)
      }
      document.addEventListener('pointermove', onMouseMove)
      document.addEventListener('pointerup', onMouseUp)
      document.addEventListener('pointercancel', onMouseUp)
    },
    [listWidth]
  )

  if (!remote) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-secondary-text">
        <h1 className="sr-only">Pull Requests</h1>
        <GitPullRequest size={32} />
        <p>{t.noRemote}</p>
      </div>
    )
  }

  if (!user) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <h1 className="sr-only">Pull Requests</h1>
        <LoginForm />
      </div>
    )
  }

  const listPane = (
    <div
      className={`flex h-full ${narrow ? 'w-full' : 'shrink-0'} flex-col overflow-hidden`}
      style={narrow ? undefined : { width: listWidth }}
    >
      <div className="flex shrink-0 flex-col gap-3 px-4 pt-4 pb-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-headline font-semibold text-primary-text">
            Pull Requests
            {pullRequests.length > 0 && <span className="count-badge">{pullRequests.length}</span>}
          </h2>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => void refreshPullRequests()}
              disabled={isBusy}
              className="btn-ghost size-8 px-0"
              aria-label={t.refreshAria}
              title={t.refresh}
            >
              <RefreshCw size={14} className={isBusy ? 'animate-spin' : undefined} aria-hidden />
            </button>
            {/* Opens only — closing goes through the wizard's own Cancelar/X, so a
                second click can't silently throw away a half-filled draft. */}
            <button
              type="button"
              onClick={() => setShowNewForm(true)}
              aria-pressed={showNewForm}
              className="btn-primary h-8 px-3 text-caption"
            >
              <Plus size={14} aria-hidden /> {t.newShort}
            </button>
          </div>
        </div>
        <div className="clone-segmented w-full" role="radiogroup" aria-label={t.filterAria}>
          <SegmentThumb activeKey={stateFilter} />
          {STATE_FILTERS.map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={stateFilter === value}
              onClick={() => setStateFilter(value as PullRequestState)}
              className="clone-segment flex-1 justify-center"
            >
              {t.stateFilter[value]}
            </button>
          ))}
        </div>
      </div>

      <div className="relative min-h-0 flex-1 overflow-y-auto p-2">
        <SegmentThumb activeKey={`${chosen}`} vertical />
        <PullRequestList
          layout={layout}
          pullRequests={pagedPullRequests}
          all={pullRequests}
          owner={remote.owner}
          login={user.login}
          selected={chosen}
          branchPr={branchPr}
          locked={showNewForm && wizardBusy}
          onSelect={(number) => {
            setShowNewForm(false)
            setOpening(number)
            void selectPullRequest(number).finally(() => setOpening((current) => (current === number ? null : current)))
          }}
        />
        {pullRequests.length === 0 && (narrow || detail || showNewForm) && <EmptyState icon={GitPullRequest} title={t.noPrs} className="py-10" />}
      </div>
      <Pagination page={page} pageCount={pageCount} onChange={setPage} />
    </div>
  )

  const detailPane = (
    <div className={`work-pane flex ${narrow ? 'h-full' : ''}`}>
      {narrow && (detail || showNewForm) && (
        <button
          type="button"
          onClick={() => (showNewForm ? setShowNewForm(false) : clearPullRequestDetail())}
          disabled={showNewForm && wizardBusy}
          className="flex h-10 shrink-0 items-center gap-2 border-b border-default-border px-3 text-body text-secondary-text hover:bg-hover-overlay hover:text-primary-text"
          aria-label={t.backToList}
        >
          <ArrowLeft size={16} aria-hidden /> Pull Requests
        </button>
      )}
      {showNewForm ? (
        <NewPullRequestWizard
          onClose={() => {
            // Created or cancelled: only then does its text go.
            setNewPullRequest({ title: '', body: '' })
            setShowNewForm(false)
          }}
          onBusyChange={setWizardBusy}
        />
      ) : detail ? (
        <PullRequestDetail />
      ) : (
        <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
          <PostMergeActions />
          <EmptyState icon={GitPullRequest} title={pullRequests.length > 0 ? t.emptyTitle : t.noPrs} hint={pullRequests.length > 0 && t.emptyHint} className="px-0">
            {stateFilter === 'open' && layout !== 'grouped' && pullRequests.length > 0 && (
              <div className="mt-1 flex flex-wrap justify-center gap-1.5">
                <span className="pr-count-chip is-open">{t.openCount(pullRequests.filter((pr) => !pr.draft).length)}</span>
                {pullRequests.some((pr) => pr.draft) && <span className="pr-count-chip">{t.draftCount(pullRequests.filter((pr) => pr.draft).length)}</span>}
                {pullRequests.some((pr) => pr.authorLogin.toLowerCase() === user.login.toLowerCase()) && (
                  <span className="pr-count-chip">{t.mineCount(pullRequests.filter((pr) => pr.authorLogin.toLowerCase() === user.login.toLowerCase()).length)}</span>
                )}
              </div>
            )}
          </EmptyState>
        </div>
      )}
    </div>
  )

  return (
    <div className="flex h-full flex-col">
      <h1 className="sr-only">Pull Requests</h1>

      {/* The same slots in both layouts: crossing the width must not remount a pane and lose what was typed. */}
      <div className={narrow ? 'min-h-0 flex-1 overflow-hidden' : 'flex min-h-0 flex-1 overflow-hidden'}>
        {!(narrow && (detail || showNewForm)) && listPane}
        {!narrow && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t.resizeList}
            aria-valuemin={MIN_LIST_WIDTH}
            aria-valuemax={MAX_LIST_WIDTH}
            aria-valuenow={listWidth}
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- an ARIA window splitter (separator with a value): focusable on purpose
            tabIndex={0}
            onPointerDown={handleListResizeStart}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') {
                e.preventDefault()
                setListWidth((w) => Math.max(MIN_LIST_WIDTH, w - 16))
              } else if (e.key === 'ArrowRight') {
                e.preventDefault()
                setListWidth((w) => Math.min(MAX_LIST_WIDTH, w + 16))
              }
            }}
            className="touch-none w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-command-blue/40 active:bg-command-blue/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-command-blue"
          />
        )}
        {(!narrow || detail || showNewForm) && detailPane}
      </div>
    </div>
  )
}

export default PullRequestsView
