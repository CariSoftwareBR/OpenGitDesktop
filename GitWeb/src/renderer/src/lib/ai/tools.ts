import { useRepoStore } from '../../store/repoStore'
import { validateBranchName } from '../branchName'
import { usePullRequestStore } from '../../store/pullRequestStore'
import { useWorkflowDraftStore, type WorkflowDraft } from '../../store/workflowDraftStore'
import { chatToolAiConfig, getActiveAiConfig } from '../../store/aiStore'
import { changedFilesText, generateCommitMessage } from './commitMessage'
import { decisionsToChoices, generateConflictResolution } from './conflictResolution'
import { formatPullRequestStatus } from './prStatus'
import { directPushBlock } from '../branchProtection'
import { describeFindings, SensitiveBlockedError, withheldForAi } from '../sensitive'
import { useAppSettingsStore } from '../../store/appSettingsStore'
import { DEFAULT_APP_SETTINGS, isProtectedBranch, type ColorSchemePreference } from '../../../../shared/settings'
import {
  collaboratorLock,
  isGitHubLogin,
  normalizeGitHubUsername,
  parseForkTarget,
  REPOSITORY_ROLES,
  sanitizeRepositoryName,
  actionRepository,
  userSearchQuery,
  type Issue,
  type IssueCloseReason,
  type PullRequest,
  type ReceivedInvitation,
  type RepositoryCollaborator,
  type RepositoryCollaborators,
  type RepositoryRole,
  type RepositorySearchSort
} from '../../../../shared/github'
import { checkNewCollaborator, sessionKeyOf, useCollaboratorStore, type WriteOutcome } from '../../store/collaboratorStore'
import type { InboxStoreState as InboxState } from '../../store/inboxStore'
import { searchTerms } from '../../../../shared/historySearch'
import { isAbsoluteLocalPath, isAllowedCloneUrl, parseRemoteUrl } from '../../../../shared/remoteOwner'
import { collectCloneBaseFolders, placementPath, repoNameFromCloneUrl } from '../cloneDestination'
import { basename, displayFolder, isInsidePath, joinPath, pathKey } from '../path'
import { runWithConcurrency } from '../recentRepoScan'
import { resolveTheme } from '../theme'
import {
  CASE_COLLISION_DISK_SOURCE,
  isConflicted,
  sameRepoStatus,
  type BranchInfo,
  type BranchIntegration,
  type BranchIntegrationReport,
  type StatusEntry,
  type WorktreeInfo
} from '../../../../shared/git'
import { defaultCaseChoice } from '../../components/CaseCollisionDialog'
import { attachBaseLines, parseConflictBlocks, readConflictedFile, renderResolvedWithChoices, type ConflictBlock } from '../conflicts'
import type { ToolCallRequest } from '../../../../shared/aiChat'
import { getFmt, getT } from '../i18n'
import { parseRebasePlan, validateRebasePlan, type RebasePlanProblem } from '../../../../shared/gitParsing'
import type { RebaseStep } from '../../../../shared/git'
import { withLineEndings } from '../lineEndings'
import type { ToolOutput, ToolVisual } from './toolVisuals'

/** Visual gate tier for the approval card — drives border/button severity. */
export type ToolSeverity = 'read' | 'write' | 'danger'

export interface ToolPreview {
  headline: string
  fields: { label: string; value: string }[]
  warning?: string
  /** Checks the proposal failed; drawn above the fields so they are read before approving. */
  problems?: string[]
  severity?: ToolSeverity
  /** Drawn above the fields: what the action will do, as a picture. */
  visual?: ToolVisual
}

// Characters that show nothing, or change the order the others are read in: invisible marks, the
// "tag" copies of the ASCII letters, controls. Joiners and variation selectors are part of emoji and
// of some scripts, one at a time.
const HIDDEN =
  // oxlint-disable-next-line no-control-regex, no-misleading-character-class -- lone controls and marks are what it looks for
  /[\0-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\xAD\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\u{E0000}-\u{E0FFF}]|[\u200C\u200D\uFE00-\uFE0F]{2,}/gu

/** A preview as the approval card shows it: what the text hides is written out, as in "[U+202E]". */
export function revealHidden<T>(preview: T): T {
  if (typeof preview === 'string') {
    return preview.replace(HIDDEN, (found) => [...found].map((c) => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`).join('')) as T
  }
  if (Array.isArray(preview)) return preview.map(revealHidden) as T
  if (preview === null || typeof preview !== 'object') return preview
  return Object.fromEntries(Object.entries(preview).map(([key, value]) => [key, revealHidden(value)])) as T
}

export interface ToolPrepareResult {
  preview: ToolPreview
  resolvedArgs: Record<string, string>
}

// Public, remote-visible, or not automatically undoable.
const DANGER_TOOLS = new Set([
  'merge_pull_request',
  'merge_branch',
  'push',
  'review_pull_request',
  'delete_merged_branches',
  'push_tag',
  'publish_repository',
  // Grants access to someone's repository, which they see; a declined one is gone.
  'answer_invitation',
  // Grants access to this repository, and GitHub emails the person the invitation.
  'add_collaborator',
  // Changes or takes away someone's access to this repository.
  'change_collaborator_role',
  'remove_collaborator',
  // Creates a public repository under the account.
  'fork_repository'
])
const WRITE_TOOLS = new Set([
  'commit',
  'undo_last_commit',
  'ignore_files',
  'fix_case_collision',
  'merge_abort',
  'continue_operation',
  'resolve_conflict',
  'create_branch',
  'switch_branch',
  'stash',
  'stash_pop',
  'pull',
  'pull_all',
  'pull_repo',
  'create_pull_request',
  'comment_pull_request',
  'set_pull_request_state',
  'fetch_all',
  'set_git_identity',
  'create_tag',
  'reorganize_local_commits',
  'open_worktree',
  'prune_worktrees',
  'clone_repository',
  'mark_messages_read',
  'create_issue',
  'comment_issue',
  'set_issue_state'
])

// Tools that add commits to, move or publish the current branch. The
// protected-branch rule (Settings › Ações da IA) refuses them before the
// approval card exists — approval cannot override it.
const CURRENT_BRANCH_WRITE_TOOLS = new Set([
  'commit',
  'continue_operation',
  'undo_last_commit',
  'push',
  'publish_repository',
  'merge_branch',
  'reorganize_local_commits'
])

/** A Settings rule stopped the action; the chat shows it like any failed proposal, and the log records it as blocked. */
export class AiRuleBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AiRuleBlockedError'
  }
}

// status.branch first: it is refreshed with HEAD, while the branch list's
// isCurrent flag can lag behind a checkout made in a terminal.
function currentBranchName(): string | null {
  const repo = useRepoStore.getState()
  return repo.status?.branch ?? repo.branches.find((b) => b.isCurrent)?.name ?? null
}

/**
 * Moving HEAD in the middle of a merge, rebase, cherry-pick or revert tangles
 * it (an undo mid-rebase folds into the stopped commit): finish or abort first.
 */
async function assertNoOperation(repoPath: string): Promise<void> {
  const operation = await window.assistantApi.git.operationInProgress(repoPath)
  if (operation) throw new Error(getT().tools.operationInProgressBlocked(operation))
}

function protectedBranches(): string[] {
  return (useAppSettingsStore.getState().settings ?? DEFAULT_APP_SETTINGS).aiProtectedBranches
}

/** Throws when the user protected this branch from the assistant. */
function assertBranchAllowed(branch: string | null | undefined): void {
  if (branch && isProtectedBranch(branch, protectedBranches())) {
    throw new AiRuleBlockedError(getT().main.ai.protectedBranchBlocked(branch))
  }
}

/** Throws when the user's rules forbid this tool on the current branch. */
export function assertAllowedByRules(name: string): void {
  if (CURRENT_BRANCH_WRITE_TOOLS.has(name)) assertBranchAllowed(currentBranchName())
}

export function toolSeverity(name: string): ToolSeverity {
  if (DANGER_TOOLS.has(name)) return 'danger'
  if (WRITE_TOOLS.has(name)) return 'write'
  return 'read'
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max) + '…'
}

function formatFileList(paths: string[], max = 20): string {
  const shown = paths.slice(0, max).map((p) => `• ${p}`)
  if (paths.length > max) shown.push(getT().tools.moreFiles(paths.length - max))
  return shown.join('\n')
}

// Shown in the approval card so the user sees exactly what git will run. Always
// multi-line, which makes the card show it as a block of text.
function formatCommands(commands: string[]): string {
  return ['```sh', ...commands, '```'].join('\n')
}

function quoteArg(arg: string): string {
  // POSIX single quotes: nothing inside is special, so only ' itself needs
  // the close-escape-reopen dance. Backslashes and $ survive literally.
  return /[\s"'$`\\]/.test(arg) ? `'${arg.replace(/'/g, "'\\''")}'` : arg
}

// Tool args are flat strings, so a list of paths arrives comma/newline separated.
function parsePathList(raw: string): string[] {
  const paths = raw
    .split(/[\n,]/)
    .map((p) => p.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean)
  return [...new Set(paths)]
}

/** Refuses when the branch checked out is no longer the one the approval card showed. */
async function assertSameBranch(repoPath: string, expected: string): Promise<void> {
  const current = (await window.assistantApi.git.status(repoPath)).branch ?? '?'
  if (current !== expected) throw new Error(getT().tools.branchChanged(expected, current))
}

/** The theme set_theme was asked for; anything else is refused. */
function themeArg(raw: string | undefined): ColorSchemePreference {
  if (raw === 'dark' || raw === 'light' || raw === 'system') return raw
  throw new Error(getT().tools.themeInvalid)
}

/** The theme as Settings › Aparência names it. */
function themeName(theme: ColorSchemePreference): string {
  const t = getT().settings.appearance
  return { dark: t.themeDark, light: t.themeLight, system: t.themeSystem }[theme]
}

/** The list_pull_requests state, defaulting to "open" as the catalog says; anything else is ignored. */
function prStateArg(raw: string | undefined): 'open' | 'closed' | 'all' {
  const state = raw?.trim().toLowerCase()
  return state === 'closed' || state === 'all' ? state : 'open'
}

function parseBranchList(raw: string): string[] {
  return [...new Set(raw.split(/[\n,]/).map((b) => b.trim()).filter(Boolean))]
}

function describeBranch(b: BranchIntegration): string {
  const t = getT().tools
  const tags = [
    b.isCurrent && t.tagCurrent,
    b.remoteOnly && t.tagRemoteOnly,
    !b.remoteOnly && !b.upstream && t.tagNotPublished,
    b.upstreamGone && t.tagUpstreamGone
  ].filter(Boolean)
  return `- ${b.name}${tags.length > 0 ? ` [${tags.join(', ')}]` : ''}`
}

// Grouped so the model can answer "what is still missing from main" and
// "what can go" straight from the sections, without re-deriving states.
function formatIntegrationReport(report: BranchIntegrationReport): string {
  const t = getT().tools
  if (report.branches.length === 0) return t.noOtherBranches(report.base)

  const byRecent = (x: BranchIntegration, y: BranchIntegration): number => y.lastCommitDate.localeCompare(x.lastCommitDate)
  const unmerged = report.branches.filter((b) => b.state === 'unmerged').sort(byRecent)
  const equivalent = report.branches.filter((b) => b.state === 'equivalent').sort(byRecent)
  const merged = report.branches.filter((b) => b.state === 'merged').sort(byRecent)

  const lines = [t.integrationBaseLine(report.base)]
  if (unmerged.length > 0) {
    lines.push('', t.unmergedSection(unmerged.length))
    for (const b of unmerged) {
      lines.push(`${describeBranch(b)} — ${t.aheadBehindBase(b.ahead, b.behind)} · ${t.lastCommitLine(b.lastCommitDate, b.lastCommitSummary)}`)
    }
  }
  if (equivalent.length > 0) {
    lines.push('', t.equivalentSection(equivalent.length))
    for (const b of equivalent) lines.push(`${describeBranch(b)} — ${t.equivalentIn(b.equivalentCommit ?? '?')}`)
  }
  if (merged.length > 0) {
    lines.push('', t.mergedSection(merged.length))
    for (const b of merged) lines.push(`${describeBranch(b)} — ${t.lastCommitLine(b.lastCommitDate, b.lastCommitSummary)}`)
  }
  lines.push('', t.protectedLine(report.protectedNames.join(', ')))
  return lines.join('\n')
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase()
}

// Turns whatever the model called the file into a path that actually exists in
// the commit, so `git show -- <path>` can't come back silently empty.
async function resolveCommitPath(repoPath: string, hash: string, requested: string): Promise<string> {
  const files = await window.assistantApi.git.commitFiles(hash, repoPath)
  const paths = files.map((f) => f.path)
  const wanted = normalizePath(requested)

  const exact = paths.find((p) => normalizePath(p) === wanted)
  if (exact) return exact

  // Suffix match on a path boundary: "Tags/Util_NFe_IDE.cs" and
  // "Util_NFe_IDE.cs" both resolve, but "IDE.cs" doesn't match half a name.
  const suffix = paths.filter((p) => normalizePath(p).endsWith(`/${wanted}`))
  if (suffix.length === 1) return suffix[0]
  if (suffix.length > 1) {
    throw new Error(getT().tools.ambiguousPath(requested, formatFileList(suffix)))
  }

  throw new Error(getT().tools.notInCommit(requested, paths.length, formatFileList(paths, 60)))
}

// Which files of the commit are NOT fully present in the slice we sent. The
// last header in the slice counts as missing too: its hunks were cut mid-file.
async function listFilesBeyondTruncation(repoPath: string, hash: string, sentPatch: string): Promise<string[]> {
  const files = await window.assistantApi.git.commitFiles(hash, repoPath)
  const complete = new Set<string>()
  const headerRegex = /^diff --git a\/(.+?) b\//gm
  const headers: string[] = []
  let match: RegExpExecArray | null
  while ((match = headerRegex.exec(sentPatch)) !== null) headers.push(match[1])
  for (const h of headers.slice(0, -1)) complete.add(h)

  return files.map((f) => f.path).filter((p) => !complete.has(p))
}

const TAG_NAME = /^[\w][\w.\-/]*$/

function isValidTagName(name: string): boolean {
  return TAG_NAME.test(name) && !name.includes('..') && !name.endsWith('.') && !name.endsWith('/') && !name.endsWith('.lock')
}

function describeRebaseProblem(problem: RebasePlanProblem): string {
  const p = getT().graphTools.rebaseProblem
  switch (problem.kind) {
    case 'unknown':
      return p.unknown(problem.hash)
    case 'ambiguous':
      return p.ambiguous(problem.hash)
    case 'duplicate':
      return p.duplicate(problem.hash)
    case 'missing':
      return p.missing(problem.hashes.map((h) => h.slice(0, 7)).join(', '))
    case 'squashFirst':
      return p.squashFirst
    case 'nothingKept':
      return p.nothingKept
    case 'emptyMessage':
      return p.emptyMessage(problem.hash)
  }
}

/** The release range: explicit, or from the newest tag below `to` (skipping a tag on `to` itself). */
async function resolveReleaseRange(repoPath: string, fromRef: string | undefined, toRef: string): Promise<{ from: string | null; to: string }> {
  if (fromRef) return { from: fromRef, to: toRef }
  const latest = await window.assistantApi.git.latestTag(repoPath, toRef)
  if (!latest) return { from: null, to: toRef }
  const [tagCommit, toCommit] = await Promise.all([
    window.assistantApi.git.commitDetails(repoPath, latest),
    window.assistantApi.git.commitDetails(repoPath, toRef)
  ])
  if (tagCommit && toCommit && tagCommit.hash === toCommit.hash) {
    return { from: await window.assistantApi.git.latestTag(repoPath, toRef, true), to: toRef }
  }
  return { from: latest, to: toRef }
}

// The Messages screen's own store. Imported on first use: loading it reads
// localStorage, which nothing else in the tools needs.
const inboxModule = (): Promise<typeof import('../../store/inboxStore')> => import('../../store/inboxStore')

/** The inbox as the Messages screen has it, loaded if nothing has opened that screen yet. */
async function loadedInbox(): Promise<InboxState> {
  const { useInboxStore } = await inboxModule()
  if (useInboxStore.getState().checkedAt === null) await useInboxStore.getState().refresh()
  return useInboxStore.getState()
}

type PrLineFields = Pick<PullRequest, 'number' | 'title' | 'state' | 'merged' | 'draft' | 'authorLogin' | 'createdAt'>

/** "#12 [merged] Title — @login, 2026-12-15", plus whatever the caller adds. */
function prLine(pr: PrLineFields, extra?: string): string {
  const state = pr.merged ? 'merged' : pr.draft ? 'draft' : pr.state
  return `#${pr.number} [${state}] ${pr.title} — @${pr.authorLogin}, ${pr.createdAt.slice(0, 10)}${extra ? ` ${extra}` : ''}`
}

/** "a, b, c, +4": the first few of a list and how many more. */
function more(items: string[], shown: number): string {
  const rest = items.length - shown
  return [...items.slice(0, shown), ...(rest > 0 ? [`+${rest}`] : [])].join(', ')
}

function messageIds(text: string | undefined): string[] {
  return (text ?? '')
    .split(/[\s,]+/)
    .map((id) => id.trim())
    .filter(Boolean)
}

function findInvitation(inbox: InboxState, id: string): ReceivedInvitation {
  const invitation = inbox.invitations.find((i) => String(i.id) === id.trim())
  if (!invitation) throw new Error(getT().tools.inviteUnknown(id))
  return invitation
}

async function requireCurrentRepo(): Promise<string> {
  const repoPath = useRepoStore.getState().currentRepoPath
  if (!repoPath) throw new Error(getT().tools.noRepoOpen)
  return repoPath
}

/** One list_branches line: `*` current, `+` checked out in another worktree (git's own markers). */
function branchLine(b: BranchInfo): string {
  const t = getT().tools
  if (b.isCurrent) return `* ${b.name}`
  if (!b.worktreePath) return `  ${b.name}`
  const folder = displayFolder(b.worktreePath)
  return `+ ${b.name} — ${b.worktreeMissing ? t.inGoneWorktree(folder) : t.inWorktree(folder)}`
}

/**
 * What clone_repository was given: "owner/name" (or a page URL) means GitHub;
 * any other clone URL is read the way the clone dialog reads it.
 */
function cloneSource(input: string): { url: string; owner: string; repo: string } {
  const text = input.trim()
  const t = getT().tools
  if (!text) throw new Error(t.paramRequired('url'))
  const github = parseForkTarget(text)
  if (github) {
    // A page URL (…/tree/main) or a shorthand becomes the clone URL; SSH stays as given.
    const ssh = /^(?:ssh:\/\/)?[\w.-]+@/i.test(text)
    return { url: ssh ? text : `https://github.com/${github.owner}/${github.name}.git`, owner: github.owner, repo: github.name }
  }
  const repo = repoNameFromCloneUrl(text)
  if (!repo) throw new Error(t.cloneUrlInvalid(text))
  return { url: text, owner: parseRemoteUrl(text)?.owner ?? '', repo }
}

/** The repositories in the app whose origin is this clone URL, on any protocol. */
async function clonesOf(url: string, repoPaths: string[]): Promise<string[]> {
  const key = (raw: string | null): string | null => {
    const remote = raw ? parseRemoteUrl(raw) : null
    return remote ? `${remote.host}/${remote.owner}/${remote.name.replace(/\.git$/i, '')}`.toLowerCase() : null
  }
  const wanted = key(url)
  if (!wanted) return []
  const origins = await Promise.all(repoPaths.map((path) => window.assistantApi.git.remoteUrl(path).catch(() => null)))
  return repoPaths.filter((_, i) => key(origins[i]) === wanted)
}

/**
 * Where a clone of owner/repo lands, every check made before the card so what
 * is approved is what will run. `copiedAt` names other clones of the same
 * repository: allowed (a second copy can be on purpose), but the card says so.
 */
async function cloneDestination(url: string, owner: string, repo: string, folder: string | undefined): Promise<{ destination: string; copiedAt: string | null }> {
  const t = getT().tools
  const settings = useAppSettingsStore.getState().settings ?? DEFAULT_APP_SETTINGS
  const { recentRepos } = useRepoStore.getState()
  const known = collectCloneBaseFolders(settings.cloneBaseFolders, settings.lastCloneBaseFolder, recentRepos.map((r) => r.path))
  // The same base folder the clone dialog offers first.
  const base = folder?.trim() || known[0]
  if (!base) throw new Error(t.cloneNoFolder)
  // A relative folder would land wherever the app happens to be running.
  if (!isAbsoluteLocalPath(base)) throw new Error(t.cloneFolderNotAbsolute)
  // Looking at \\server\share makes Windows connect to that server, and offer it the user's
  // credentials, before anyone approved a thing: only where the user already keeps clones.
  if (/^[\\/]{2}/.test(base) && !known.some((k) => pathKey(k) === pathKey(base) || isInsidePath(k, base))) {
    throw new Error(t.cloneFolderNetwork(base))
  }
  if (!(await window.assistantApi.fs.pathExists(base))) throw new Error(t.cloneBaseMissing(displayFolder(base)))
  const destination = placementPath({ base, owner, repo, byOwner: settings.cloneOrganizeByOwner })
  const shown = displayFolder(destination)
  if (recentRepos.some((r) => pathKey(r.path) === pathKey(destination))) throw new Error(t.cloneAlreadyThere(shown))
  if (await window.assistantApi.fs.pathExists(joinPath(destination, '.git'))) throw new Error(t.cloneDestinationIsRepo(shown))
  if (await window.assistantApi.fs.pathExists(destination)) throw new Error(t.cloneDestinationExists(shown))
  const copies = await clonesOf(url, recentRepos.map((r) => r.path))
  return { destination, copiedAt: copies.length > 0 ? copies.map(displayFolder).join(', ') : null }
}

/** After a pull (a conflicted one too): the screens of the open repository, when it was among them. */
async function refreshIfOpen(pulled: string[]): Promise<void> {
  const { currentRepoPath, refreshStatus, refreshBranches, refreshLog } = useRepoStore.getState()
  if (!currentRepoPath || !pulled.some((path) => pathKey(path) === pathKey(currentRepoPath))) return
  await Promise.all([refreshStatus(), refreshBranches(), refreshLog()])
}

/** The open repository's people as the Colaboradores screen has them, refused unless the account administers it. */
async function administeredCollaborators(): Promise<RepositoryCollaborators> {
  // Read now, not an older copy: someone added since would be quietly demoted by the default role.
  const fresh = await useCollaboratorStore.getState().load()
  const { data, loadError } = useCollaboratorStore.getState()
  if (!fresh || !data) throw new Error(getT().tools.collabListStale(loadError ?? usePullRequestStore.getState().error ?? getT().tools.noGithubRemote))
  if (!data.canAdminister) throw new Error(getT().collaborators.readOnly)
  return data
}

/** Refuses, with the exact reason, a person whose access this repository can't change (the Colaboradores screen's rule). */
function assertManageable(person: RepositoryCollaborator, data: RepositoryCollaborators): void {
  const viewer = usePullRequestStore.getState().user?.login ?? ''
  const lock = collaboratorLock(person, { canAdminister: data.canAdminister, owner: data.ownerLogin, viewer })
  if (lock === 'notAdmin') throw new Error(getT().collaborators.readOnly)
  if (lock) throw new Error(getT().tools.collabLocked[lock](person.login))
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Lines prefixed with their number ("12 | text"), the way the model reads files. */
function numberLines(lines: string[], first = 1): string {
  const width = String(first + lines.length - 1).length
  return lines.map((line, i) => `${String(first + i).padStart(width)} | ${line}`).join('\n')
}

/** The app would ask the user before leaving the editor, with the model waiting: it asks instead. */
function refuseOverUnsavedWorkflow(): void {
  if (useWorkflowDraftStore.getState().draft?.dirty) throw new Error(getT().tools.unsavedWorkflow)
}

/** The workflow open in the Actions editor; refuses when none is. */
function requireWorkflowDraft(): WorkflowDraft {
  const draft = useWorkflowDraftStore.getState().draft
  if (!draft) throw new Error(getT().tools.workflowDraftClosed)
  return draft
}

async function describeWorkflowCheck(text: string): Promise<string> {
  const t = getT().tools
  const check = await window.assistantApi.github.checkWorkflowFile(text)
  return check.ok ? t.workflowDraftValid : t.workflowDraftInvalid(check.line ? t.workflowDraftLine(check.line) : '', check.message)
}

/** Logins compare without case, as GitHub does. */
function sameLogin(a: string | null | undefined, b: string): boolean {
  return a?.toLowerCase() === b.toLowerCase()
}

/** The login a tool was given, or the reason it isn't one. */
function requireLogin(input: string | undefined): string {
  const login = normalizeGitHubUsername(input ?? '')
  if (!login) throw new Error(getT().collaborators.invalidUsername)
  return login
}

/**
 * A collaborator write's own outcome as the tool's result, or its error. `approvedRemote` is the repository
 * on the card: the write goes to the one open when it starts, checked here right before. `refusal` is why a
 * write that never started was refused, for the one that keeps a reason (add's form field).
 */
async function collaboratorWrite(
  approvedRemote: string | undefined,
  write: () => Promise<WriteOutcome>,
  refusal: () => string | null = () => null
): Promise<string> {
  requireApprovedRemote(approvedRemote)
  const outcome = await write()
  if (!outcome) throw new Error(refusal() ?? getT().tools.collabNotStarted)
  if ('failed' in outcome) throw new Error(outcome.failed)
  return outcome.done
}

/** read_issue shows the newest comments of a long conversation, and only those are read. */
const SHOWN_ISSUE_COMMENTS = 30

function issueNumberArg(raw: string | undefined): number {
  const number = Number(raw)
  if (!Number.isInteger(number) || number <= 0) throw new Error(getT().tools.paramRequired('issue_number'))
  return number
}

function listArg(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((item) => item.trim()).filter(Boolean)
}

/** "#12 [open] Title — @login, 2026-12-15 [bug, ui]" */
function issueLine(issue: Issue): string {
  const t = getT().tools
  const labels = issue.labels.length > 0 ? ` [${issue.labels.join(', ')}]` : ''
  const assignees = issue.assignees.length > 0 ? ` → ${issue.assignees.map((a) => `@${a}`).join(', ')}` : ''
  return `#${issue.number} [${issue.state}] ${issue.title} — @${issue.authorLogin}, ${issue.createdAt.slice(0, 10)}${labels}${assignees}${issue.comments > 0 ? ` (${t.issueComments(issue.comments)})` : ''}`
}

/** The worktree open_worktree means: by branch (any case) or by folder. */
function findWorktree(worktrees: WorktreeInfo[], branch: string | undefined, path: string | undefined): WorktreeInfo | undefined {
  if (path) return worktrees.find((w) => pathKey(w.path) === pathKey(path))
  if (!branch) return undefined
  return (
    worktrees.find((w) => w.branch === branch) ??
    worktrees.find((w) => w.branch?.toLowerCase() === branch.toLowerCase())
  )
}

// Returns the addressing the GitHub IPC calls need. There is no token here on
// purpose: main resolves it from the host on every call.
function requireGitHubRemote(): { host: string; owner: string; repo: string } {
  const pr = usePullRequestStore.getState()
  if (!pr.remote || !pr.user) {
    throw new Error(getT().tools.noGithubRemote)
  }
  return { host: pr.remote.host, owner: pr.remote.owner, repo: pr.remote.repo }
}

function remoteKey(remote: { host: string; owner: string; repo: string }): string {
  return `${remote.host}/${remote.owner}/${remote.repo}`
}

/** Refuses when the GitHub repository open now is not `approved` (a remoteKey), the one shown on the card. */
function requireApprovedRemote(approved: string | undefined): void {
  const { remote } = usePullRequestStore.getState()
  if (!approved || !remote || remoteKey(remote).toLowerCase() !== approved.toLowerCase()) {
    throw new Error(getT().tools.collabRemoteChanged(approved ?? ''))
  }
}

// ---------------------------------------------------------------------------
// Prepare (async, read-only) — mirrors AiToolService's Prepare*Async methods:
// live git/GitHub reads to enrich the approval card are fine here; anything
// that mutates the repo or a remote must wait for executeToolCall.
// ---------------------------------------------------------------------------

export async function prepareToolCall(call: ToolCallRequest): Promise<ToolPrepareResult> {
  assertAllowedByRules(call.name)
  const result = await prepareToolCallInner(call)
  return {
    preview: { ...result.preview, severity: result.preview.severity ?? toolSeverity(call.name) },
    resolvedArgs: result.resolvedArgs
  }
}

async function prepareToolCallInner(call: ToolCallRequest): Promise<ToolPrepareResult> {
  const a = call.arguments
  const t = getT().tools
  const yesNo = (value: boolean): string => (value ? t.yes : t.no)

  switch (call.name) {
    case 'create_branch': {
      const branchName = a.branch_name
      if (!branchName) throw new Error(t.paramRequired('branch_name'))
      // Same rules the "Nova branch" dialog applies, so a bad name the model
      // proposes is refused here — not after the user already approved it.
      const invalid = validateBranchName(branchName, useRepoStore.getState().branches.map((b) => b.name))
      if (invalid) throw new Error(t.invalidBranchName(branchName, invalid))
      const checkout = a.checkout !== 'false'
      return {
        preview: {
          headline: t.createBranchHeadline(branchName),
          fields: [
            { label: t.fromLabel, value: a.from_branch || t.currentHead },
            { label: t.switchToIt, value: yesNo(checkout) }
          ]
        },
        resolvedArgs: a
      }
    }

    case 'create_pull_request': {
      const { title, body, base_branch: baseBranch } = a
      if (!title) throw new Error(t.paramRequired('title'))
      if (!baseBranch) throw new Error(t.paramRequired('base_branch'))
      // Read live from disk rather than the cached repo store — the cache can
      // be stale right after a branch switch, which previously let a PR go
      // out with an empty/wrong head branch.
      const repoPath = await requireCurrentRepo()
      const liveStatus = await window.assistantApi.git.status(repoPath)
      const head = liveStatus.branch
      if (!head) throw new Error(t.noCurrentBranch)
      if (head.toLowerCase() === baseBranch.toLowerCase()) {
        throw new Error(t.sameAsBase)
      }
      // GitHub can't open a PR from a branch it doesn't have — catch this
      // locally with a clear message instead of surfacing GitHub's opaque
      // "Validation Failed" once the request is already in flight.
      if (liveStatus.entries.length > 0) {
        throw new Error(t.uncommittedBeforePr)
      }
      if (!liveStatus.upstream || liveStatus.ahead > 0) {
        throw new Error(t.unpublishedBeforePr)
      }
      const { owner, repo: repoName } = requireGitHubRemote()

      return {
        preview: {
          headline: t.createPrHeadline(title),
          fields: [
            { label: t.from, value: head },
            { label: t.to, value: baseBranch },
            { label: t.fieldRemote, value: `${owner}/${repoName}` },
            { label: t.draft, value: yesNo(a.draft === 'true') },
            { label: t.description, value: body || t.emptyValue }
          ]
        },
        resolvedArgs: { ...a, head_branch: head }
      }
    }

    case 'list_pull_requests': {
      const state = prStateArg(a.state)
      const { owner, repo } = requireGitHubRemote()
      return {
        preview: {
          headline: t.listPrsHeadline,
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: t.state, value: state },
            { label: t.sourceBranch, value: a.head_branch || t.allBranches }
          ]
        },
        resolvedArgs: a
      }
    }

    case 'read_pull_request': {
      const number = Number(a.pull_request_number)
      if (!number) throw new Error(t.paramRequired('pull_request_number'))
      const { owner, repo } = requireGitHubRemote()
      return {
        preview: {
          headline: t.readPrHeadline(number),
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: t.includeFiles, value: yesNo(a.include_files !== 'false') },
            { label: t.includeDiffs, value: yesNo(a.include_diffs === 'true') },
            { label: t.includeComments, value: yesNo(a.include_comments !== 'false') }
          ]
        },
        resolvedArgs: a
      }
    }

    case 'check_pull_request_status': {
      const number = Number(a.pull_request_number)
      if (!number) throw new Error(t.paramRequired('pull_request_number'))
      const { owner, repo } = requireGitHubRemote()
      return {
        preview: { headline: t.prStatusHeadline(number), fields: [{ label: t.fieldRemote, value: `${owner}/${repo}` }] },
        resolvedArgs: a
      }
    }

    case 'read_commit': {
      const ref = a.ref || 'HEAD'
      const repoPath = await requireCurrentRepo()
      const details = await window.assistantApi.git.commitDetails(repoPath, ref)
      if (!details) throw new Error(t.commitNotFound(ref))

      // Resolve the file filter here so the approval card shows the real path
      // and execute never has to guess: models name the file the user typed
      // ("Util_NFe_IDE.cs"), not its full path inside the repo.
      const path = a.path ? await resolveCommitPath(repoPath, details.hash, a.path) : undefined

      return {
        preview: {
          headline: t.readCommitHeadline(details.shortHash),
          fields: [
            { label: 'Commit', value: `${details.shortHash} — ${details.summary}` },
            { label: t.author, value: `${details.authorName} <${details.authorEmail}>` },
            { label: t.date, value: details.date },
            ...(path ? [{ label: t.file, value: path }] : []),
            { label: t.includeFiles, value: yesNo(a.include_files !== 'false') },
            { label: t.includeDiff, value: yesNo(a.include_diff === 'true') }
          ]
        },
        // Fix the resolved hash so execute doesn't re-interpret "HEAD" after
        // further tool calls or user actions may have moved it.
        resolvedArgs: path ? { ...a, ref: details.hash, path } : { ...a, ref: details.hash }
      }
    }

    case 'list_commits':
      return {
        preview: { headline: t.listCommitsHeadline(a.limit || '20'), fields: [] },
        resolvedArgs: a
      }

    case 'merge_pull_request': {
      const number = Number(a.pull_request_number)
      if (!number) throw new Error(t.paramRequired('pull_request_number'))
      const mergeMethod = a.merge_method || 'merge'
      if (!['merge', 'squash', 'rebase'].includes(mergeMethod)) throw new Error(t.mergeMethodInvalid(mergeMethod))
      const { host, owner, repo } = requireGitHubRemote()
      const pr = await window.assistantApi.github.getPullRequest(host, owner, repo, number)
      const status = pr.draft ? 'draft' : pr.state

      // Refuse what GitHub would refuse, instead of letting the user approve a
      // merge that comes back as an API error.
      if (pr.merged) throw new Error(t.prAlreadyMerged(number))
      if (pr.state === 'closed') throw new Error(t.prClosedCannotMerge(number))
      // Merging the PR lands commits on its base branch.
      assertBranchAllowed(pr.baseRef)

      const mergeability =
        pr.mergeable === true
          ? `${t.yes}${pr.mergeableState ? ` (${pr.mergeableState})` : ''}`
          : pr.mergeable === false
            ? `${t.no}${pr.mergeableState ? ` (${pr.mergeableState})` : ''}`
            : t.notComputed

      let warning = t.remoteWarning
      if (pr.draft) {
        warning = t.draftWarning(number, warning)
      } else if (pr.mergeable === false) {
        warning =
          pr.mergeableState === 'dirty'
            ? t.conflictWarning(pr.headRef, pr.baseRef, warning)
            : t.notMergeableWarning(pr.mergeableState ?? t.unknownReason, warning)
      } else if (pr.mergeable === null) {
        warning = t.pendingMergeableWarning(warning)
      }

      return {
        preview: {
          headline: t.mergePrHeadline(number),
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: 'PR', value: `#${pr.number} [${status}] ${pr.title}` },
            { label: t.sourceTarget, value: `${pr.headRef} -> ${pr.baseRef}` },
            { label: t.mergeable, value: mergeability },
            { label: t.method, value: mergeMethod },
            { label: t.fieldCommitTitle, value: a.commit_title || t.githubDefault },
            { label: t.fieldCommitMessage, value: a.commit_message || t.githubDefault }
          ],
          warning
        },
        // The head shown here: anything pushed to the PR after the card
        // appeared makes GitHub refuse the merge instead of landing unseen.
        // GitHub checks no base, so that one is compared before merging.
        resolvedArgs: { ...a, merge_method: mergeMethod, head_sha: pr.headSha, base_ref: pr.baseRef }
      }
    }

    case 'review_pull_request': {
      const number = Number(a.pull_request_number)
      if (!number) throw new Error(t.paramRequired('pull_request_number'))
      const event = a.event as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT' | undefined
      if (!event || !['APPROVE', 'REQUEST_CHANGES', 'COMMENT'].includes(event)) {
        throw new Error(t.eventInvalid)
      }
      const body = a.body?.trim() ?? ''
      if (event !== 'APPROVE' && !body) {
        throw new Error(t.reviewNeedsBody(event))
      }

      const { host, owner, repo } = requireGitHubRemote()
      const pr = await window.assistantApi.github.getPullRequest(host, owner, repo, number)
      if (pr.state === 'closed') throw new Error(t.prClosedNoReviews(number))

      // GitHub rejects self-approval with a 422; say so here rather than after
      // the user approves the action.
      const me = usePullRequestStore.getState().user?.login
      if (event === 'APPROVE' && me && me.toLowerCase() === pr.authorLogin.toLowerCase()) {
        throw new Error(t.cannotSelfApprove(number))
      }

      const eventLabel = event === 'APPROVE' ? t.approve : event === 'REQUEST_CHANGES' ? t.requestChanges : t.comment
      return {
        preview: {
          headline: `${eventLabel} — PR #${number}`,
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: 'PR', value: `#${pr.number} ${pr.title}` },
            { label: t.author, value: pr.authorLogin },
            { label: t.reviewType, value: event },
            { label: t.text, value: body || t.noText }
          ],
          warning: event === 'APPROVE' ? t.approvalPublic : t.reviewPublic
        },
        resolvedArgs: { ...a, body, commit_id: pr.headSha }
      }
    }

    case 'comment_pull_request': {
      const number = Number(a.pull_request_number)
      if (!number) throw new Error(t.paramRequired('pull_request_number'))
      const body = a.body?.trim()
      if (!body) throw new Error(t.paramRequired('body'))

      const { host, owner, repo } = requireGitHubRemote()
      const pr = await window.assistantApi.github.getPullRequest(host, owner, repo, number)
      return {
        preview: {
          headline: t.commentPrHeadline(number),
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: 'PR', value: `#${pr.number} ${pr.title}` },
            { label: t.commentLabel, value: body }
          ],
          warning: t.commentPublic
        },
        resolvedArgs: { ...a, body }
      }
    }

    case 'set_pull_request_state': {
      const number = Number(a.pull_request_number)
      if (!number) throw new Error(t.paramRequired('pull_request_number'))
      const state = a.state as 'open' | 'closed' | undefined
      if (state !== 'open' && state !== 'closed') {
        throw new Error(t.stateInvalid)
      }

      const { host, owner, repo } = requireGitHubRemote()
      const pr = await window.assistantApi.github.getPullRequest(host, owner, repo, number)
      if (pr.merged) throw new Error(t.prMergedCannotChange(number))
      if (pr.state === state) throw new Error(t.prAlreadyInState(number, state === 'open'))

      return {
        preview: {
          headline: state === 'closed' ? t.closePrHeadline(number) : t.reopenPrHeadline(number),
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: 'PR', value: `#${pr.number} ${pr.title}` },
            { label: t.sourceTarget, value: `${pr.headRef} -> ${pr.baseRef}` }
          ],
          warning: state === 'closed' ? t.closeWarning : undefined
        },
        resolvedArgs: a
      }
    }

    case 'merge_branch': {
      const source = a.source_branch
      if (!source) throw new Error(t.paramRequired('source_branch'))
      const repoPath = await requireCurrentRepo()
      await assertNoOperation(repoPath)
      const status = await window.assistantApi.git.status(repoPath)
      const current = status.branch ?? '?'

      // Conditions git would reject anyway — better to say so before the user
      // approves than to have the tool come back with a raw git error.
      if (status.entries.some(isConflicted)) {
        throw new Error(t.mergeInProgressConflicts)
      }
      if (source === current) throw new Error(t.alreadyCurrent(source))

      const branches = await window.assistantApi.git.branches(repoPath)
      if (!branches.some((b) => b.name === source)) {
        throw new Error(t.branchMissing(source, branches.map((b) => b.name).join(', ')))
      }

      const localChanges = status.entries.length
      // What the merge actually brings: the source's commits the target lacks.
      const incoming = await window.assistantApi.git.commitRange(repoPath, source, 'HEAD', 8).catch(() => null)
      return {
        preview: {
          headline: t.mergeBranchHeadline(source, current),
          fields: [
            { label: t.targetBranch, value: current },
            { label: t.sourceBranch, value: source },
            { label: t.localChanges, value: localChanges === 0 ? t.none : t.fileCount(localChanges) }
          ],
          warning: localChanges > 0 ? t.mergeDirtyWarning(localChanges) : t.mergeConflictWarning,
          ...(incoming ? { visual: { kind: 'flow' as const, source, target: current, commits: incoming.commits, total: incoming.total } } : {})
        },
        resolvedArgs: { ...a, expected_branch: current }
      }
    }

    case 'merge_abort': {
      const repoPath = await requireCurrentRepo()
      const status = await window.assistantApi.git.status(repoPath)
      const operation = status.operation ?? null
      const conflicted = status.entries.filter(isConflicted).map((e) => e.path)
      // Conflicts with nothing in progress come from a stash that was applied.
      if (!operation) throw new Error(conflicted.length > 0 ? t.stashConflictNoAbort : t.noOperationToAbort)
      return {
        preview: {
          headline: t.abortHeadline(operation),
          fields: [
            { label: t.fieldBranch, value: status.branch ?? '?' },
            ...(conflicted.length > 0 ? [{ label: t.conflictedFiles(conflicted.length), value: formatFileList(conflicted) }] : [])
          ],
          warning: t.abortWarning(operation)
        },
        resolvedArgs: { operation }
      }
    }

    case 'continue_operation': {
      const repoPath = await requireCurrentRepo()
      const status = await window.assistantApi.git.status(repoPath)
      const operation = status.operation ?? null
      if (operation === null || operation === 'merge') throw new Error(t.nothingToContinue)
      const conflicted = status.entries.filter(isConflicted).map((e) => e.path)
      if (conflicted.length > 0) throw new Error(t.continueUnresolved(conflicted.join(', ')))
      const skip = a.skip === 'true'
      return {
        preview: skip
          ? { headline: t.skipHeadline(operation), fields: [], warning: t.skipWarning }
          : { headline: t.continueHeadline(operation), fields: [], warning: t.continueWarning(operation) },
        resolvedArgs: { operation, skip: String(skip) }
      }
    }

    case 'commit': {
      const repoPath = await requireCurrentRepo()
      const status = await window.assistantApi.git.status(repoPath)
      if (status.entries.some(isConflicted)) {
        throw new Error(t.unresolvedConflicts)
      }
      const operation = await window.assistantApi.git.operationInProgress(repoPath)
      if (operation && operation !== 'merge') throw new Error(t.commitDuringOperation(operation))
      // Before the approval card, so the model hears it and can offer
      // create_branch instead of the user approving a commit that cannot land.
      const block = await directPushBlock(status)
      if (block) {
        const { branch, rules } = block
        throw new Error(getT().stores.protectedBranchBlocked(branch, rules.requiresPullRequest, (rules.requiredChecks ?? []).join(', ')))
      }

      const staged: StatusEntry[] = []
      const unstaged: StatusEntry[] = []
      for (const entry of status.entries) {
        if (entry.index !== ' ' && entry.index !== '?') staged.push(entry)
        else unstaged.push(entry)
      }

      const autoStage = staged.length === 0
      const filesToShow = autoStage ? unstaged : staged
      // What approving commits, read from git: branch, HEAD and the exact tree,
      // the listed files staged. Main rebuilds it at approval and refuses unless
      // it is identical. Status read again: the list on the card is that tree's.
      const target = await window.assistantApi.git.commitTarget(repoPath, autoStage ? filesToShow.map((f) => f.path) : [])
      if (!sameRepoStatus(status, await window.assistantApi.git.status(repoPath))) throw new Error(getT().main.git.commitTargetChanged)
      const approved = {
        paths: JSON.stringify(target.paths),
        expected_branch: target.branch,
        expected_head: target.head,
        expected_tree: target.tree
      }
      const appSettingsForPush = useAppSettingsStore.getState().settings ?? DEFAULT_APP_SETTINGS
      // The commit-and-push setting makes the commit push too: the card says so.
      const pushNote = appSettingsForPush.commitAndPush ? t.commitAlsoPushes(status.branch ?? '?') : undefined
      if (filesToShow.length === 0) {
        // Every conflict resolved by keeping the current branch's side leaves
        // nothing to stage, yet the merge still needs its commit. git has the
        // message ready ("Merge branch …"); an empty summary makes it use it.
        if (!status.mergeInProgress) throw new Error(t.nothingToCommit)
        return {
          preview: {
            headline: t.concludeMergeHeadline,
            fields: [
              { label: t.fieldBranch, value: status.branch ?? '?' },
              { label: t.messageSummary, value: t.gitMergeMessage }
            ],
            warning: pushNote
          },
          resolvedArgs: { summary: '', description: '', ...approved }
        }
      }

      // Also before the approval card. Auto-stage scans what it is about to
      // add, untracked files included. Block: the model hears why and can
      // offer ignore_files; warn: the card says it and approving it is the
      // user's answer. Main re-checks block mode on the commit itself.
      const security = getT().security
      const appSettings = useAppSettingsStore.getState().settings ?? DEFAULT_APP_SETTINGS
      let sensitiveWarning: string | undefined
      if (appSettings.sensitiveCheck && !status.mergeInProgress) {
        const { findings, truncated } = await window.assistantApi.git.scanSensitive(repoPath, autoStage ? 'all' : 'staged')
        if (findings.length > 0) {
          const list = describeFindings(findings, security)
          if (appSettings.sensitiveCheckMode === 'block') throw new SensitiveBlockedError(security.aiBlocked(list), findings)
          sensitiveWarning = security.aiWarning(list)
        }
        if (truncated) sensitiveWarning = [sensitiveWarning, security.scanPartial].filter(Boolean).join(' ')
      }

      const { settings, apiKey } = await getActiveAiConfig()

      const diff = autoStage ? await window.assistantApi.git.diffUnstagedAll(repoPath) : await window.assistantApi.git.diffStagedAll(repoPath)
      const statusText = changedFilesText(filesToShow)
      const suggestion = await generateCommitMessage(settings, apiKey, status.branch ?? '?', statusText, diff)
      if (!suggestion.summary) throw new Error(t.aiNoCommitMessage)

      const filesLabel = autoStage ? t.filesToStage(filesToShow.length) : t.stagedFiles(filesToShow.length)

      return {
        preview: {
          headline: autoStage ? t.stageCommitHeadline : t.commitStagedHeadline,
          fields: [
            { label: t.fieldBranch, value: status.branch ?? '?' },
            { label: filesLabel, value: formatFileList(filesToShow.map((f) => f.path)) },
            { label: t.messageSummary, value: suggestion.summary },
            { label: t.description, value: suggestion.description || t.emptyFeminine }
          ],
          warning: [sensitiveWarning, autoStage ? t.autoStageWarning : undefined, pushNote].filter(Boolean).join(' ') || undefined
        },
        // Exactly the files the card lists, with the content they had: a file
        // that shows up or changes while the card waits makes main refuse.
        resolvedArgs: { summary: suggestion.summary, description: suggestion.description, ...approved }
      }
    }

    case 'undo_last_commit': {
      const repoPath = await requireCurrentRepo()
      await assertNoOperation(repoPath)
      const status = await window.assistantApi.git.status(repoPath)
      if (status.mergeInProgress || status.entries.some(isConflicted)) {
        throw new Error(t.mergeInProgressUndo)
      }
      const [last] = await window.assistantApi.git.log(repoPath, 1)
      if (!last) throw new Error(t.noCommitsYet)
      // Already on a remote (tracked or not): undoing it would need a force push,
      // and there is deliberately no force-push tool — refuse instead of
      // stranding the user. Execute re-checks this in the main process.
      if (await window.assistantApi.git.isCommitPublished(repoPath, last.hash)) {
        throw new Error(t.commitPublished(status.upstream ?? null))
      }
      const files = await window.assistantApi.git.commitFiles(last.hash, repoPath)

      return {
        preview: {
          headline: t.undoHeadline(last.shortHash),
          fields: [
            { label: t.fieldBranch, value: status.branch ?? '?' },
            { label: 'Commit', value: `${last.shortHash} — ${last.summary}` },
            { label: t.commitFiles(files.length), value: formatFileList(files.map((f) => f.path)) },
            { label: t.command, value: formatCommands(['git reset --soft HEAD~1']) }
          ],
          warning: t.undoWarning
        },
        resolvedArgs: { hash: last.hash }
      }
    }

    case 'ignore_files': {
      const repoPath = await requireCurrentRepo()
      const requested = parsePathList(a.paths ?? '')
      if (requested.length === 0) throw new Error(t.paramRequired('paths'))

      const status = await window.assistantApi.git.status(repoPath)
      const untracked = new Set(status.entries.filter((e) => e.index === '?').map((e) => e.path))

      // ls-files expands folders to their files, which is what `git rm --cached`
      // needs (it refuses a directory without -r). Literal: these are paths, and
      // as a glob "file[1].txt" would also untrack file1.txt.
      const toUntrack: string[] = []
      for (const path of requested) {
        const matches = await window.assistantApi.git.listFiles(repoPath, path, true)
        // No match and not ignored = the file is gone (deleted, or its commit was
        // just undone): the .gitignore entry alone still keeps it from coming back.
        if (matches.length === 0 && (await window.assistantApi.git.isPathIgnored(repoPath, path))) {
          throw new Error(t.alreadyIgnored(path))
        }
        toUntrack.push(...matches.filter((m) => !untracked.has(m)))
      }
      const distinctUntrack = [...new Set(toUntrack)]

      return {
        preview: {
          headline: t.ignoreHeadline,
          fields: [
            { label: t.addToGitignore, value: formatFileList(requested) },
            {
              label: t.untrackCount(distinctUntrack.length),
              value: distinctUntrack.length > 0 ? formatFileList(distinctUntrack) : t.untrackNone
            },
            {
              label: t.commands,
              value: formatCommands([
                ...requested.map((p) => `echo ${p} >> .gitignore`),
                ...(distinctUntrack.length > 0 ? [`git rm --cached -f -- ${distinctUntrack.map(quoteArg).join(' ')}`] : []),
                'git add .gitignore'
              ])
            }
          ],
          warning: t.ignoreWarning
        },
        resolvedArgs: { patterns: requested.join('\n'), untrack: distinctUntrack.join('\n') }
      }
    }

    case 'fix_case_collision': {
      const repoPath = await requireCurrentRepo()
      const requested = (a.keep_path ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
      if (!requested) throw new Error(t.paramRequired('keep_path'))
      const collisions = (await window.assistantApi.git.status(repoPath)).caseCollisions ?? []
      if (collisions.length === 0) throw new Error(t.caseNone)
      const describeAll = collisions.map((c) => c.versions.map((v) => v.path).join(' | ')).join('; ')
      const collision = collisions.find((c) => c.versions.some((v) => v.path.toLowerCase() === requested.toLowerCase()))
      if (!collision) throw new Error(t.caseNotInCollision(requested, describeAll))
      const paths = collision.versions.map((v) => v.path)
      const keep = collision.versions.find((v) => v.path === requested)
      if (!keep) throw new Error(t.caseExactPath(requested, paths.join(', ')))

      const rawSource = (a.content_from ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
      const sourceOptions = [...paths, ...(collision.diskEdited ? ['disk'] : [])]
      let source: string
      if (!rawSource) source = defaultCaseChoice(collision).source
      else if (rawSource.toLowerCase() === 'disk') {
        // Without edits the disk holds one of the versions: the same as naming it.
        source = collision.diskEdited ? CASE_COLLISION_DISK_SOURCE : (collision.versions.find((v) => v.onDisk)?.path ?? '')
      } else source = paths.find((p) => p === rawSource) ?? ''
      if (!source) throw new Error(t.caseBadSource(rawSource, sourceOptions.join(', ')))

      const lines = getT().changes.caseLines
      const chosen = collision.versions.find((v) => v.path === source)
      const contentLabel = chosen ? t.caseContentVersion(chosen.path, lines(chosen.lines)) : t.caseContentDisk(lines(collision.diskLines))
      const removed = paths.filter((p) => p !== keep.path)
      const trashes = collision.diskEdited && source !== CASE_COLLISION_DISK_SOURCE
      return {
        preview: {
          headline: t.caseHeadline(keep.path),
          fields: [
            { label: t.caseKeep, value: keep.path },
            { label: t.caseContent, value: contentLabel },
            { label: t.caseRemoved, value: formatFileList(removed) },
            {
              label: t.commands,
              value: formatCommands([
                `git rm --cached -- ${removed.map(quoteArg).join(' ')}`,
                ...(chosen
                  ? [
                      `git update-index --cacheinfo ${chosen.mode},${chosen.blob.slice(0, 10)},${quoteArg(keep.path)}`,
                      `git checkout-index -f -- ${quoteArg(keep.path)}`
                    ]
                  : [`git add -- ${quoteArg(keep.path)}`])
              ])
            }
          ],
          warning: [trashes ? t.caseTrashWarning : undefined, t.caseWarning].filter(Boolean).join(' ')
        },
        resolvedArgs: { keep_path: keep.path, source, removed: removed.join('\n') }
      }
    }

    case 'resolve_conflict': {
      const repoPath = await requireCurrentRepo()
      const status = await window.assistantApi.git.status(repoPath)
      const conflicted = status.entries.filter(isConflicted)
      if (conflicted.length === 0) throw new Error(t.noConflicts)

      let path = a.path
      if (!path) {
        if (conflicted.length > 1) {
          throw new Error(t.specifyConflict(conflicted.length, conflicted.map((e) => e.path).join(', ')))
        }
        path = conflicted[0].path
      } else if (!conflicted.some((e) => e.path === path)) {
        throw new Error(t.notConflicted(path))
      }

      // A whole side instead of block by block: binary files, a side that deleted the file.
      const keep = a.keep === 'ours' || a.keep === 'theirs' ? a.keep : null
      if (keep) {
        const sides = await window.assistantApi.git.conflictSides(repoPath, path)
        const side = keep === 'ours' ? t.keepOurs : t.keepTheirs
        return {
          preview: {
            headline: t.keepHeadline(path),
            fields: [
              { label: t.file, value: path },
              { label: t.keepLabel, value: sides[keep] ? side : t.keepDeletion(side) }
            ],
            warning: t.keepWarning
          },
          resolvedArgs: { path, keep }
        }
      }

      // Missing on disk: the side that deleted it won (modify/delete), so only a whole side fits.
      const content = await readConflictedFile(repoPath, path)
      if (content === null) throw new Error(t.noTextMarkers(path))
      // Binary guard: readRepoFile always decodes as utf-8, so a real binary
      // file yields garbled text rather than throwing — NUL bytes are the
      // same heuristic git itself uses to call a file "binary".
      if (content.includes('\u0000')) {
        throw new Error(t.binaryConflict(path))
      }

      const parsed = parseConflictBlocks(content)
      const conflictBlocks = parsed.filter((b): b is ConflictBlock => b.type === 'conflict')
      if (conflictBlocks.length === 0) {
        // Both sides still have it and no markers are left: resolved by hand, staged as it is.
        const sides = await window.assistantApi.git.conflictSides(repoPath, path)
        if (!sides.ours || !sides.theirs) throw new Error(t.noTextMarkers(path))
        const { settings } = await getActiveAiConfig()
        return {
          preview: {
            headline: t.resolveHeadline(path),
            fields: [
              { label: t.file, value: path },
              { label: t.proposedContent, value: '```\n' + truncate(content, settings.maxDiffChars) + '\n```' }
            ],
            warning: t.resolveAsIsWarning
          },
          resolvedArgs: { path, resolved_content: content, original_content: content }
        }
      }
      if (withheldForAi(path, content) !== content) throw new Error(t.conflictSensitive(path))
      // The merge base tells the model which side actually changed each value.
      // Optional: without it (add/add, an older git) the proposal still works.
      const diff3 = await window.assistantApi.git.conflictDiff3(repoPath, path).catch(() => null)
      const blocks = diff3 ? attachBaseLines(parsed, diff3) : parsed

      const { settings, apiKey } = await getActiveAiConfig()
      const instructions = a.instructions?.trim() || undefined
      const suggestion = await generateConflictResolution(chatToolAiConfig(settings), apiKey, path, blocks, instructions)

      const choices = decisionsToChoices(suggestion.decisions.filter((d) => conflictBlocks.some((b) => b.id === d.id)))
      const resolvedContent = renderResolvedWithChoices(blocks, choices)

      const decisionLines = conflictBlocks.map((b) => {
        const d = suggestion.decisions.find((x) => x.id === b.id)
        const label =
          d?.choice === 'ours' ? b.oursLabel : d?.choice === 'theirs' ? b.theirsLabel : d?.choice === 'both' ? `${b.oursLabel} + ${b.theirsLabel}` : t.custom
        return `#${b.id}: ${label}`
      })

      const truncated = resolvedContent.length > settings.maxDiffChars
      const warning = t.resolveWarning + (truncated ? t.truncatedPreview : '')

      return {
        preview: {
          headline: t.resolveHeadline(path),
          fields: [
            { label: t.file, value: path },
            ...(instructions ? [{ label: t.instructionsLabel, value: instructions }] : []),
            { label: t.conflictBlocks(conflictBlocks.length), value: decisionLines.join('\n') },
            { label: t.aiSummary, value: suggestion.summary },
            { label: t.proposedContent, value: '```\n' + truncate(resolvedContent, settings.maxDiffChars) + '\n```' }
          ],
          warning,
          problems: suggestion.problems.map((p) =>
            p.kind === 'duplicateKeys'
              ? t.resolveDuplicateKeys(p.blockId, p.keys.join(', '))
              : p.kind === 'lostChange'
                ? t.resolveLostChange(p.blockId, p.sideLabel, p.lines.join('; '))
                : t.resolveInvalidJson
          )
        },
        resolvedArgs: { path, resolved_content: resolvedContent, original_content: content, summary: suggestion.summary }
      }
    }

    case 'check_incoming_commits': {
      const repoPath = await requireCurrentRepo()
      const status = await window.assistantApi.git.status(repoPath)
      return {
        preview: {
          headline: t.checkIncomingHeadline,
          fields: [
            { label: t.fieldBranch, value: status.branch ?? '?' },
            { label: t.operation, value: t.dryRunNote }
          ]
        },
        resolvedArgs: a
      }
    }

    case 'get_git_identity': {
      const repoPath = await requireCurrentRepo()
      const identity = await window.assistantApi.git.getIdentity(repoPath)
      return {
        preview: {
          headline: t.identityHeadline,
          fields: [
            { label: t.nameLocal, value: identity.local.name ?? t.notConfigured },
            { label: t.emailLocal, value: identity.local.email ?? t.notConfigured },
            { label: t.nameGlobal, value: identity.global.name ?? t.notConfigured },
            { label: t.emailGlobal, value: identity.global.email ?? t.notConfigured }
          ]
        },
        resolvedArgs: a
      }
    }

    case 'get_theme':
      return { preview: { headline: t.themeCurrentHeadline, fields: [] }, resolvedArgs: a }

    case 'read_workflow_draft':
      requireWorkflowDraft()
      return { preview: { headline: t.workflowDraftReadHeadline, fields: [] }, resolvedArgs: a }

    // Not in WRITE_TOOLS: it changes only the unsaved text on screen, which the
    // user sees, can undo, and alone can save.
    case 'edit_workflow_draft': {
      const draft = requireWorkflowDraft()
      const content = typeof a.content === 'string' ? a.content : ''
      if (!content.trim()) throw new Error(t.workflowDraftEmpty)
      return {
        preview: { headline: t.workflowDraftEditHeadline, fields: [{ label: t.workflowDraftFile, value: draft.path || t.workflowDraftNew }] },
        resolvedArgs: { content }
      }
    }

    // Not in WRITE_TOOLS: a display preference, not the repository, so it runs
    // without an approval card.
    case 'set_theme': {
      const theme = themeArg(a.theme)
      return {
        preview: { headline: t.themeHeadline, fields: [{ label: t.themeField, value: themeName(theme) }] },
        resolvedArgs: { theme }
      }
    }

    case 'mark_messages_read': {
      const inbox = await loadedInbox()
      const { isNewStar } = await inboxModule()
      const ids = messageIds(a.ids)
      if (ids.length === 0) {
        const stars = inbox.stars.filter((star) => isNewStar(star, inbox.starsSeenAt)).length
        if (inbox.notifications.length === 0 && stars === 0) throw new Error(t.markReadNothing)
        return {
          preview: {
            headline: t.markReadHeadline,
            fields: [
              { label: t.markReadNotifications, value: t.markReadAll(inbox.notifications.length) },
              ...(stars > 0 ? [{ label: t.markReadStars, value: String(stars) }] : [])
            ]
          },
          resolvedArgs: { ids: '' }
        }
      }
      const picked = ids.map((id) => {
        const notification = inbox.notifications.find((n) => n.id === id)
        if (!notification) throw new Error(t.markReadUnknown(id))
        return notification
      })
      return {
        preview: {
          headline: t.markReadHeadline,
          fields: [{ label: t.markReadNotifications, value: picked.map((n) => `${n.title} (${n.repoFullName})`).join('\n') }]
        },
        resolvedArgs: { ids: ids.join('\n') }
      }
    }

    case 'answer_invitation': {
      if (a.answer !== 'accept' && a.answer !== 'decline') throw new Error(t.inviteAnswerArg)
      const { roleLabel } = await inboxModule()
      const invitation = findInvitation(await loadedInbox(), a.invitation_id ?? '')
      const accept = a.answer === 'accept'
      return {
        preview: {
          headline: accept ? t.inviteAcceptHeadline : t.inviteDeclineHeadline,
          fields: [
            { label: t.inviteRepo, value: invitation.repoFullName },
            { label: t.inviteFrom, value: invitation.inviterLogin ?? getT().inbox.someone },
            { label: t.inviteRole, value: roleLabel(invitation.role) }
          ],
          warning: accept ? t.inviteAcceptWarning : t.inviteDeclineWarning
        },
        resolvedArgs: { invitation_id: String(invitation.id), answer: a.answer }
      }
    }

    case 'add_collaborator': {
      const c = getT().collaborators
      const { host, owner, repo } = requireGitHubRemote()
      // The same list and rules as the Colaboradores screen, so the card only appears for an invitation that can go out.
      const data = await administeredCollaborators()
      const checked = checkNewCollaborator(a.username ?? '', data)
      if ('error' in checked) throw new Error(checked.error)
      const { login } = checked
      if (a.role && !(REPOSITORY_ROLES as readonly string[]).includes(a.role)) throw new Error(t.collabRoleArg)
      // A personal repository has no roles, and GitHub refuses one there.
      const role = data.ownerKind === 'org' ? (a.role as RepositoryRole | undefined) : undefined
      // A login that doesn't exist would only fail after approval; a mistyped one that does is shown with its name.
      const person = await window.assistantApi.github.getUser(host, login)
      if (!person) throw new Error(t.collabUserNotFound(login))
      return {
        preview: {
          headline: t.collabHeadline,
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: t.collabPerson, value: person.name ? `@${person.login} (${person.name})` : `@${person.login}` },
            ...(data.ownerKind === 'org' ? [{ label: c.roleLabel, value: c.roles[role ?? 'write'] }] : [])
          ],
          // An empty list of invitations that could not be read says nothing about whether one is already out.
          warning: data.invitationsError ? `${t.collabWarning} ${t.collabInvitesUnknown}` : t.collabWarning
        },
        // The repository on the card, so the invitation can't go to one opened after it.
        resolvedArgs: { username: person.login, role: role ?? '', remote: remoteKey({ host, owner, repo }) }
      }
    }

    case 'change_collaborator_role': {
      const c = getT().collaborators
      const { host, owner, repo } = requireGitHubRemote()
      const data = await administeredCollaborators()
      if (data.ownerKind !== 'org') throw new Error(t.collabNoRoles)
      if (!(REPOSITORY_ROLES as readonly string[]).includes(a.role ?? '')) throw new Error(t.collabRoleArg)
      const role = a.role as RepositoryRole
      const login = requireLogin(a.username)
      const person = data.collaborators.find((p) => sameLogin(p.login, login))
      if (!person) throw new Error(t.collabNotCollaborator(login))
      assertManageable(person, data)
      const { roleLabel } = await inboxModule()
      if (person.role === role) throw new Error(t.collabSameRole(person.login, c.roles[role]))
      return {
        preview: {
          headline: t.collabRoleHeadline,
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: t.collabPerson, value: `@${person.login}` },
            { label: c.roleLabel, value: `${roleLabel(person.role)} → ${c.roles[role]}` }
          ],
          ...(role === 'admin' && { warning: t.collabAdminWarning })
        },
        resolvedArgs: { username: person.login, role, remote: remoteKey({ host, owner, repo }) }
      }
    }

    case 'remove_collaborator': {
      const { host, owner, repo } = requireGitHubRemote()
      const data = await administeredCollaborators()
      const login = requireLogin(a.username)
      const { roleLabel } = await inboxModule()
      const person = data.collaborators.find((p) => sameLogin(p.login, login))
      if (person) {
        assertManageable(person, data)
        return {
          preview: {
            headline: t.collabRemoveHeadline,
            fields: [
              { label: t.fieldRemote, value: `${owner}/${repo}` },
              { label: t.collabPerson, value: `@${person.login}` },
              { label: getT().collaborators.roleLabel, value: roleLabel(person.role) }
            ],
            warning: data.ownerKind === 'org' ? t.collabRemoveOrgWarning : t.collabRemoveWarning
          },
          resolvedArgs: { username: person.login, invitation_id: '', remote: remoteKey({ host, owner, repo }) }
        }
      }
      const invitation = data.invitations.find((i) => sameLogin(i.login, login))
      if (!invitation) throw new Error(t.collabNoAccess(login))
      return {
        preview: {
          headline: t.collabCancelHeadline,
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: t.collabPerson, value: `@${invitation.login ?? login}` },
            { label: getT().collaborators.roleLabel, value: roleLabel(invitation.role) }
          ]
        },
        resolvedArgs: { username: invitation.login ?? login, invitation_id: String(invitation.id), remote: remoteKey({ host, owner, repo }) }
      }
    }

    case 'fork_repository': {
      const remote = usePullRequestStore.getState().remote
      const target = a.repo?.trim()
        ? parseForkTarget(a.repo)
        : remote?.host === 'github.com'
          ? { owner: remote.owner, name: remote.repo }
          : null
      if (!target) throw new Error(a.repo?.trim() ? t.forkNotGithub(a.repo.trim()) : t.forkNoTarget)
      const organization = a.organization?.trim().replace(/^@/, '') ?? ''
      if (organization && !isGitHubLogin(organization)) throw new Error(getT().main.github.invalidLogin(organization))
      const source = await window.assistantApi.github.getForkSource('github.com', target.owner, target.name)
      if (source.ownedByViewer) throw new Error(t.forkOwn(source.fullName))
      // Into the account, a fork it already has is cloned instead: GitHub would hand the same one back.
      const reuse = organization ? null : source.existingFork
      const forkOwner = organization || source.viewerLogin
      const forkName = reuse?.fullName ?? `${forkOwner}/${source.name}`
      const clone = a.clone !== 'false'
      const placed = clone
        ? await cloneDestination(reuse?.cloneUrl ?? `https://github.com/${forkName}.git`, reuse?.owner ?? forkOwner, reuse?.name ?? source.name, a.folder)
        : null
      const c = getT().clone
      const warnings = [
        source.canPush ? c.forkCanPush : null,
        source.archived ? c.forkArchived : null,
        placed?.copiedAt ? t.cloneAlreadyCloned(placed.copiedAt) : null
      ].filter(Boolean)
      return {
        preview: {
          headline: reuse ? t.forkReuseHeadline : t.forkHeadline,
          fields: [
            { label: t.forkOriginal, value: `${source.fullName} (${t.forkStars(source.stars)})` },
            { label: t.forkLabel, value: reuse ? c.forkExisting(reuse.fullName) : forkName },
            { label: t.cloneFolder, value: placed ? displayFolder(placed.destination) : t.forkNoClone },
            ...(placed ? [{ label: t.forkUpstream, value: `${source.fullName} (${source.defaultBranch})` }] : [])
          ],
          ...(warnings.length > 0 && { warning: warnings.join(' ') })
        },
        resolvedArgs: {
          owner: source.owner,
          name: source.name,
          organization,
          fork_name: forkName,
          reuse_clone_url: reuse?.cloneUrl ?? '',
          upstream_url: source.cloneUrl,
          upstream_branch: source.defaultBranch ?? '',
          destination: placed?.destination ?? ''
        }
      }
    }

    case 'create_issue': {
      const title = a.title?.trim()
      if (!title) throw new Error(t.paramRequired('title'))
      const { owner, repo } = requireGitHubRemote()
      const labels = listArg(a.labels)
      return {
        preview: {
          headline: t.issueCreateHeadline,
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: t.issueTitle, value: title },
            ...(labels.length > 0 ? [{ label: t.issueLabels, value: labels.join(', ') }] : []),
            { label: t.description, value: a.body?.trim() || t.emptyValue }
          ],
          warning: t.issuePublic
        },
        resolvedArgs: { title, body: a.body?.trim() ?? '', labels: labels.join(',') }
      }
    }

    case 'comment_issue': {
      const number = issueNumberArg(a.issue_number)
      const body = a.body?.trim()
      if (!body) throw new Error(t.paramRequired('body'))
      const { host, owner, repo } = requireGitHubRemote()
      const { issue } = await window.assistantApi.github.getIssue(host, owner, repo, number)
      return {
        preview: {
          headline: t.issueCommentHeadline(number),
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: 'Issue', value: `#${issue.number} ${issue.title}` },
            { label: t.commentLabel, value: body }
          ],
          warning: t.issueCommentPublic
        },
        resolvedArgs: { issue_number: String(number), body }
      }
    }

    case 'set_issue_state': {
      const number = issueNumberArg(a.issue_number)
      if (a.state !== 'open' && a.state !== 'closed') throw new Error(t.stateInvalid)
      if (a.reason && a.reason !== 'completed' && a.reason !== 'not_planned') throw new Error(t.issueReasonArg)
      const { host, owner, repo } = requireGitHubRemote()
      const { issue } = await window.assistantApi.github.getIssue(host, owner, repo, number)
      if (issue.state === a.state) throw new Error(t.issueAlreadyInState(number, a.state === 'open'))
      const reason: IssueCloseReason = a.reason === 'not_planned' ? 'not_planned' : 'completed'
      return {
        preview: {
          headline: a.state === 'closed' ? t.issueCloseHeadline(number) : t.issueReopenHeadline(number),
          fields: [
            { label: t.fieldRemote, value: `${owner}/${repo}` },
            { label: 'Issue', value: `#${issue.number} ${issue.title}` },
            ...(a.state === 'closed' ? [{ label: t.issueReason, value: t.issueReasons[reason] }] : [])
          ]
        },
        resolvedArgs: { issue_number: String(number), state: a.state, reason: a.state === 'closed' ? reason : '' }
      }
    }

    case 'clone_repository': {
      const source = cloneSource(a.url ?? '')
      if (!isAllowedCloneUrl(source.url)) throw new Error(t.cloneUrlNotAllowed(source.url))
      const { destination, copiedAt } = await cloneDestination(source.url, source.owner, source.repo, a.folder)
      return {
        preview: {
          headline: t.cloneHeadline,
          fields: [
            { label: t.cloneSource, value: source.url },
            { label: t.cloneFolder, value: displayFolder(destination) }
          ],
          ...(copiedAt && { warning: t.cloneAlreadyCloned(copiedAt) })
        },
        resolvedArgs: { url: source.url, destination }
      }
    }

    case 'set_git_identity': {
      const scope = a.scope
      if (scope !== 'local' && scope !== 'global') throw new Error(t.scopeInvalid)
      if (!a.name && !a.email) throw new Error(t.nameOrEmailRequired)
      const repoPath = await requireCurrentRepo()
      const identity = await window.assistantApi.git.getIdentity(repoPath)
      const current = identity[scope]
      const fields: ToolPreview['fields'] = []
      if (a.name) fields.push({ label: t.name, value: `${current.name ?? t.notConfigured} → ${a.name}` })
      if (a.email) fields.push({ label: t.fieldEmail, value: `${current.email ?? t.notConfigured} → ${a.email}` })
      fields.push({ label: t.scope, value: scope === 'local' ? t.scopeLocal : t.scopeGlobal })
      return {
        preview: {
          headline: t.setIdentityHeadline,
          fields,
          warning: scope === 'global' ? t.globalWarning : t.localWarning
        },
        resolvedArgs: a
      }
    }

    case 'list_files':
      return {
        preview: {
          headline: a.pattern ? t.listFilesPattern(a.pattern) : t.listFilesAll,
          fields: []
        },
        resolvedArgs: a
      }

    case 'read_file': {
      if (!a.path) throw new Error(t.paramRequired('path'))
      const range = a.start_line || a.end_line ? t.lineRange(a.start_line || '1', a.end_line || t.endOfFile) : t.wholeFile
      return {
        preview: { headline: t.readHeadline(a.path), fields: [{ label: t.excerpt, value: range }] },
        resolvedArgs: a
      }
    }

    case 'read_changes': {
      const scope = a.scope ?? 'all'
      if (!['unstaged', 'staged', 'all'].includes(scope)) {
        throw new Error(t.readChangesScopeInvalid)
      }
      return {
        preview: {
          headline: a.path ? t.changesIn(a.path) : t.uncommittedChanges,
          fields: [{ label: t.scope, value: scope }]
        },
        resolvedArgs: { ...a, scope }
      }
    }

    case 'list_all_repos':
      return { preview: { headline: t.listReposHeadline, fields: [] }, resolvedArgs: a }

    case 'list_branches':
      return {
        preview: {
          headline: t.listBranchesHeadline,
          fields: a.include_remote === 'true' ? [{ label: t.includeRemote, value: t.yes }] : []
        },
        resolvedArgs: a
      }

    case 'list_branches_all_repos':
      return { preview: { headline: t.listBranchesAllHeadline, fields: [] }, resolvedArgs: a }

    case 'list_worktrees':
      return { preview: { headline: t.listWorktreesHeadline, fields: [] }, resolvedArgs: a }

    case 'open_worktree': {
      if (!a.branch_name && !a.path) throw new Error(t.paramRequired('branch_name'))
      const worktrees = await window.assistantApi.git.worktrees(await requireCurrentRepo())
      const target = findWorktree(worktrees, a.branch_name || undefined, a.path || undefined)
      if (!target) {
        throw new Error(a.path ? t.worktreeNotFound(displayFolder(a.path)) : t.noWorktreeForBranch(a.branch_name))
      }
      const folder = displayFolder(target.path)
      if (target.isCurrent) throw new Error(t.worktreeAlreadyOpen(folder))
      if (target.missing) throw new Error(t.worktreeFolderGone(folder))
      return {
        preview: {
          headline: t.openWorktreeHeadline,
          fields: [
            { label: t.worktreeFolder, value: folder },
            { label: t.worktreeBranch, value: target.branch ?? t.detachedHead }
          ]
        },
        resolvedArgs: { path: target.path }
      }
    }

    case 'prune_worktrees': {
      const worktrees = await window.assistantApi.git.worktrees(await requireCurrentRepo())
      const gone = worktrees.filter((w) => w.missing && !w.locked)
      if (gone.length === 0) {
        // git worktree prune leaves locked worktrees alone, even with their folder gone.
        const locked = worktrees.filter((w) => w.missing && w.locked).map((w) => `• ${displayFolder(w.path)}`)
        throw new Error(locked.length > 0 ? t.onlyLockedWorktreesGone(locked.join('\n')) : t.noWorktreesToPrune)
      }
      return {
        preview: {
          headline: t.pruneWorktreesHeadline(gone.length),
          fields: [
            {
              label: t.worktreesGone,
              value: gone.map((w) => `• ${displayFolder(w.path)}${w.branch ? ` (${w.branch})` : ''}`).join('\n')
            },
            { label: t.commands, value: formatCommands(['git worktree prune']) }
          ]
        },
        resolvedArgs: a
      }
    }

    case 'list_unmerged_branches':
      return {
        preview: {
          headline: t.unmergedHeadline,
          fields: [{ label: t.integrationBase, value: a.base_branch || t.remoteDefaultBranch }]
        },
        resolvedArgs: a
      }

    case 'delete_merged_branches': {
      const requested = parseBranchList(a.branch_names ?? '')
      if (requested.length === 0) throw new Error(t.paramRequired('branch_names'))
      const guarded = requested.filter((name) => isProtectedBranch(name, protectedBranches()))
      if (guarded.length > 0) throw new AiRuleBlockedError(getT().main.ai.protectedBranchDeleteBlocked(guarded.join(', ')))
      const repoPath = await requireCurrentRepo()
      const [report, branches] = await Promise.all([
        window.assistantApi.git.branchIntegration(repoPath, a.base_branch || undefined),
        window.assistantApi.git.branches(repoPath)
      ])
      const local = new Map(report.branches.filter((b) => !b.remoteOnly).map((b) => [b.name, b]))
      const protectedNames = new Set(report.protectedNames)
      // git refuses to delete a branch checked out in another worktree.
      const worktreeOf = new Map(branches.filter((b) => b.worktreePath).map((b) => [b.name, b.worktreePath!]))

      // All or nothing: the card must list exactly what was asked, so one bad
      // name refuses the call instead of silently shrinking the list. The
      // main process repeats these checks right before deleting.
      const refused: string[] = []
      for (const name of requested) {
        const info = local.get(name)
        const worktree = worktreeOf.get(name)
        if (protectedNames.has(name.toLowerCase())) refused.push(t.refuseProtected(name))
        else if (!info) refused.push(t.refuseNotLocal(name))
        else if (info.isCurrent) refused.push(t.refuseCurrent(name))
        else if (worktree) refused.push(t.refuseInWorktree(name, displayFolder(worktree)))
        else if (info.state === 'unmerged') refused.push(t.refuseUnmerged(name, info.ahead, report.base))
      }
      if (refused.length > 0) throw new Error(t.deleteRefused(refused.join('\n')))

      const describe = (name: string): string => {
        const b = local.get(name)!
        return b.state === 'equivalent' ? `• ${name} — ${t.equivalentIn(b.equivalentCommit ?? '?')}` : `• ${name} — ${t.stateMerged}`
      }
      return {
        preview: {
          headline: t.deleteBranchesHeadline(requested.length),
          fields: [
            { label: t.integrationBase, value: report.base },
            { label: t.branchesToDelete(requested.length), value: requested.map(describe).join('\n') },
            { label: t.commands, value: formatCommands(requested.map((n) => `git branch -D ${quoteArg(n)}`)) }
          ],
          warning: t.deleteBranchesWarning
        },
        // Pin the base the card showed, so execute verifies against the same one.
        resolvedArgs: { branch_names: requested.join('\n'), base_branch: report.base }
      }
    }

    case 'check_all_repos':
      return { preview: { headline: t.checkAllHeadline, fields: [] }, resolvedArgs: a }

    case 'fetch_all':
      return { preview: { headline: t.fetchAllHeadline, fields: [] }, resolvedArgs: a }

    case 'pull_repo': {
      if (!a.repo_path) throw new Error(t.paramRequired('repo_path'))
      // Git obeys the config of the folder it runs in, and a cloned repository can carry one
      // inside it with commands of its own: only the repositories the user has in the app.
      const { recentRepos, currentRepoPath } = useRepoStore.getState()
      const known = [...recentRepos.map((r) => r.path), ...(currentRepoPath ? [currentRepoPath] : [])]
      const path = known.find((k) => pathKey(k) === pathKey(a.repo_path))
      if (!path) throw new Error(t.pullRepoUnknown(a.repo_path))
      return { preview: { headline: t.pullRepoHeadline(path), fields: [] }, resolvedArgs: { ...a, repo_path: path } }
    }

    case 'pull_all':
      return {
        preview: {
          headline: t.pullAllHeadline,
          fields: [],
          warning: t.pullAllWarning
        },
        resolvedArgs: a
      }

    case 'push': {
      const repoPath = await requireCurrentRepo()
      const status = await window.assistantApi.git.status(repoPath)
      const branch = status.branch ?? '?'
      const setUpstream = !status.upstream

      let info: string
      let warning: string | undefined
      if (setUpstream) info = t.noUpstreamPush
      else if (status.ahead === 0) {
        info = t.nothingToPush
        warning = t.nothingToPushWarning
      } else {
        info = t.commitsAhead(status.ahead)
        if (status.behind > 0) {
          warning = t.behindWarning(status.behind)
        }
      }

      const outgoing = await window.assistantApi.git
        .commitRange(repoPath, 'HEAD', setUpstream ? null : status.upstream, 8)
        .catch(() => null)
      const remoteTarget = status.upstream ?? `origin/${branch}`
      return {
        preview: {
          headline: setUpstream ? t.publishHeadline(branch) : t.pushHeadline(branch),
          fields: [
            { label: t.fieldBranch, value: branch },
            { label: t.status, value: info }
          ],
          warning,
          ...(outgoing
            ? {
                visual: {
                  kind: 'flow' as const,
                  source: branch,
                  target: remoteTarget,
                  commits: outgoing.commits,
                  total: outgoing.total,
                  newBranch: setUpstream
                }
              }
            : {})
        },
        resolvedArgs: { set_upstream: setUpstream ? 'true' : 'false', branch }
      }
    }

    case 'pull': {
      const repoPath = await requireCurrentRepo()
      await assertNoOperation(repoPath)
      const status = await window.assistantApi.git.status(repoPath)
      const branch = status.branch ?? '?'
      const localChanges = status.entries.length

      let info: string
      let warning: string | undefined
      if (!status.upstream) {
        info = t.pullNoUpstream
        warning = t.pullNoUpstreamWarning
      } else if (status.behind === 0) {
        info = t.upToDate
        warning = t.nothingToPull
      } else {
        info = t.newCommits(status.behind)
        if (localChanges > 0) {
          warning = t.pullDirtyWarning(localChanges)
        }
      }

      return {
        preview: { headline: t.pullHeadline(branch), fields: [{ label: t.status, value: info }], warning },
        resolvedArgs: { ...a, expected_branch: branch }
      }
    }

    case 'switch_branch': {
      const target = a.branch_name
      if (!target) throw new Error(t.paramRequired('branch_name'))
      const repoPath = await requireCurrentRepo()
      await assertNoOperation(repoPath)
      const [status, branches] = await Promise.all([window.assistantApi.git.status(repoPath), window.assistantApi.git.branches(repoPath)])
      const current = status.branch ?? '?'
      if (current.toLowerCase() === target.toLowerCase()) throw new Error(t.alreadyOnBranch(target))
      // The model may get the case wrong ("Main"); switch to the branch's real
      // name, which is what the user approves on the card.
      const branch =
        branches.find((b) => b.name === target) ?? branches.find((b) => b.name.toLowerCase() === target.toLowerCase())
      if (!branch) throw new Error(t.branchNotLocal(target))
      // git would refuse: the branch is checked out in another folder.
      if (branch.worktreePath) {
        const folder = displayFolder(branch.worktreePath)
        throw new Error(branch.worktreeMissing ? t.switchWorktreeGone(branch.name, folder) : t.switchInWorktree(branch.name, folder))
      }

      return {
        preview: {
          headline: t.switchHeadline(branch.name),
          fields: [{ label: t.currentBranch, value: current }],
          warning: status.entries.length > 0 ? t.switchDirtyWarning(status.entries.length) : undefined
        },
        resolvedArgs: { ...a, branch_name: branch.name }
      }
    }

    case 'stash':
      return {
        preview: { headline: t.stashHeadline, fields: a.message ? [{ label: t.message, value: a.message }] : [] },
        resolvedArgs: a
      }

    case 'stash_pop': {
      // Without a ref, the newest stash — read from git: the store's list is
      // only loaded once the Stash view or the Dashboard has been opened.
      const repoPath = await requireCurrentRepo()
      await assertNoOperation(repoPath)
      const stashes = await window.assistantApi.git.stashList(repoPath)
      const entry = a.stash_ref ? stashes.find((s) => s.ref === a.stash_ref) : stashes[0]
      if (!entry) throw new Error(a.stash_ref ? t.stashNotFound(a.stash_ref) : t.noStash)
      return {
        preview: { headline: t.stashPopHeadline, fields: [{ label: 'Ref', value: `${entry.ref} — ${entry.message}` }] },
        // The stash shown: if stash@{n} names another one by approval time, main refuses.
        resolvedArgs: { ...a, stash_ref: entry.ref, stash_hash: entry.hash }
      }
    }

    case 'show_in_history': {
      const g = getT().graphTools
      const ref = a.ref || 'HEAD'
      const repoPath = await requireCurrentRepo()
      const details = await window.assistantApi.git.commitDetails(repoPath, ref)
      if (!details) throw new Error(t.commitNotFound(ref))
      return {
        preview: {
          headline: g.showInHistoryHeadline(details.shortHash),
          fields: [{ label: 'Commit', value: `${details.shortHash} — ${details.summary}` }]
        },
        resolvedArgs: { ...a, ref: details.hash }
      }
    }

    case 'explain_file_history': {
      const g = getT().graphTools
      if (!a.path) throw new Error(t.paramRequired('path'))
      const repoPath = await requireCurrentRepo()
      const path = a.path.replace(/\\/g, '/').replace(/^\.\//, '')
      const files = await window.assistantApi.git.listFiles(repoPath)
      let resolved = files.find((f) => f === path)
      if (!resolved) {
        const suffix = files.filter((f) => f.toLowerCase().endsWith(`/${path.toLowerCase()}`) || f.toLowerCase() === path.toLowerCase())
        if (suffix.length === 1) resolved = suffix[0]
        else if (suffix.length > 1) throw new Error(t.ambiguousPath(a.path, formatFileList(suffix)))
        else throw new Error(t.pathMissing(a.path))
      }
      const line = Number(a.line) || undefined
      return {
        preview: {
          headline: g.fileHistoryHeadline(resolved, line),
          fields: [{ label: g.pathLabel, value: resolved }, ...(line ? [{ label: g.lineLabel, value: String(line) }] : [])]
        },
        resolvedArgs: { ...a, path: resolved, ...(line ? { line: String(line) } : {}) }
      }
    }

    case 'list_tags':
      return { preview: { headline: getT().graphTools.listTagsHeadline, fields: [] }, resolvedArgs: a }

    case 'create_tag': {
      const g = getT().graphTools
      const name = (a.tag_name ?? '').trim()
      if (!name) throw new Error(t.paramRequired('tag_name'))
      if (!isValidTagName(name)) throw new Error(g.tagInvalid(name))
      const repoPath = await requireCurrentRepo()
      const tags = await window.assistantApi.git.listTags(repoPath)
      if (tags.some((tag) => tag.name === name)) throw new Error(g.tagTaken(name))
      const ref = a.ref || 'HEAD'
      const details = await window.assistantApi.git.commitDetails(repoPath, ref)
      if (!details) throw new Error(t.commitNotFound(ref))
      const message = a.message?.trim() || name
      return {
        preview: {
          headline: g.createTagHeadline(name, details.shortHash),
          fields: [
            { label: 'Commit', value: `${details.shortHash} — ${details.summary}` },
            { label: g.messageLabel, value: message }
          ],
          warning: g.createTagWarning
        },
        resolvedArgs: { tag_name: name, ref: details.hash, message }
      }
    }

    case 'publish_repository': {
      const p = getT().publish
      const m = getT().main.publish
      const repoPath = await requireCurrentRepo()
      if (await window.assistantApi.git.remoteUrl(repoPath)) throw new Error(m.hasRemote)
      const user = await window.assistantApi.github.getSession('github.com')
      if (!user) throw new Error(p.aiNotSignedIn)
      const status = await window.assistantApi.git.status(repoPath)
      if (!status.branch) throw new Error(m.noBranch)
      const name = sanitizeRepositoryName(a.name || basename(repoPath))
      if (!name) throw new Error(m.invalidName)
      const owner = (a.owner || user.login).trim()
      const isPrivate = a.visibility !== 'public'

      // The first push sends the whole history, so it is what gets checked.
      // Block stops before the card (main re-checks); warn goes on the card.
      const appSettings = useAppSettingsStore.getState().settings ?? DEFAULT_APP_SETTINGS
      let warning: string | undefined
      if (appSettings.sensitiveCheck) {
        const { findings, truncated } = await window.assistantApi.git.scanSensitiveHistory(repoPath)
        if (findings.length > 0) {
          const list = describeFindings(findings, getT().security)
          if (appSettings.sensitiveCheckMode === 'block') throw new Error(p.aiHistoryBlocked(list))
          warning = p.aiHistoryWarn(list)
        }
        if (truncated) warning = [warning, getT().security.scanPartial].filter(Boolean).join(' ')
      }
      return {
        preview: {
          headline: p.aiHeadline(`${owner}/${name}`),
          fields: [
            { label: p.owner, value: owner },
            { label: p.name, value: name },
            { label: p.visibility, value: isPrivate ? p.private : p.public },
            { label: p.aiBranch, value: status.branch },
            ...(a.description?.trim() ? [{ label: p.description, value: a.description.trim() }] : [])
          ],
          warning
        },
        resolvedArgs: { owner, name, visibility: isPrivate ? 'private' : 'public', description: a.description?.trim() ?? '' }
      }
    }

    case 'push_tag': {
      const g = getT().graphTools
      const name = (a.tag_name ?? '').trim()
      if (!name) throw new Error(t.paramRequired('tag_name'))
      const repoPath = await requireCurrentRepo()
      const tags = await window.assistantApi.git.listTags(repoPath)
      const tag = tags.find((x) => x.name === name)
      if (!tag) throw new Error(g.tagUnknown(name, tags.map((x) => x.name).slice(0, 20).join(', ')))
      const details = await window.assistantApi.git.commitDetails(repoPath, tag.target)
      return {
        preview: {
          headline: g.pushTagHeadline(name),
          fields: [
            { label: g.tagLabel, value: name },
            { label: 'Commit', value: details ? `${details.shortHash} — ${details.summary}` : tag.shortTarget },
            { label: t.fieldRemote, value: 'origin' }
          ],
          warning: g.pushTagWarning
        },
        resolvedArgs: { tag_name: name }
      }
    }

    case 'prepare_release_notes': {
      const g = getT().graphTools
      const repoPath = await requireCurrentRepo()
      const to = a.to_ref || 'HEAD'
      const range = await resolveReleaseRange(repoPath, a.from_ref || undefined, to)
      return {
        preview: {
          headline: g.releaseHeadline(range.from ?? g.releaseFromStart, to),
          fields: []
        },
        resolvedArgs: { from_ref: range.from ?? '', to_ref: to }
      }
    }

    case 'reorganize_local_commits': {
      const g = getT().graphTools
      const repoPath = await requireCurrentRepo()
      const info = await window.assistantApi.git.localRebaseInfo(repoPath)
      const reasons = getT().main.git.rebaseBlockReason
      if (info.blocked) throw new Error(g.rebaseBlocked(reasons[info.blocked] ?? info.blocked))
      const listing = [g.localCommitsHeader, ...info.commits.map((c) => `- ${c.shortHash} ${c.summary}`)].join('\n')
      let steps: RebaseStep[]
      try {
        steps = parseRebasePlan(a.plan ?? '')
      } catch (err) {
        throw new Error(`${g.rebaseBadLine(err instanceof Error ? err.message : String(err))}\n\n${listing}`, { cause: err })
      }
      const validation = validateRebasePlan(steps, info.commits.map((c) => c.hash))
      if (!validation.ok) throw new Error(`${describeRebaseProblem(validation.problem)}\n\n${listing}`)
      const kept = validation.steps.filter((s) => s.action === 'pick' || s.action === 'reword').length
      const byHash = new Map(info.commits.map((c) => [c.hash, c]))
      const planText = validation.steps
        .map((s) => `${s.action} ${byHash.get(s.hash)?.shortHash ?? s.hash.slice(0, 7)} ${s.message ?? byHash.get(s.hash)?.summary ?? ''}`.trim())
        .join('\n')
      return {
        preview: {
          headline: g.rebaseHeadline(info.commits.length, kept),
          fields: [{ label: g.rebasePlanLabel, value: ['```', planText, '```'].join('\n') }],
          warning: g.rebaseWarning,
          visual: { kind: 'rebase', before: info.commits, steps: validation.steps }
        },
        resolvedArgs: { plan: JSON.stringify(validation.steps), expected_head: info.head ?? '' }
      }
    }

    default:
      return {
        preview: { headline: call.name, fields: Object.entries(a).map(([label, value]) => ({ label, value })) },
        resolvedArgs: a
      }
  }
}

// ---------------------------------------------------------------------------
// Execute (runs only after explicit user approval) — `call.arguments` here
// is always the resolvedArgs computed by prepareToolCall, not the model's
// raw arguments, so any value it filled in (generated commit message,
// detected head branch, etc.) is what actually gets applied.
// ---------------------------------------------------------------------------

export async function executeToolCall(call: ToolCallRequest): Promise<string | ToolOutput> {
  // Again at run time: the branch may have changed (or the rule been added)
  // while the card waited for approval.
  assertAllowedByRules(call.name)
  const repo = useRepoStore.getState()
  const pr = usePullRequestStore.getState()
  const a = call.arguments
  const t = getT().tools
  const fmt = getFmt()

  switch (call.name) {
    case 'create_branch': {
      await repo.createBranch(a.branch_name, a.checkout !== 'false', a.from_branch || undefined)
      if (useRepoStore.getState().error) throw new Error(useRepoStore.getState().error ?? t.createBranchFailed)
      return t.branchCreated(a.branch_name)
    }

    case 'create_pull_request': {
      const ok = await pr.createPullRequest({
        title: a.title,
        body: a.body ?? '',
        head: a.head_branch,
        base: a.base_branch,
        draft: a.draft === 'true'
      })
      if (!ok) throw new Error(usePullRequestStore.getState().error ?? t.createPrFailed)
      return t.prCreated(a.title)
    }

    case 'list_pull_requests': {
      // Straight from the API, not through the PR screen's store: that store
      // uses whatever filter the screen is on (the card promised "open") and
      // swallows API errors into a stale list. It also must not move the
      // user's filter.
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const state = prStateArg(a.state)
      // By author it is GitHub's search: the list endpoint has no author filter.
      if (a.author?.trim() && !a.head_branch) {
        const found = await window.assistantApi.github.searchPullRequests(host, owner, repoName, [], a.author, state)
        return found.length === 0 ? t.noPrsFound : found.map((p) => prLine(p)).join('\n')
      }
      let list = await window.assistantApi.github.listPullRequests(host, owner, repoName, state, a.head_branch || undefined)
      // GitHub's head filter only covers branches in this repo: a fork's PR
      // with that branch name is looked for in the newest page instead.
      if (a.head_branch && list.length === 0) {
        list = (await window.assistantApi.github.listPullRequests(host, owner, repoName, state)).filter((p) => p.headRef === a.head_branch)
      }
      if (a.author?.trim()) list = list.filter((p) => p.authorLogin.toLowerCase() === a.author.trim().replace(/^@/, '').toLowerCase())
      if (list.length === 0) return t.noPrsFound
      return list.map((p) => prLine(p, `(${p.headRef} -> ${p.baseRef})`)).join('\n')
    }

    case 'search_pull_requests': {
      const terms = searchTerms(a.terms ?? '')
      if (terms.length === 0) throw new Error(t.historyNoTerms)
      const repoPath = await requireCurrentRepo()
      const { host, owner, repo: repoName } = requireGitHubRemote()
      // Both sides at once: GitHub's text search, and the local commits that touched the matching paths.
      // Either may fail alone; the other side still answers, and the failure is said.
      const [byText, history] = await Promise.all([
        window.assistantApi.github.searchPullRequests(host, owner, repoName, terms).then(
          (found) => ({ found, error: null }),
          (err: unknown) => ({ found: [], error: errorText(err) })
        ),
        window.assistantApi.git.searchHistory(repoPath, terms.join(','), 20).then(
          (found) => ({ ...found, error: null }),
          (err: unknown) => ({ terms, paths: [], pathsCut: false, hits: [], error: errorText(err) })
        )
      ])
      if (byText.error && history.error) throw new Error(byText.error)
      // Which PR each commit came through. A commit pushed straight to the branch, or only local, has none;
      // a lookup that failed is counted apart, so it doesn't read as "no PR".
      const lookupErrors: string[] = []
      const viaCommits = history.hits.map((hit) => ({ hit, prs: [] as PrLineFields[] }))
      // A few at a time: GitHub limits bursts of requests.
      await runWithConcurrency(
        viaCommits,
        async (entry) => {
          try {
            entry.prs = await window.assistantApi.github.pullRequestsForCommit(host, owner, repoName, entry.hit.commit.hash)
          } catch (err) {
            lookupErrors.push(errorText(err))
          }
        },
        4
      )
      const found = new Map<number, { pr: PrLineFields; byText: boolean; commits: string[] }>()
      for (const pr of byText.found) found.set(pr.number, { pr, byText: true, commits: [] })
      for (const { hit, prs } of viaCommits) {
        for (const pr of prs) {
          const entry = found.get(pr.number) ?? { pr, byText: false, commits: [] }
          entry.commits.push(hit.commit.shortHash)
          found.set(pr.number, entry)
        }
      }
      const lines = [t.historyTerms(terms.join(', '))]
      if (history.paths.length > 0) lines.push(t.historyPaths(`${history.paths.length}${history.pathsCut ? '+' : ''}`, more(history.paths, 12)))
      if (byText.error) lines.push(t.prSearchTextFailed(byText.error))
      if (history.error) lines.push(t.prSearchHistoryFailed(history.error))
      if (lookupErrors.length > 0) lines.push(t.prSearchLookupFailed(lookupErrors.length, history.hits.length, lookupErrors[0]))
      if (found.size === 0) {
        lines.push(t.prSearchNone)
        return lines.join('\n')
      }
      const newest = [...found.values()].sort((x, y) => y.pr.number - x.pr.number)
      lines.push(t.prSearchHits(newest.length))
      for (const { pr, byText: inText, commits } of newest) {
        const why = [inText ? t.prSearchByText : null, commits.length > 0 ? t.prSearchByCommits(more(commits, 4)) : null].filter(Boolean)
        lines.push(prLine(pr, `[${why.join('; ')}]`))
      }
      return lines.join('\n')
    }

    case 'read_pull_request': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const number = Number(a.pull_request_number)
      const prData = await window.assistantApi.github.getPullRequest(host, owner, repoName, number)
      const lines = [
        `PR #${prData.number} [${prData.draft ? 'draft' : prData.state}]`,
        t.titleLine(prData.title),
        t.authorLine(prData.authorLogin),
        `Head -> Base: ${prData.headRef} -> ${prData.baseRef}`,
        `URL: ${prData.htmlUrl}`,
        '',
        t.descriptionHeader,
        prData.body ? truncate(prData.body.trim(), 2000) : t.noDescription
      ]

      if (a.include_files !== 'false') {
        const files = await window.assistantApi.github.listPullRequestFiles(host, owner, repoName, number)
        const includeDiffs = a.include_diffs === 'true'
        lines.push('', t.changedFilesHeader(files.length))
        const shown = files.slice(0, includeDiffs ? 15 : 40)
        for (const f of shown) {
          lines.push(`- ${f.status} ${f.filename} (+${f.additions}/-${f.deletions})`)
          if (includeDiffs && f.patch) lines.push('```diff\n' + truncate(withheldForAi(f.filename, f.patch, f.previous_filename), 3000) + '\n```')
        }
        if (files.length > shown.length) lines.push(t.moreFilesSentence(files.length - shown.length))
      }

      if (a.include_comments !== 'false') {
        const comments = await window.assistantApi.github.listPullRequestComments(host, owner, repoName, number)
        lines.push('', t.commentsHeader(comments.length))
        for (const c of comments.slice(0, 20)) lines.push(`- ${c.authorLogin}: ${truncate(c.body.replace(/\s+/g, ' ').trim(), 220)}`)
        if (comments.length > 20) lines.push(t.moreComments(comments.length - 20))
      }

      return lines.join('\n')
    }

    case 'check_pull_request_status': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const status = await window.assistantApi.github.getPullRequestStatus(host, owner, repoName, Number(a.pull_request_number))
      return { text: formatPullRequestStatus(status, t), visual: { kind: 'prStatus', status } }
    }

    case 'read_commit': {
      const repoPath = await requireCurrentRepo()
      const ref = a.ref || 'HEAD'
      const details = await window.assistantApi.git.commitDetails(repoPath, ref)
      if (!details) throw new Error(t.commitNotFound(ref))

      const lines = [
        `Commit: ${details.hash}`,
        t.authorLine(`${details.authorName} <${details.authorEmail}>`),
        t.dateLine(details.date),
        details.parents.length > 1 ? t.mergeCommitLine(details.parents.join(', ')) : '',
        '',
        t.messageHeader,
        details.summary,
        details.body
      ].filter((l) => l !== '')

      const path = a.path || undefined
      const fileStats = await window.assistantApi.git.commitFileStats(repoPath, details.hash).catch(() => [])

      if (a.include_files !== 'false') {
        const files = await window.assistantApi.git.commitFiles(details.hash, repoPath)
        if (path) {
          const entry = files.find((f) => f.path === path)
          lines.push('', t.fileReadHeader(files.length), `- ${entry?.status ?? '?'} ${path}`)
        } else {
          lines.push('', t.changedFilesHeader(files.length))
          const shown = files.slice(0, 60)
          for (const f of shown) lines.push(`- ${f.status} ${f.path}`)
          if (files.length > shown.length) lines.push(t.moreFilesSentence(files.length - shown.length))
        }
      }

      if (a.include_diff === 'true') {
        const { settings } = await getActiveAiConfig()
        const patch = path ? await window.assistantApi.git.commitDiff(details.hash, path, repoPath) : await window.assistantApi.git.commitPatch(repoPath, details.hash)
        if (!patch.trim()) {
          // With a resolved path the file is definitely in the commit, so an
          // empty patch means binary content or a mode-only change.
          const empty = path ? t.noTextDiff(path) : t.noDiff
          lines.push('', details.parents.length > 1 ? t.mergeNoDiff : empty)
        } else {
          lines.push('', '```diff', truncate(patch, settings.maxDiffChars), '```')
          // A bare "…" inside the fence is invisible to the model — it then
          // burns a turn re-reading the commit with everything switched off.
          // Say what was cut and how to get the rest.
          if (patch.length > settings.maxDiffChars) {
            const cut = t.diffTruncated(fmt.number(settings.maxDiffChars), fmt.number(patch.length))
            lines.push('', path ? `${cut} ${t.truncatedFileHint}` : `${cut} ${t.truncatedCommitHint}`)
            if (!path) {
              const missing = await listFilesBeyondTruncation(repoPath, details.hash, patch.slice(0, settings.maxDiffChars))
              if (missing.length > 0) lines.push(t.filesOutside(missing.length), formatFileList(missing, 60))
            }
          }
        }
      }

      return {
        text: lines.join('\n'),
        visual: { kind: 'commit', commit: details, files: fileStats, ...(path ? { focusPath: path } : {}) }
      }
    }

    case 'list_commits': {
      const repoPath = await requireCurrentRepo()
      const limit = Math.min(Number(a.limit) || 20, 100)
      const [commits, unpublished] = await Promise.all([
        window.assistantApi.git.logWithStats(repoPath, limit),
        window.assistantApi.git.commitRange(repoPath, 'HEAD', null, 100).catch(() => null)
      ])
      if (commits.length === 0) return t.noCommitsInRepo
      // With no remote at all every commit is "local", which says nothing.
      const hasRemote = (await window.assistantApi.git.remoteBranches(repoPath).catch(() => [])).length > 0
      const localOnly = hasRemote && unpublished ? unpublished.commits.map((c) => c.hash) : []
      const local = new Set(localOnly)
      const marker = getT().graphTools.localMarker
      return {
        text: commits
          .map((c) => `${c.shortHash}  ${c.date}  ${c.authorName}  ${c.summary}  (+${c.additions}/-${c.deletions})${local.has(c.hash) ? `  ${marker}` : ''}`)
          .join('\n'),
        visual: { kind: 'commits', commits, localOnly }
      }
    }

    case 'merge_pull_request': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const number = Number(a.pull_request_number)
      const method = a.merge_method as 'merge' | 'squash' | 'rebase'
      if (a.base_ref) {
        const { baseRef } = await window.assistantApi.github.getPullRequest(host, owner, repoName, number)
        if (baseRef !== a.base_ref) throw new Error(getT().stores.prBaseMoved(number, baseRef))
      }
      await window.assistantApi.github.mergePullRequest(
        host,
        owner,
        repoName,
        number,
        method,
        a.commit_title || undefined,
        a.commit_message || undefined,
        a.head_sha || undefined
      )
      return t.prMergedOk(number)
    }

    case 'review_pull_request': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const number = Number(a.pull_request_number)
      const event = a.event as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
      // commit_id was resolved to the PR head SHA during prepare.
      await window.assistantApi.github.submitPullRequestReview(host, owner, repoName, number, event, a.body ?? '', a.commit_id)
      return t.prReviewed(number, event)
    }

    case 'comment_pull_request': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const number = Number(a.pull_request_number)
      await window.assistantApi.github.addPullRequestComment(host, owner, repoName, number, a.body)
      return t.prCommented(number)
    }

    case 'set_pull_request_state': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const number = Number(a.pull_request_number)
      const state = a.state as 'open' | 'closed'
      await window.assistantApi.github.setPullRequestState(host, owner, repoName, number, state)
      return t.prStateChanged(number, state === 'closed')
    }

    case 'merge_branch': {
      await assertSameBranch(await requireCurrentRepo(), a.expected_branch)
      await repo.mergeBranch(a.source_branch, window.assistantApi)
      const mergeError = useRepoStore.getState().error
      // Conflicts are a result the model works from; anything else is a refusal.
      if (mergeError && !(useRepoStore.getState().status?.entries ?? []).some(isConflicted)) throw new Error(mergeError)
      return mergeError ? t.mergeProblems(mergeError) : t.branchMerged(a.source_branch)
    }

    case 'merge_abort': {
      await repo.abortMerge()
      const error = useRepoStore.getState().error
      if (error) throw new Error(error)
      return t.operationAborted(a.operation ?? 'merge')
    }

    case 'continue_operation': {
      const result = await repo.continueOperation(a.skip === 'true', window.assistantApi)
      if (!result) throw new Error(useRepoStore.getState().error ?? t.continueFailed)
      const conflicted = (useRepoStore.getState().status?.entries ?? []).filter(isConflicted).map((e) => e.path)
      if (conflicted.length > 0) return t.operationStoppedAgain(a.operation, conflicted.join(', '))
      if (result.exitCode !== 0) {
        // The resolution left the commit empty: git wants --skip, which the model must ask for.
        if (/now empty|no changes|nothing to commit/i.test(result.stderr + result.stdout)) return t.operationStepEmpty(a.operation)
        throw new Error(result.stderr.trim() || t.continueFailed)
      }
      return t.operationContinued(a.operation)
    }

    case 'commit': {
      const repoPath = await requireCurrentRepo()
      // The rule check at the top read the store's branch, which can lag a
      // terminal checkout. This is the branch main makes sure the commit lands
      // on, checked against the rules as they are now.
      assertBranchAllowed(a.expected_branch)
      // An error banner left from an earlier action would read as this one failing.
      useRepoStore.setState({ error: null })
      const [before] = await window.assistantApi.git.log(repoPath, 1)
      // Main stages the listed paths itself, only once the commit checks out.
      await repo.commitChanges(
        a.summary,
        a.description ?? '',
        {
          branch: a.expected_branch ?? '',
          head: a.expected_head ?? '',
          tree: a.expected_tree ?? '',
          paths: JSON.parse(a.paths || '[]') as string[]
        },
        window.assistantApi
      )
      const error = useRepoStore.getState().error
      const [after] = await window.assistantApi.git.log(repoPath, 1)
      // The commit landed even if the push that follows it (commit-and-push) failed.
      if (after && after.hash !== before?.hash) {
        const created = a.summary ? t.commitCreated(a.summary) : t.mergeConcluded
        // Commit-and-push may already have sent it: a fresh commit level with
        // its upstream is on the remote. Said, so the model doesn't offer a
        // push that already happened.
        const now = await window.assistantApi.git.status(repoPath)
        const pushed = now.upstream && now.ahead === 0 ? t.commitPushedTo(now.upstream) : ''
        return [created, pushed, error].filter(Boolean).join('\n')
      }
      throw new Error(error ?? t.commitFailed)
    }

    case 'undo_last_commit': {
      // The approval showed a specific unpublished commit. The main process
      // re-checks both right before the reset, so a HEAD move or a push while
      // the card was open makes it refuse instead of rewriting published history.
      const repoPath = await requireCurrentRepo()
      const [last] = await window.assistantApi.git.log(repoPath, 1)
      await repo.undoLastCommit(a.hash, window.assistantApi)
      if (useRepoStore.getState().error) throw new Error(useRepoStore.getState().error ?? t.undoFailed)
      if (!last) return t.commitUndone
      return t.commitUndoneWith(last.shortHash, last.summary)
    }

    case 'ignore_files': {
      const patterns = parsePathList(a.patterns ?? '')
      // Already resolved to real paths, one per line: a comma belongs to the name.
      const untrack = (a.untrack ?? '').split('\n').filter(Boolean)
      await repo.ignorePatterns(patterns, untrack, untrack.length > 0)
      if (useRepoStore.getState().error) throw new Error(useRepoStore.getState().error ?? t.ignoreFailed)
      // After an undo the stage is rarely empty, and `commit` then takes only
      // what is staged — without this the rule would miss the fix commit.
      await repo.stagePaths(['.gitignore'])
      if (useRepoStore.getState().error) throw new Error(useRepoStore.getState().error ?? t.stageGitignoreFailed)
      const untrackedNote = untrack.length > 0 ? t.untrackedNote(untrack.length) : ''
      return t.addedToGitignore(patterns.join(', '), untrackedNote)
    }

    case 'fix_case_collision': {
      const done = await repo.resolveCaseCollision(a.keep_path, a.source)
      if (!done) throw new Error(useRepoStore.getState().error ?? t.caseFailed)
      return t.caseResolvedResult(a.keep_path, parsePathList(a.removed ?? '').join(', '))
    }

    case 'resolve_conflict': {
      // Resolved while the card waited: writing now would undo that work.
      const { entries } = await window.assistantApi.git.status(await requireCurrentRepo())
      if (!entries.some((e) => e.path === a.path && isConflicted(e))) throw new Error(t.notConflicted(a.path))
      if (a.keep === 'ours' || a.keep === 'theirs') {
        await repo.resolveConflictWithSide(a.path, a.keep)
        if (useRepoStore.getState().error) throw new Error(useRepoStore.getState().error ?? t.resolveFailed)
        return t.conflictResolvedKeeping(a.path, a.keep === 'ours' ? t.keepOurs : t.keepTheirs)
      }
      await repo.resolveConflict(a.path, a.resolved_content, a.original_content)
      if (useRepoStore.getState().error) throw new Error(useRepoStore.getState().error ?? t.resolveFailed)
      return t.conflictResolved(a.path)
    }

    case 'check_incoming_commits': {
      const repoPath = await requireCurrentRepo()
      const result = await window.assistantApi.git.fetchDryRun(repoPath)
      const output = (result.stderr + result.stdout).trim()
      if (result.exitCode !== 0) throw new Error(output)
      return output ? output : t.noIncoming
    }

    case 'get_git_identity': {
      const repoPath = await requireCurrentRepo()
      const identity = await window.assistantApi.git.getIdentity(repoPath)
      return [
        t.identityLine('Local', identity.local.name ?? t.notConfigured, identity.local.email ?? t.notConfigured),
        t.identityLine('Global', identity.global.name ?? t.notConfigured, identity.global.email ?? t.notConfigured)
      ].join('\n')
    }

    case 'check_action_versions': {
      const actions = [...new Set(String(a.actions ?? '').split(',').map(actionRepository).filter((x): x is string => x !== null))].slice(0, 10)
      if (actions.length === 0) throw new Error(t.actionVersionsNone)
      const lines = await Promise.all(
        actions.map((action) =>
          window.assistantApi.github.getActionVersions('github.com', action).then(
            (v) => t.actionVersionsLine(v.action, v.latest, v.majors.slice(0, 6).join(', ')),
            (err) => t.actionVersionsFailed(action, errorText(err))
          )
        )
      )
      return lines.join('\n')
    }

    case 'read_workflow_draft': {
      const draft = requireWorkflowDraft()
      useWorkflowDraftStore.getState().markSeenByGitin()
      // The same ceiling as read_file: the result stays in the conversation and goes back on every turn.
      const { settings } = await getActiveAiConfig()
      return [
        t.workflowDraftHeader(draft.path || t.workflowDraftNew, draft.dirty),
        await describeWorkflowCheck(draft.text),
        '```yaml',
        truncate(numberLines(draft.text.split('\n')), settings.maxDiffChars),
        '```'
      ].join('\n')
    }

    case 'edit_workflow_draft': {
      const content = withLineEndings(String(a.content), false)
      const text = content.endsWith('\n') ? content : `${content}\n`
      const outcome = useWorkflowDraftStore.getState().setByGitin(text)
      if (outcome === 'closed') throw new Error(t.workflowDraftClosed)
      if (outcome === 'changed') throw new Error(t.workflowDraftChanged)
      return t.workflowDraftEdited(await describeWorkflowCheck(text))
    }

    case 'get_theme': {
      const chosen = (useAppSettingsStore.getState().settings ?? DEFAULT_APP_SETTINGS).colorScheme
      const shown = resolveTheme(chosen)
      const shownName = themeName(shown.startsWith('light') ? 'light' : 'dark')
      return t.themeCurrent(themeName(chosen), shown.endsWith('-hc') ? t.themeHighContrast(shownName) : shownName)
    }

    case 'set_theme': {
      const theme = themeArg(a.theme)
      await useAppSettingsStore.getState().updateSettings({ colorScheme: theme })
      return t.themeChanged(themeName(theme))
    }

    case 'search_history': {
      const repoPath = await requireCurrentRepo()
      if (searchTerms(a.terms ?? '').length === 0) throw new Error(t.historyNoTerms)
      const limit = Math.min(Math.max(Number(a.limit) || 15, 1), 50)
      const found = await window.assistantApi.git.searchHistory(repoPath, a.terms, limit)
      const lines = [t.historyTerms(found.terms.join(', '))]
      lines.push(
        found.paths.length > 0
          ? t.historyPaths(`${found.paths.length}${found.pathsCut ? '+' : ''}`, more(found.paths, 12))
          : t.historyNoPaths
      )
      if (found.hits.length === 0) {
        lines.push(t.historyNone)
        return lines.join('\n')
      }
      lines.push(t.historyHits(found.hits.length))
      for (const { commit, byMessage, files } of found.hits) {
        const why = [byMessage ? t.historyByMessage : null, files.length > 0 ? t.historyFiles(more(files, 3)) : null].filter(Boolean)
        lines.push(`- ${commit.shortHash} ${commit.date.slice(0, 10)} ${commit.authorName}: ${commit.summary}${why.length ? ` [${why.join('; ')}]` : ''}`)
      }
      return lines.join('\n')
    }

    case 'read_messages': {
      const { useInboxStore, isNewStar, roleLabel } = await inboxModule()
      await useInboxStore.getState().refresh()
      const { invitations, notifications, stars, starsSeenAt, signedIn, error } = useInboxStore.getState()
      if (signedIn === false) return t.messagesSignedOut
      if (signedIn === null && error) throw new Error(error)
      const tInbox = getT().inbox
      const newStars = stars.filter((star) => isNewStar(star, starsSeenAt))
      const lines: string[] = []
      if (invitations.length > 0) {
        lines.push(t.messagesInvitations(invitations.length))
        for (const i of invitations) {
          lines.push(t.messagesInvitationLine(i.id, i.repoFullName, i.inviterLogin ?? tInbox.someone, roleLabel(i.role), i.isPrivate))
        }
      }
      if (notifications.length > 0) {
        lines.push(t.messagesNotifications(notifications.length))
        for (const n of notifications) {
          const kind = tInbox.kinds[n.kind] ?? n.kind
          const reason = tInbox.reasons[n.reason] ?? n.reason
          lines.push(t.messagesNotificationLine(n.id, kind, n.title, n.repoFullName, reason, n.updatedAt))
        }
      }
      if (newStars.length > 0) {
        lines.push(t.messagesStars(newStars.length))
        for (const star of newStars) lines.push(t.messagesStarLine(star.login, star.repoFullName, star.starredAt))
      }
      if (lines.length === 0) lines.push(t.messagesNone)
      if (error) lines.push(t.messagesPartial(error))
      return lines.join('\n')
    }

    case 'mark_messages_read': {
      const ids = messageIds(a.ids)
      const { useInboxStore } = await inboxModule()
      const inbox = useInboxStore.getState()
      if (ids.length === 0) {
        await inbox.markAllRead()
        inbox.markStarsSeen()
      } else {
        for (const id of ids) await inbox.markRead(id)
      }
      // The store keeps a failure instead of throwing it: the screen shows it in its banner.
      const failed = useInboxStore.getState().error
      if (failed) throw new Error(failed)
      return ids.length === 0 ? t.markedAllRead : t.markedRead(ids.length)
    }

    case 'answer_invitation': {
      const { useInboxStore } = await inboxModule()
      const inbox = useInboxStore.getState()
      const invitation = findInvitation(inbox, a.invitation_id)
      if (!(await (a.answer === 'accept' ? inbox.accept(invitation) : inbox.decline(invitation)))) throw new Error(t.invitationNotSent)
      const failed = useInboxStore.getState().error
      if (failed) throw new Error(failed)
      return a.answer === 'accept' ? getT().inbox.accepted(invitation.repoFullName) : getT().inbox.declined(invitation.repoFullName)
    }

    case 'search_github_repositories': {
      const query = (a.query ?? '').trim()
      if (!query) throw new Error(t.paramRequired('query'))
      const sorts: RepositorySearchSort[] = ['stars', 'forks', 'updated']
      const sort = sorts.find((s) => s === a.sort) ?? 'best-match'
      const found = await window.assistantApi.github.searchRepositories('github.com', query, sort, Number(a.limit) || 10)
      if (found.items.length === 0) return t.repoSearchNone(query)
      const lines = [t.repoSearchHits(found.items.length, found.total)]
      for (const r of found.items) {
        lines.push(t.repoSearchLine(r.fullName, r.stars, r.forks, r.language ?? null, r.updatedAt?.slice(0, 10) ?? null, Boolean(r.archived), Boolean(r.fork)))
        if (r.description) lines.push(`  ${truncate(r.description, 200)}`)
        lines.push(`  ${r.htmlUrl}`)
      }
      return lines.join('\n')
    }

    case 'find_github_user': {
      const query = userSearchQuery(a.query ?? '')
      if (!query) throw new Error(t.paramRequired('query'))
      // One snapshot of the open repository for the whole answer: the access read below and its label.
      // Only on github.com, where the search runs: a login on another host is another account.
      const { remote, user } = usePullRequestStore.getState()
      const onGithub = remote?.host === 'github.com' && user ? { remote, user } : null
      // The search and the access read don't depend on each other.
      const [{ users: people, total }, accessRead] = await Promise.all([
        window.assistantApi.github.searchUsers('github.com', query),
        onGithub ? useCollaboratorStore.getState().load() : Promise.resolve(false)
      ])
      if (people.length === 0) return t.userSearchNone(query)
      const lines = [t.userSearchHits(people.length, total)]
      // Each person's access to the open repository, as the Colaboradores screen sees it, so the answer
      // doesn't offer to invite someone already there.
      let accessOf: ((login: string) => string) | null = null
      if (onGithub) {
        const repoName = `${onGithub.remote.owner}/${onGithub.remote.repo}`
        const { data, loadError, sessionKey } = useCollaboratorStore.getState()
        // The user may have opened another repository meanwhile: that list is not this one's.
        const current = accessRead && sessionKey === sessionKeyOf(onGithub.remote, onGithub.user.login)
        if (current && data?.canView) {
          const { roleLabel } = await inboxModule()
          accessOf = (login) => {
            if (sameLogin(data.ownerLogin, login)) return t.accessOwner
            const collaborator = data.collaborators.find((c) => sameLogin(c.login, login))
            if (collaborator) return t.accessCollaborator(roleLabel(collaborator.role), collaborator.direct)
            const invitation = data.invitations.find((i) => !i.expired && sameLogin(i.login, login))
            if (invitation) return t.accessInvited(roleLabel(invitation.role))
            // GitHub shows pending invitations to admins only: for anyone else an empty list says nothing.
            return data.invitationsError || !data.canAdminister ? t.accessInvitesUnknown : t.accessNone
          }
          lines.push(t.accessHeader(repoName))
        } else {
          lines.push(t.accessUnknown(repoName, current && data ? t.accessHidden : (loadError ?? usePullRequestStore.getState().error ?? '')))
        }
      }
      for (const p of people) {
        const who = `@${p.login}${p.name ? ` (${p.name})` : ''}${sameLogin(onGithub?.user.login, p.login) ? t.userIsYou : ''}`
        lines.push(`- ${who} — https://github.com/${p.login}${accessOf ? ` — ${accessOf(p.login)}` : ''}`)
      }
      return lines.join('\n')
    }

    case 'add_collaborator': {
      const collaborators = useCollaboratorStore.getState()
      // load() and the write both use the repository open when they start: it must still be the one on the card,
      // before the read and after it, since nothing runs between the read's end and the write's start.
      requireApprovedRemote(a.remote)
      // The card may have waited: someone added meanwhile is caught by add()'s check on this fresh list, not demoted.
      const fresh = await collaborators.load()
      requireApprovedRemote(a.remote)
      if (!fresh) {
        throw new Error(t.collabListStale(useCollaboratorStore.getState().loadError ?? usePullRequestStore.getState().error ?? t.collabFailed))
      }
      return collaboratorWrite(
        a.remote,
        () => collaborators.add(a.username, (a.role || undefined) as RepositoryRole | undefined),
        () => useCollaboratorStore.getState().fieldError
      )
    }

    case 'change_collaborator_role':
      return collaboratorWrite(a.remote, () => useCollaboratorStore.getState().changeRole(a.username, a.role as RepositoryRole))

    case 'remove_collaborator': {
      const collaborators = useCollaboratorStore.getState()
      return collaboratorWrite(a.remote, () =>
        a.invitation_id ? collaborators.cancelInvitation(Number(a.invitation_id), a.username) : collaborators.remove(a.username)
      )
    }

    case 'fork_repository': {
      let cloneFrom = a.reuse_clone_url
      let upstreamUrl = a.upstream_url
      let upstreamBranch = a.upstream_branch
      let forkName = a.fork_name
      if (a.destination) refuseOverUnsavedWorkflow()
      if (!cloneFrom) {
        const fork = await window.assistantApi.github.forkRepository('github.com', a.owner, a.name, {
          organization: a.organization || undefined,
          defaultBranchOnly: true
        })
        cloneFrom = fork.cloneUrl
        upstreamUrl = fork.upstreamCloneUrl
        upstreamBranch = fork.upstreamDefaultBranch ?? ''
        forkName = fork.fullName
      }
      if (!a.destination) return t.forkCreated(forkName)
      useRepoStore.setState({ error: null })
      const outcome = await repo.cloneRepository(cloneFrom, a.destination, { upstreamUrl, upstreamBranch })
      // The fork exists from here on: a failed clone is retried as a clone of it, never as a second fork.
      if (outcome !== 'ok') throw new Error(t.forkCloneFailed(forkName, outcome === 'cancelled' ? t.cloneCancelled : (useRepoStore.getState().error ?? t.cloneFailed)))
      // The clone worked; linking the original is reported on the banner when it didn't.
      const upstreamError = useRepoStore.getState().error
      if (upstreamError) return t.forkClonedNoUpstream(forkName, displayFolder(a.destination), upstreamError)
      return t.forkCloned(forkName, displayFolder(a.destination))
    }

    case 'list_issues': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const state = a.state === 'closed' || a.state === 'all' ? a.state : 'open'
      for (const login of [a.assignee, a.author]) {
        if (login?.trim() && !isGitHubLogin(login.trim().replace(/^@/, ''))) throw new Error(getT().main.github.invalidLogin(login))
      }
      const { issues, more } = await window.assistantApi.github.listIssues(host, owner, repoName, {
        state,
        terms: listArg(a.terms),
        labels: a.labels?.trim() || undefined,
        assignee: a.assignee?.trim().replace(/^@/, '') || undefined,
        author: a.author?.trim().replace(/^@/, '') || undefined
      })
      if (issues.length === 0) return more ? t.issuesNoneYet : t.issuesNone
      return [t.issuesHeader(issues.length), ...issues.map(issueLine), ...(more ? [t.issuesMore] : [])].join('\n')
    }

    case 'read_issue': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const { issue, comments } = await window.assistantApi.github.getIssue(host, owner, repoName, issueNumberArg(a.issue_number), SHOWN_ISSUE_COMMENTS)
      const lines = [
        issueLine(issue),
        ...(issue.state === 'closed' && issue.stateReason ? [t.issueClosedAs(issue.stateReason)] : []),
        `URL: ${issue.htmlUrl}`,
        '',
        t.descriptionHeader,
        issue.body ? truncate(issue.body.trim(), 4000) : t.noDescription,
        '',
        t.commentsHeader(issue.comments)
      ]
      const shown = comments.slice(-SHOWN_ISSUE_COMMENTS)
      for (const c of shown) lines.push(`- ${c.authorLogin}, ${c.createdAt.slice(0, 10)}: ${truncate(c.body.replace(/\s+/g, ' ').trim(), 600)}`)
      if (issue.comments > shown.length) lines.push(t.olderComments(issue.comments - shown.length))
      return lines.join('\n')
    }

    case 'create_issue': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const issue = await window.assistantApi.github.createIssue(host, owner, repoName, { title: a.title, body: a.body, labels: listArg(a.labels) })
      return t.issueCreated(issue.number, issue.htmlUrl)
    }

    case 'comment_issue': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const number = Number(a.issue_number)
      await window.assistantApi.github.addPullRequestComment(host, owner, repoName, number, a.body)
      return t.issueCommented(number)
    }

    case 'set_issue_state': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      const number = Number(a.issue_number)
      const closed = a.state === 'closed'
      await window.assistantApi.github.setIssueState(host, owner, repoName, number, closed ? 'closed' : 'open', closed ? (a.reason as IssueCloseReason) : undefined)
      return t.issueStateChanged(number, closed)
    }

    case 'read_ci_failure': {
      const { host, owner, repo: repoName } = requireGitHubRemote()
      let ref: string
      let what: string
      if (a.pull_request_number?.trim()) {
        const number = Number(a.pull_request_number)
        if (!Number.isInteger(number) || number <= 0) throw new Error(t.paramRequired('pull_request_number'))
        const prData = await window.assistantApi.github.getPullRequest(host, owner, repoName, number)
        ref = prData.headSha
        what = `PR #${prData.number} (${prData.headRef})`
      } else {
        const branch = a.ref?.trim() || currentBranchName()
        if (!branch) throw new Error(t.noCurrentBranch)
        ref = branch
        what = branch
      }
      const report = await window.assistantApi.github.getCiFailures(host, owner, repoName, ref)
      const lines = [t.ciHeader(what, report.sha.slice(0, 7))]
      // With some checks not read, "none failed" is only about the ones that were.
      const partial = report.unread > 0 || report.checksError !== null || report.statusesError !== null
      if (report.failures.length === 0) lines.push(partial ? t.ciNoFailuresRead : t.ciNoFailures)
      for (const f of report.failures) {
        lines.push('', `## ${f.name}${f.url ? ` — ${f.url}` : ''}`)
        if (f.summary) lines.push(truncate(f.summary.trim(), 800))
        if (f.failedSteps.length > 0) lines.push(t.ciFailedSteps(f.failedSteps.join(', ')))
        if (f.annotations.length > 0) lines.push(t.ciAnnotations, ...f.annotations.map((n) => `- ${n}`))
        if (f.annotationsLeftOut > 0) lines.push(t.ciAnnotationsLeftOut(f.annotationsLeftOut))
        if (f.logExcerpt) lines.push(t.ciLogHeader, '```', f.logExcerpt, '```')
        else if (f.logError) lines.push(t.ciLogError(f.logError))
        else if (f.detailsSkipped) lines.push(t.ciDetailsSkipped)
        else if (!f.summary && f.annotations.length === 0) lines.push(t.ciNoDetails)
      }
      if (report.pending.length > 0) lines.push('', t.ciPending(report.pending.join(', ')))
      if (report.unread > 0) lines.push('', t.ciUnread(report.unread))
      if (report.checksError) lines.push('', t.ciChecksError(report.checksError))
      if (report.statusesError) lines.push('', t.ciStatusesError(report.statusesError))
      return lines.join('\n')
    }

    case 'clone_repository': {
      refuseOverUnsavedWorkflow()
      const outcome = await repo.cloneRepository(a.url, a.destination)
      if (outcome === 'cancelled') throw new Error(t.cloneCancelled)
      if (outcome === 'failed') throw new Error(useRepoStore.getState().error ?? t.cloneFailed)
      return t.cloned(displayFolder(a.destination))
    }

    case 'set_git_identity': {
      const scope = a.scope as 'local' | 'global'
      const repoPath = await requireCurrentRepo()
      await window.assistantApi.git.setIdentity(repoPath, scope, { name: a.name, email: a.email })
      const parts = [a.name ? t.nameField(a.name) : null, a.email ? `email="${a.email}"` : null].filter(Boolean)
      return t.identityUpdated(scope, parts.join(', '))
    }

    case 'list_files': {
      const repoPath = await requireCurrentRepo()
      const files = await window.assistantApi.git.listFiles(repoPath, a.pattern)
      if (files.length === 0) {
        return a.pattern ? t.noFilesMatch(a.pattern) : t.noReadableFiles
      }
      const header = t.filesHeader(files.length, a.pattern)
      return [header, formatFileList(files, 300)].join('\n')
    }

    case 'read_file': {
      const repoPath = await requireCurrentRepo()
      const { settings } = await getActiveAiConfig()

      let content: string
      try {
        content = await window.assistantApi.git.readFileForAgent(repoPath, a.path)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        // A wrong path is the common failure; point at real ones instead of
        // letting the model guess again, same idea as resolveCommitPath.
        if (/ENOENT|não encontrado|no encontrado|not found|no such file/i.test(message)) {
          const base = a.path.split(/[/\\]/).pop() ?? a.path
          const similar = await window.assistantApi.git.listFiles(repoPath, `*${base}*`).catch(() => [])
          throw new Error(
            similar.length > 0
              ? t.pathMissingSimilar(a.path, formatFileList(similar, 20))
              : t.pathMissing(a.path),
            { cause: err }
          )
        }
        throw err
      }

      const allLines = content.split('\n')
      const total = allLines.length
      const asked = Math.max(1, Number(a.start_line) || 1)
      // A private key is masked from its first line on: a range starting inside one starts there instead.
      const keyEnds = (line: string): boolean => /-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/.test(line)
      let keyLine = 0
      allLines.slice(0, asked - 1).forEach((line, index) => {
        if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/.test(line)) keyLine = index + 1
        if (keyEnds(line)) keyLine = 0
      })
      // With no end after it, it is code that names the header, not a key.
      const start = keyLine && allLines.slice(asked - 1).some(keyEnds) ? keyLine : asked
      const end = Math.min(total, Number(a.end_line) || total)
      if (start > total) throw new Error(t.fileTooShort(a.path, total))
      // Otherwise slice() returns nothing and the model gets an empty code
      // block labelled with an impossible range instead of a usable error.
      if (end < start) {
        throw new Error(t.invalidRange(end, start))
      }

      const numbered = numberLines(allLines.slice(start - 1, end), start)

      const body = truncate(numbered, settings.maxDiffChars)
      const lines = [t.fileLines(a.path, start, end, total), '```', body, '```']
      if (numbered.length > settings.maxDiffChars) {
        lines.push(t.contentTruncated(fmt.number(settings.maxDiffChars)))
      } else if (end < total) {
        lines.push(t.fileContinues(total))
      }
      return lines.join('\n')
    }

    case 'read_changes': {
      const repoPath = await requireCurrentRepo()
      const { settings } = await getActiveAiConfig()
      const scope = a.scope ?? 'all'

      async function diffFor(staged: boolean): Promise<string> {
        // A new file's diff is its raw content: mask a .env or key by path here.
        return a.path
          ? withheldForAi(a.path, await window.assistantApi.git.diff(a.path, repoPath, staged))
          : staged
            ? window.assistantApi.git.diffStagedAll(repoPath)
            : window.assistantApi.git.diffUnstagedAll(repoPath)
      }

      const sections: { label: string; diff: string }[] = []
      if (scope === 'staged' || scope === 'all') sections.push({ label: t.staged, diff: await diffFor(true) })
      if (scope === 'unstaged' || scope === 'all') sections.push({ label: t.notStaged, diff: await diffFor(false) })

      const nonEmpty = sections.filter((s) => s.diff.trim())
      if (nonEmpty.length === 0) {
        return a.path ? t.noChangesIn(a.path) : t.noChanges
      }

      // The budget is shared, so one huge section cannot starve the other.
      const budget = Math.floor(settings.maxDiffChars / nonEmpty.length)
      const out: string[] = []
      for (const section of nonEmpty) {
        out.push(`--- ${section.label} ---`, '```diff', truncate(section.diff, budget), '```')
        if (section.diff.length > budget) {
          out.push(t.diffTruncatedPath(fmt.number(budget), fmt.number(section.diff.length)))
        }
      }
      return out.join('\n')
    }

    case 'list_all_repos': {
      const repos = useRepoStore.getState().recentRepos
      if (repos.length === 0) return t.noRecentRepos
      return repos.map((r) => `${r.name} — ${r.path}`).join('\n')
    }

    case 'list_branches': {
      await repo.refreshBranches()
      const lines = useRepoStore.getState().branches.map(branchLine)
      if (a.include_remote === 'true') {
        const remote = await window.assistantApi.git.remoteBranches(await requireCurrentRepo())
        lines.push('', t.remoteOnly(remote.length), ...remote.map((r) => `  ${r}`))
      }
      return lines.join('\n')
    }

    case 'list_branches_all_repos': {
      const repos = useRepoStore.getState().recentRepos
      const lines: string[] = []
      for (const r of repos) {
        try {
          const branches = await window.assistantApi.git.branches(r.path)
          lines.push(`${r.name}:`)
          for (const b of branches) lines.push(`  ${branchLine(b)}`)
        } catch (err) {
          lines.push(t.repoError(r.name, err instanceof Error ? err.message : String(err)))
        }
      }
      return lines.join('\n')
    }

    case 'list_worktrees': {
      const worktrees = await window.assistantApi.git.worktrees(await requireCurrentRepo())
      return worktrees
        .map((w) => {
          const notes = [
            w.isMain ? t.worktreeMain : null,
            w.isCurrent ? t.worktreeOpenHere : null,
            w.locked ? 'locked' : null,
            w.missing ? t.worktreeGoneNote : null
          ].filter(Boolean)
          const line = `${w.isCurrent ? '* ' : '  '}${displayFolder(w.path)} — ${w.branch ?? t.detachedHead}`
          return notes.length > 0 ? `${line} (${notes.join(', ')})` : line
        })
        .join('\n')
    }

    case 'open_worktree': {
      refuseOverUnsavedWorkflow()
      await repo.openWorktree(a.path)
      const opened = useRepoStore.getState()
      if (!opened.currentRepoPath || pathKey(opened.currentRepoPath) !== pathKey(a.path)) {
        throw new Error(opened.error ?? t.openWorktreeFailed(displayFolder(a.path)))
      }
      return t.openedWorktree(displayFolder(a.path), opened.status?.branch ?? '?')
    }

    case 'prune_worktrees': {
      const gone = await window.assistantApi.git.pruneWorktrees(await requireCurrentRepo())
      await repo.refreshBranches()
      return gone.length > 0 ? t.prunedWorktrees(gone.map((p) => `• ${displayFolder(p)}`).join('\n')) : t.noWorktreesToPrune
    }

    case 'list_unmerged_branches': {
      const report = await window.assistantApi.git.branchIntegration(await requireCurrentRepo(), a.base_branch || undefined)
      return formatIntegrationReport(report)
    }

    case 'delete_merged_branches': {
      const repoPath = await requireCurrentRepo()
      const results = await window.assistantApi.git.deleteIntegratedBranches(repoPath, parseBranchList(a.branch_names ?? ''), a.base_branch || undefined)
      await repo.refreshBranches()
      const lines = results.map((r) =>
        r.deleted ? t.branchDeletedLine(r.name, r.tip ?? '?') : t.branchNotDeletedLine(r.name, r.reason ?? t.unknownReason)
      )
      if (!results.some((r) => r.deleted)) throw new Error(lines.join('\n'))
      return lines.join('\n')
    }

    case 'check_all_repos': {
      const repos = useRepoStore.getState().recentRepos
      const lines: string[] = []
      const cards: Extract<ToolVisual, { kind: 'repos' }>['repos'] = []
      for (const r of repos) {
        try {
          const dry = await window.assistantApi.git.fetchDryRun(r.path)
          const output = (dry.stderr + dry.stdout).trim()
          if (dry.exitCode !== 0) throw new Error(output)
          const status = await window.assistantApi.git.status(r.path)
          cards.push({
            name: r.name,
            path: r.path,
            branch: status.branch,
            ahead: status.ahead,
            behind: status.behind,
            dirty: status.entries.length,
            incoming: Boolean(output)
          })
          if (output) {
            lines.push(t.remoteUpdates(r.name, output))
            continue
          }
          lines.push(
            status.behind > 0 ? t.repoBehind(r.name, status.behind) : t.repoUpToDate(r.name)
          )
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          cards.push({ name: r.name, path: r.path, branch: null, ahead: 0, behind: 0, dirty: 0, incoming: false, error: message })
          lines.push(t.repoError(r.name, message))
        }
      }
      return { text: lines.join('\n'), visual: { kind: 'repos', repos: cards } }
    }

    case 'fetch_all': {
      const repos = useRepoStore.getState().recentRepos
      const lines: string[] = []
      for (const r of repos) {
        try {
          await window.assistantApi.git.fetch(r.path)
          lines.push(`${r.name}: fetch ok`)
        } catch (err) {
          lines.push(t.repoError(r.name, err instanceof Error ? err.message : String(err)))
        }
      }
      return lines.join('\n')
    }

    case 'pull_repo': {
      const result = await window.assistantApi.git.pull(a.repo_path)
      await refreshIfOpen([a.repo_path])
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || t.pullFailed)
      return t.pullDoneIn(a.repo_path)
    }

    case 'pull_all': {
      const repos = useRepoStore.getState().recentRepos
      const lines: string[] = []
      const pulled: string[] = []
      for (const r of repos) {
        try {
          await window.assistantApi.git.fetch(r.path)
          const status = await window.assistantApi.git.status(r.path)
          if (status.behind === 0) {
            lines.push(t.repoAlreadyUpToDate(r.name))
            continue
          }
          pulled.push(r.path)
          const result = await window.assistantApi.git.pull(r.path)
          lines.push(result.exitCode === 0 ? `${r.name}: pull ok` : t.repoPullFailed(r.name, result.stderr.trim()))
        } catch (err) {
          lines.push(t.repoError(r.name, err instanceof Error ? err.message : String(err)))
        }
      }
      await refreshIfOpen(pulled)
      return lines.length > 0 ? lines.join('\n') : t.noRecentRepos
    }

    case 'push': {
      const repoPath = await requireCurrentRepo()
      await window.assistantApi.git.push(repoPath, a.branch, a.set_upstream === 'true')
      await repo.refreshStatus()
      return a.set_upstream === 'true' ? t.branchPublished(a.branch) : t.pushDone(a.branch)
    }

    case 'pull': {
      const repoPath = await requireCurrentRepo()
      await assertSameBranch(repoPath, a.expected_branch)
      const result = await window.assistantApi.git.pull(repoPath)
      await Promise.all([repo.refreshStatus(), repo.refreshLog()])
      if (result.exitCode !== 0) {
        const hasConflicts = useRepoStore.getState().status?.entries.some(isConflicted)
        // pull.rebase in the user's config makes the pull a rebase, which ends differently.
        if (hasConflicts) return (await window.assistantApi.git.operationInProgress(repoPath)) === 'rebase' ? t.pullRebaseConflicts : t.pullConflicts
        throw new Error(result.stderr.trim() || t.pullFailed)
      }
      return t.pullDone
    }

    case 'switch_branch':
      // Not interactive: the AI gets the refusal as an error instead of a dialog popping up.
      if (!(await repo.switchBranch(a.branch_name, { interactive: false }))) {
        throw new Error(useRepoStore.getState().error ?? t.switchFailed)
      }
      return t.switchedTo(a.branch_name)

    case 'stash':
      await repo.pushStash(a.message ?? '')
      if (useRepoStore.getState().error) throw new Error(useRepoStore.getState().error ?? t.stashFailed)
      return t.stashed

    case 'stash_pop': {
      const ref = a.stash_ref || useRepoStore.getState().stashes[0]?.ref
      if (!ref) return t.noStash
      const repoPath = await requireCurrentRepo()
      // Only conflicts this pop made count: git refuses a pop over unresolved ones.
      const before = new Set((await window.assistantApi.git.status(repoPath)).entries.filter(isConflicted).map((e) => e.path))
      await repo.popStash(ref, a.stash_hash || undefined)
      const error = useRepoStore.getState().error
      if (error) {
        // git applies what it can and stops on conflicts, keeping the stash.
        const status = await window.assistantApi.git.status(repoPath)
        const conflicted = status.entries.filter((e) => isConflicted(e) && !before.has(e.path)).map((e) => e.path)
        if (conflicted.length > 0) {
          repo.setError(null)
          await repo.refreshStatus()
          return t.stashPopConflicts(ref, conflicted.join(', '))
        }
        throw new Error(error)
      }
      return t.stashPopped(ref)
    }

    case 'show_in_history': {
      refuseOverUnsavedWorkflow()
      const g = getT().graphTools
      const repoPath = await requireCurrentRepo()
      const details = await window.assistantApi.git.commitDetails(repoPath, a.ref)
      if (!details) throw new Error(t.commitNotFound(a.ref))
      const shown = await useRepoStore.getState().focusCommitInHistory(details.hash)
      if (!shown) throw new Error(g.notInGraph(details.shortHash))
      const containedIn = await window.assistantApi.git.refsContaining(repoPath, details.hash).catch(() => [])
      const lines = [
        g.shownInHistory(details.shortHash, details.summary),
        containedIn.length > 0 ? g.containedInLine(containedIn.map((r) => (r.kind === 'tag' ? `tag ${r.name}` : r.name)).join(', ')) : g.containedInNone,
        details.parents.length > 0 ? g.parentsLine(details.parents.map((p) => p.slice(0, 7)).join(', ')) : ''
      ].filter(Boolean)
      return { text: lines.join('\n'), visual: { kind: 'focus', commit: details, containedIn } }
    }

    case 'explain_file_history': {
      const g = getT().graphTools
      const repoPath = await requireCurrentRepo()
      const path = a.path
      const line = Number(a.line) || undefined
      const [blame, timeline] = await Promise.all([
        window.assistantApi.git.fileBlame(repoPath, path),
        window.assistantApi.git.fileTimeline(repoPath, path, 12)
      ])
      const lines: string[] = []
      let lineCommit: Extract<ToolVisual, { kind: 'blame' }>['commit']
      let lineText: string | undefined
      if (line) {
        const entry = blame.lines.find((l) => l.line === line)
        if (!entry) throw new Error(g.lineOutOfRange(line, blame.totalLines))
        lineText = entry.content
        lineCommit = blame.commits[entry.hash]
        lines.push(g.lineHeader(line, withheldForAi(path, entry.content.trim())))
        if (lineCommit?.uncommitted) lines.push(g.uncommittedLine)
        else if (lineCommit) {
          lines.push(g.lastChange(lineCommit.shortHash, lineCommit.summary, lineCommit.authorName, lineCommit.date))
          const details = await window.assistantApi.git.commitDetails(repoPath, lineCommit.hash)
          if (details?.body) lines.push(g.fullMessage, details.summary, details.body)
        }
        lines.push('')
      }
      const counts = new Map<string, number>()
      for (const l of blame.lines) {
        const author = blame.commits[l.hash]?.uncommitted ? getT().graph.uncommitted : (blame.commits[l.hash]?.authorName ?? '?')
        counts.set(author, (counts.get(author) ?? 0) + 1)
      }
      const authors = [...counts.entries()].sort((x, y) => y[1] - x[1]).map(([name, n]) => ({ name, lines: n }))
      lines.push(g.authorsHeader, ...authors.slice(0, 8).map((x) => `- ${x.name}: ${x.lines}`))
      if (timeline.length > 0) {
        lines.push('', g.timelineHeader(timeline.length))
        for (const c of timeline) lines.push(`- ${c.shortHash} ${c.date.slice(0, 10)} ${c.authorName}: ${c.summary} (+${c.additions}/-${c.deletions})`)
      }
      useRepoStore.getState().openFileInsight(path, line)
      lines.push('', g.insightOpened)
      return {
        text: lines.join('\n'),
        visual: { kind: 'blame', path, line, lineText, commit: lineCommit, authors: authors.slice(0, 6), timeline: timeline.slice(0, 6) }
      }
    }

    case 'list_tags': {
      const g = getT().graphTools
      const tags = await window.assistantApi.git.listTags(await requireCurrentRepo())
      if (tags.length === 0) return g.noTags
      return {
        text: [g.tagsHeader(tags.length), ...tags.slice(0, 50).map((x) => `- ${x.name} → ${x.shortTarget} (${x.date.slice(0, 10)})${x.message && x.message !== x.name ? ` — ${x.message}` : ''}`)].join('\n'),
        visual: { kind: 'tags', tags: tags.slice(0, 12).map((x) => ({ name: x.name, shortTarget: x.shortTarget, date: x.date, message: x.message })) }
      }
    }

    case 'create_tag': {
      const g = getT().graphTools
      const ok = await repo.createTag(a.tag_name, a.ref, a.message)
      if (!ok) throw new Error(useRepoStore.getState().error ?? g.tagInvalid(a.tag_name))
      return g.tagCreated(a.tag_name, a.ref.slice(0, 7))
    }

    case 'publish_repository': {
      const result = await repo.publishRepository(
        {
          owner: a.owner,
          name: a.name,
          description: a.description ?? '',
          private: a.visibility !== 'public'
        },
        window.assistantApi
      )
      await usePullRequestStore.getState().detectNewRemote()
      if (!result) throw new Error(useRepoStore.getState().error ?? getT().publish.title)
      return getT().publish.aiPublished(result.fullName, result.htmlUrl, result.branch)
    }

    case 'push_tag': {
      const g = getT().graphTools
      const ok = await repo.pushTag(a.tag_name)
      if (!ok) throw new Error(useRepoStore.getState().error ?? g.tagUnknown(a.tag_name, ''))
      return g.tagPushed(a.tag_name)
    }

    case 'prepare_release_notes': {
      const g = getT().graphTools
      const repoPath = await requireCurrentRepo()
      const from = a.from_ref || null
      const to = a.to_ref || 'HEAD'
      const range = await window.assistantApi.git.commitRange(repoPath, to, from, 150)
      const label = `${from ?? g.releaseFromStart}..${to}`
      if (range.total === 0) return g.releaseEmpty(label)
      const lines = [g.releaseHeader(range.total, label), ...range.commits.map((c) => `- ${c.summary} (${c.authorName})`)]
      if (range.total > range.commits.length) lines.push(g.releaseMore(range.total - range.commits.length))
      lines.push('', g.releaseInstruction)
      return { text: lines.join('\n'), visual: { kind: 'release', from, to, commits: range.commits, total: range.total } }
    }

    case 'reorganize_local_commits': {
      const g = getT().graphTools
      const steps = JSON.parse(a.plan) as RebaseStep[]
      const count = await repo.runLocalRebase(steps, a.expected_head, window.assistantApi)
      if (count === null) throw new Error(useRepoStore.getState().error ?? g.rebaseBlocked(''))
      return g.rebaseDone(count)
    }

    default:
      return t.unknownTool(call.name)
  }
}
