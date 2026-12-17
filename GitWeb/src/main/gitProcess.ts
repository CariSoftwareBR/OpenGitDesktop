import { spawn, type ChildProcess } from 'child_process'
import { shell } from './desktop'
import { copyFile, lstat, readFile, readdir, rename, rm, rmdir, writeFile, mkdir, mkdtemp, access, realpath, stat } from 'fs/promises'
import { tmpdir } from 'os'
import { pathExists } from './pathExists'
import { join, dirname, basename, relative, resolve, sep, normalize, toNamespacedPath, posix } from 'path'
import type {
  BranchDeleteCheck,
  BranchDeletionResult,
  CaseCollision,
  BranchInfo,
  BranchIntegration,
  BranchIntegrationReport,
  ClonePhase,
  CloneOutcome,
  CloneProgress,
  CommitDetails,
  CommitFile,
  CommitFileStat,
  CommitRange,
  CommitRef,
  CommitSummary,
  CommitSummaryWithStats,
  CommitTarget,
  FileBlame,
  FileHistoryLocation,
  FileTimelineEntry,
  GraphCommit,
  LocalRebaseInfo,
  LocalRebaseResult,
  BranchOverview,
  RepoChurn,
  WorkingTreeStats,
  RebaseStep,
  TagInfo,
  GitIdentity,
  GitResult,
  GitOperation,
  ConflictSide,
  ConflictSides,
  RepoStatus,
  RepoUpdateResult,
  RepoUpdateStatus,
  StashEntry,
  StatusEntry,
  WorktreeInfo,
  SwitchBranchResult
} from '../shared/git'
import { accentInsensitivePattern, matchingPaths, messageMentions, searchTerms, type HistorySearchHit, type HistorySearchResult } from '../shared/historySearch'
import { CASE_COLLISION_DISK_SOURCE, parseCheckoutBlockers, parseWorktreeConflict } from '../shared/git'
import {
  groupCaseCollisions,
  parseBlamePorcelain,
  parseBranchOverview,
  parseChurnLog,
  parseDecorations,
  parseLsFilesStage,
  parseNumstatZ,
  parseWorktreeList,
  sumNumstat,
  validateRebasePlan,
  type IndexEntry
} from '../shared/gitParsing'
import { parseGitHubRemote, credentialKey } from '../shared/githubRemote'
import { isAllowedCloneUrl } from '../shared/remoteOwner'
import type { UpstreamStatus, UpstreamSyncResult } from '../shared/github'
import { getSecret } from './credentials'
import { tMain } from './i18n'

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const NETWORK_TIMEOUT_MS = 30 * 60 * 1000
// After a timeout kill: how long to wait for git to exit before giving up on it.
const KILL_GRACE_MS = 10 * 1000
const NETWORK_COMMANDS = new Set(['clone', 'fetch', 'pull', 'push'])

const RS = '\x1e' // record separator
const FS = '\x1f' // field separator

// Serializes concurrent git calls against the same repo path, mirroring the
// per-repo SemaphoreSlim locking in the WinUI app's GitService.cs.
const repoQueues = new Map<string, Promise<unknown>>()

/** Normalize cwd so Windows path variants share one git queue. */
function queueKey(cwd: string): string {
  const normalized = normalize(resolve(cwd)).replace(/[/\\]+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function enqueue<T>(repoKey: string, task: () => Promise<T>): Promise<T> {
  const previous = repoQueues.get(repoKey) ?? Promise.resolve()
  const next = previous.then(task, task)
  repoQueues.set(
    repoKey,
    next.catch(() => undefined)
  )
  return next
}

/**
 * Read-only git calls (status, diff, log, show…) skip the per-repo queue: they
 * only have to wait for nothing, and before this a status refresh or a diff
 * click sat behind a fetch/push for as long as the network took. They never
 * write, and GIT_OPTIONAL_LOCKS=0 stops the opportunistic index refresh that
 * would otherwise take .git/index.lock and race the queued writers.
 */
export function readGit(args: string[], cwd: string, extraEnv?: Record<string, string>): Promise<GitResult> {
  return runGit(args, cwd, { serialize: false, extraEnv: { GIT_OPTIONAL_LOCKS: '0', ...extraEnv } })
}

export function runGit(
  args: string[],
  cwd: string,
  options?: {
    serialize?: boolean
    extraEnv?: Record<string, string>
    stdin?: string
    /** Called with each stderr chunk as it arrives — git writes progress there. */
    onStderr?: (chunk: string) => void
    /** Handed the child right after spawn, so callers can cancel it. */
    onSpawn?: (child: ChildProcess) => void
  }
): Promise<GitResult> {
  const timeoutMs = NETWORK_COMMANDS.has(args[0]) ? NETWORK_TIMEOUT_MS : DEFAULT_TIMEOUT_MS
  const execute = (): Promise<GitResult> =>
    new Promise<GitResult>((resolve, reject) => {
      const child = spawn('git', args, {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options?.extraEnv },
        // The packaged app has no console of its own, so without this every
        // git.exe spawn on Windows flashes a console window.
        windowsHide: true
      })
      options?.onSpawn?.(child)
      if (child.stdin) {
        // git can exit before reading all of stdin (e.g. `apply` rejecting a
        // patch early); that EPIPE must not become an uncaught exception in
        // the main process — the exit code already reports the failure.
        child.stdin.on('error', () => undefined)
        if (options?.stdin != null) child.stdin.write(options.stdin)
        child.stdin.end()
      }

      let stdout = ''
      let stderr = ''
      let spawnFailed = false
      // The rejection waits for 'close': rejecting here would free the repo
      // queue while git (or the transport helper it spawned) is still running.
      // A grace period caps that wait, so a helper that outlives the kill
      // (still holding the pipes) cannot hold the queue forever.
      let timedOut = false
      const rejectTimedOut = (): void =>
        reject(new Error(tMain().paths.gitTimedOut(args.join(' '), Math.round(timeoutMs / 1000))))
      const timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
        setTimeout(rejectTimedOut, KILL_GRACE_MS).unref?.()
      }, timeoutMs)

      child.stdout.setEncoding('utf-8')
      child.stderr.setEncoding('utf-8')
      child.stdout.on('data', (chunk) => (stdout += chunk))
      child.stderr.on('data', (chunk) => {
        stderr += chunk
        options?.onStderr?.(String(chunk))
      })

      child.on('error', (err) => {
        clearTimeout(timer)
        spawnFailed = true
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          void describeSpawnEnoent(cwd, err).then(reject)
          return
        }
        reject(err)
      })

      child.on('close', (exitCode) => {
        clearTimeout(timer)
        // A failed spawn still emits 'close' (-4058 on Windows); the rejection
        // above is the answer, even while it awaits the folder check.
        if (spawnFailed) return
        if (timedOut) {
          rejectTimedOut()
          return
        }
        resolve({ stdout, stderr, exitCode })
      })
    })

  if (options?.serialize === false) return execute()
  return enqueue(queueKey(cwd), execute)
}

/**
 * Node reports `spawn git ENOENT` both when git.exe isn't on the PATH and when
 * the working folder doesn't exist — the raw text says neither. Tell the two
 * apart and say it plainly.
 */
async function describeSpawnEnoent(cwd: string, cause: Error): Promise<Error> {
  const folderExists = await stat(cwd).then(
    (s) => s.isDirectory(),
    () => false
  )
  const message = folderExists ? tMain().git.gitNotFound : tMain().git.folderMissing(cwd)
  return new Error(message, { cause })
}

export function throwOnFailure(result: GitResult, args: string[]): void {
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || `git ${args.join(' ')} exited with code ${result.exitCode}`)
  }
}

// Resolves a saved GitHub token (PAT or OAuth, both stored under the same
// credentialKey) for the remote's host and, if found, authenticates this one
// invocation via an env-only http.extraHeader — never written to .git/config
// or the argv the OS process list can show. Non-GitHub/non-HTTPS remotes
// (SSH, plain git://) are left untouched.
async function buildAuthEnv(remoteUrl: string | null): Promise<Record<string, string>> {
  if (!remoteUrl || !remoteUrl.startsWith('https://')) return {}
  const remote = parseGitHubRemote(remoteUrl)
  if (!remote) return {}

  const token = await getSecret(credentialKey(remote.host))
  if (!token) return {}

  const headerValue = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
  // Disable the system credential helper for this invocation so Git Credential
  // Manager (or another OAuth app without `workflow`) cannot override our token.
  return {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: `http.https://${remote.host}/.extraHeader`,
    GIT_CONFIG_VALUE_1: headerValue
  }
}

export async function isGitRepository(cwd: string): Promise<boolean> {
  const result = await readGit(['rev-parse', '--is-inside-work-tree'], cwd)
  return result.exitCode === 0 && result.stdout.trim() === 'true'
}

export async function initRepository(cwd: string): Promise<void> {
  throwOnFailure(await runGit(['init'], cwd), ['init'])
}

function assertSafeCloneUrl(url: string): void {
  if (url.startsWith('-')) {
    throw new Error(tMain().git.cloneUrlStartsWithDash)
  }
  if (!isAllowedCloneUrl(url)) {
    throw new Error(tMain().git.cloneUrlNotAllowed)
  }
}

// Rejects values that git would parse as an option instead of a ref name.
function assertNotOption(value: string, label: string): void {
  if (value.startsWith('-')) throw new Error(tMain().git.optionLikeValue(label))
}

// `git clone --progress` writes lines like
//   remote: Counting objects:  45% (556/1234)
//   Receiving objects:  62% (7412/11903), 5.43 MiB | 1.20 MiB/s
// to stderr, separated by \r rather than \n.
const CLONE_PROGRESS_RE =
  /^(?:remote:\s*)?(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files):\s+(\d+)%\s+\((\d+)\/(\d+)\)(?:,\s+([\d.]+\s+[KMGT]?i?B))?(?:\s+\|\s+([\d.]+\s+[KMGT]?i?B\/s))?/

const CLONE_PHASES: Record<string, ClonePhase> = {
  'Counting objects': 'counting',
  'Compressing objects': 'compressing',
  'Receiving objects': 'receiving',
  'Resolving deltas': 'resolving',
  'Updating files': 'checkingOut'
}

/**
 * Splits git's stderr into complete progress records. Chunks arrive on arbitrary
 * boundaries, so the unterminated tail is carried over to the next call.
 */
function createCloneProgressParser(
  destination: string,
  onProgress: (progress: CloneProgress) => void
): (chunk: string) => void {
  let pending = ''
  return (chunk: string) => {
    pending += chunk
    const records = pending.split(/[\r\n]/)
    pending = records.pop() ?? ''

    // Only the newest record matters — the earlier ones in this chunk are
    // already stale by the time the renderer would paint them.
    for (let i = records.length - 1; i >= 0; i--) {
      const match = CLONE_PROGRESS_RE.exec(records[i].trim())
      if (!match) continue
      const phase = CLONE_PHASES[match[1]]
      if (!phase) continue
      onProgress({
        destination,
        phase,
        percent: Number(match[2]),
        objects: Number(match[3]),
        totalObjects: Number(match[4]),
        transferred: match[5] ?? null,
        rate: match[6] ?? null
      })
      return
    }
  }
}

// Clones in flight, so cancelClone() can reach the child process. Keyed by the
// normalized destination; `cancelled` is separate because a cancel can land
// before the process is even spawned (runGit queues per parent folder).
const activeClones = new Map<string, ChildProcess>()
const cancelledClones = new Set<string>()

export async function cloneRepository(
  url: string,
  destination: string,
  onProgress?: (progress: CloneProgress) => void
): Promise<CloneOutcome> {
  const trimmedUrl = url.trim()
  assertSafeCloneUrl(trimmedUrl)

  const key = queueKey(destination)
  cancelledClones.delete(key)
  // Anything already on disk is the user's, not ours to delete on cancel.
  const preexisting = await pathExists(destination)

  // Runs from destination's parent since the target dir may not exist yet.
  const parent = dirname(destination)
  const folderName = basename(destination)
  const extraEnv = await buildAuthEnv(trimmedUrl)
  const handleStderr = onProgress ? createCloneProgressParser(destination, onProgress) : undefined
  // Git runs from the parent, so it has to exist (e.g. a new account's folder).
  const firstCreated = await mkdir(parent, { recursive: true })
  const undoClone = async (): Promise<void> => {
    if (!preexisting) await removePartialClone(destination)
    await removeCreatedFolders(parent, firstCreated)
  }

  let result: GitResult
  try {
    // `--progress` is required: git stays silent when stderr is a pipe rather
    // than a TTY. `--` keeps the URL and folder name from being read as options.
    result = await runGit(['clone', '--progress', '--', trimmedUrl, folderName], parent, {
      extraEnv,
      onStderr: handleStderr,
      onSpawn: (child) => {
        // A cancel that arrived while this clone waited in the per-folder queue
        // has no process to kill yet — honour it as soon as one exists.
        if (cancelledClones.has(key)) killProcessTree(child)
        else activeClones.set(key, child)
      }
    })
  } catch (err) {
    // Timed out (git was killed mid-clone) or never spawned: same cleanup as a cancel.
    await undoClone()
    throw err
  } finally {
    activeClones.delete(key)
  }

  if (cancelledClones.has(key)) {
    cancelledClones.delete(key)
    await undoClone()
    return { status: 'cancelled' }
  }

  try {
    throwOnFailure(result, ['clone', trimmedUrl])
  } catch (err) {
    await removeCreatedFolders(parent, firstCreated)
    throw err
  }
  return { status: 'ok' }
}

// Undoes the mkdir of a clone that didn't happen. rmdir only takes empty
// folders, so anything else that landed in there in the meantime stays.
async function removeCreatedFolders(deepest: string, firstCreated: string | undefined): Promise<void> {
  if (!firstCreated) return
  let dir = resolve(deepest)
  try {
    // On Windows mkdir reports the created folder in its `\\?\C:\…` form.
    while (toNamespacedPath(dir).length >= firstCreated.length) {
      await rmdir(dir)
      dir = dirname(dir)
    }
  } catch {
    // Not empty or still held open: leaving an empty folder behind is harmless.
  }
}

// On Windows child.kill() terminates only git.exe, orphaning the transport
// helper it spawned (git-remote-https), which keeps holding the partial clone's
// files open — taskkill /T takes the whole tree down.
export function killProcessTree(child: ChildProcess): void {
  // In the Tauri build the pid arrives a moment after spawn(): kill once it does.
  if (child.pid == null) {
    child.once('spawn', () => killProcessTree(child))
    return
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => undefined)
  } else {
    child.kill('SIGTERM')
  }
}

async function removePartialClone(destination: string): Promise<void> {
  // The retries cover file handles Windows may not have released yet.
  await rm(destination, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
    () => undefined
  )
}

export async function cancelClone(destination: string): Promise<void> {
  const key = queueKey(destination)
  cancelledClones.add(key)
  const child = activeClones.get(key)
  if (child) killProcessTree(child)
}

/**
 * Links a fork's clone to the repository it came from: `upstream`, the name
 * GitHub's own docs and most tools expect, then fetches it so its branches
 * show up. An `upstream` the clone already has is the user's and is kept.
 */
export async function addUpstreamRemote(cwd: string, url: string, branch?: string): Promise<void> {
  const trimmed = url.trim()
  assertSafeCloneUrl(trimmed)
  if (branch) assertNotOption(branch, tMain().git.labels.branchName)
  if (await getRemoteUrl(cwd, 'upstream')) return
  // Only the original's main branch: that is what a fork keeps in step with,
  // and a busy project's hundreds of branches would flood the branch menu.
  const add = branch ? ['remote', 'add', '-t', branch, 'upstream', trimmed] : ['remote', 'add', 'upstream', trimmed]
  throwOnFailure(await runGit(add, cwd), ['remote', 'add', 'upstream'])
  await fetchUpstream(cwd)
  // Records which branch is the original's main one (needs the fetched ref).
  if (branch) throwOnFailure(await runGit(['remote', 'set-head', 'upstream', branch], cwd), ['remote', 'set-head'])
}

/** Fetches the `upstream` remote, with the stored GitHub token when it is a GitHub HTTPS URL. */
export async function fetchUpstream(cwd: string): Promise<void> {
  const url = await getRemoteUrl(cwd, 'upstream')
  if (!url) return
  const extraEnv = await buildAuthEnv(url)
  throwOnFailure(await runGit(['fetch', '--prune', 'upstream'], cwd, { extraEnv }), ['fetch', 'upstream'])
}

/**
 * The original's main branch: what `upstream/HEAD` points at, else the first
 * of main/master the remote has. Null when upstream was never fetched.
 */
async function upstreamBranch(cwd: string): Promise<string | null> {
  const head = await readGit(['symbolic-ref', '--short', 'refs/remotes/upstream/HEAD'], cwd)
  const named = head.exitCode === 0 ? head.stdout.trim().replace(/^upstream\//, '') : ''
  if (named && (await refExists(cwd, `refs/remotes/upstream/${named}`))) return named
  for (const candidate of ['main', 'master']) {
    if (await refExists(cwd, `refs/remotes/upstream/${candidate}`)) return candidate
  }
  return null
}

/**
 * How the local copy of the original's main branch compares with it, from
 * what was last fetched (no network). Null when there is no `upstream` remote
 * or it was never fetched.
 */
export async function getUpstreamStatus(cwd: string): Promise<UpstreamStatus | null> {
  const url = await getRemoteUrl(cwd, 'upstream')
  if (!url) return null
  const branch = await upstreamBranch(cwd)
  if (!branch) return null
  const github = parseGitHubRemote(url)
  const fullName = github ? `${github.owner}/${github.repo}` : null

  const hasLocalBranch = await refExists(cwd, `refs/heads/${branch}`)
  if (!hasLocalBranch) return { url, fullName, branch, behind: 0, ahead: 0, hasLocalBranch }
  const counts = await readGit(['rev-list', '--left-right', '--count', `refs/heads/${branch}...refs/remotes/upstream/${branch}`], cwd)
  throwOnFailure(counts, ['rev-list'])
  const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number)
  return { url, fullName, branch, behind: behind || 0, ahead: ahead || 0, hasLocalBranch }
}

/**
 * GitHub's "Sync fork", done locally: fetches the original, moves the local
 * main branch forward to it, then sends it to the fork (origin). Only a fast-
 * forward: when the local branch has commits of its own, nothing is merged
 * and the user decides. A failed send keeps the local update.
 */
export async function syncWithUpstream(cwd: string): Promise<UpstreamSyncResult> {
  await fetchUpstream(cwd)
  const status = await getUpstreamStatus(cwd)
  if (!status) throw new Error(tMain().git.upstreamMissing)
  const { branch, behind, ahead } = status
  if (!status.hasLocalBranch) throw new Error(tMain().git.upstreamNoLocalBranch(branch))
  if (behind === 0) return { branch, brought: 0, pushed: false }
  if (ahead > 0) throw new Error(tMain().git.upstreamDiverged(branch, ahead, behind))

  const remoteRef = `refs/remotes/upstream/${branch}`
  const current = await readGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd)
  if (current.exitCode === 0 && current.stdout.trim() === branch) {
    // Checked out: a fast-forward merge also updates the files, and git
    // refuses it if that would overwrite local changes.
    throwOnFailure(await runGit(['merge', '--ff-only', remoteRef], cwd), ['merge', '--ff-only'])
  } else {
    // Not checked out: move the branch without touching the working tree.
    // A fetch into a branch refuses anything but a fast-forward.
    throwOnFailure(await runGit(['fetch', '.', `${remoteRef}:refs/heads/${branch}`], cwd), ['fetch', '.'])
  }

  const origin = await getRemoteUrl(cwd)
  if (!origin) return { branch, brought: behind, pushed: false }
  const extraEnv = await buildAuthEnv(origin)
  const push = await runGit(['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], cwd, { extraEnv })
  if (push.exitCode === 0) return { branch, brought: behind, pushed: true }
  return { branch, brought: behind, pushed: false, pushError: (push.stderr || push.stdout).trim() }
}

// Parses `git status --porcelain=v1 -z` (NUL-delimited, no quoting/escaping
// surprises), matching the approach in GitService.cs.
export function parseStatusEntries(raw: string): StatusEntry[] {
  const entries: StatusEntry[] = []
  const parts = raw.split('\0').filter(Boolean)

  for (let i = 0; i < parts.length; i++) {
    const record = parts[i]
    const index = record[0]
    const worktree = record[1]
    const path = record.slice(3)

    // -z puts a rename's source in the next record, whichever column says R/C
    // (a worktree rename shows up after `git add -N`).
    if (index === 'R' || index === 'C' || worktree === 'R' || worktree === 'C') {
      const renamedFrom = parts[++i]
      entries.push({ path, index, worktree, renamedFrom })
    } else {
      entries.push({ path, index, worktree })
    }
  }

  return entries
}

export async function getStatus(cwd: string): Promise<RepoStatus> {
  // readGit sets GIT_OPTIONAL_LOCKS=0: status is polled in the background, and
  // the index refresh it would otherwise write takes .git/index.lock — racing
  // whatever git command runs in a terminal, an IDE, or our own queue.
  // --untracked-files=all lists every new file instead of collapsing a new
  // folder into one "src/" entry — otherwise its files can be neither viewed
  // nor staged one by one (same choice as GitHub Desktop).
  const statusResult = await readGit(['status', '--porcelain=v1', '-z', '-b', '--untracked-files=all'], cwd)
  throwOnFailure(statusResult, ['status'])

  // -b prefixes a branch header record before the NUL-delimited entries when
  // combined with -z; it comes through as the first '\0'-terminated chunk
  // starting with "## ".
  const raw = statusResult.stdout
  const headerEnd = raw.indexOf('\0')
  const header = headerEnd >= 0 ? raw.slice(0, headerEnd) : raw
  const rest = headerEnd >= 0 ? raw.slice(headerEnd + 1) : ''

  const { branch, upstream, ahead, behind } = parseStatusBranchHeader(header)

  const operation = await getOperationInProgress(cwd)
  const entries = parseStatusEntries(rest)
  // Best effort: a failed lookup must never cost the user the status itself.
  const caseCollisions = await findCaseCollisions(cwd, entries).catch(() => [])
  return {
    entries,
    branch,
    ahead,
    behind,
    upstream,
    mergeInProgress: operation === 'merge',
    operation,
    ...(caseCollisions.length > 0 ? { caseCollisions } : {})
  }
}

// --- Paths that differ only in letter case ----------------------------------
//
// agents.md and AGENTS.md can both be tracked (committed on Linux, or added by
// a tool). On Windows and macOS they are one file on disk, so git always shows
// one of them as changed, and `git restore` only moves the change to the other.

const caseGroupCache = new Map<string, { stamp: string; groups: IndexEntry[][] }>()

/**
 * The colliding groups in the index. Status is polled every few seconds, so
 * the listing is cached until the index file changes.
 */
async function caseCollisionGroups(cwd: string): Promise<IndexEntry[][]> {
  const key = queueKey(cwd)
  const info = await stat(join(cwd, '.git', 'index')).catch(() => null)
  const stamp = info ? `${info.mtimeMs}:${info.size}` : null
  const cached = caseGroupCache.get(key)
  if (stamp && cached?.stamp === stamp) return cached.groups

  let groups: IndexEntry[][] = []
  // Only where the disk folds case: elsewhere the paths are separate files.
  const ignoreCase = await readGit(['config', '--bool', 'core.ignorecase'], cwd)
  if (ignoreCase.stdout.trim() === 'true') {
    const listed = await readGit(['ls-files', '-s', '-z'], cwd)
    if (listed.exitCode === 0) groups = groupCaseCollisions(parseLsFilesStage(listed.stdout))
  }
  if (stamp) caseGroupCache.set(key, { stamp, groups })
  return groups
}

/** Collisions that touch a changed path — the ones the user is seeing right now. */
async function findCaseCollisions(cwd: string, entries: StatusEntry[]): Promise<CaseCollision[]> {
  const changed = new Set(entries.filter((e) => e.index !== '?').map((e) => e.path.toLowerCase()))
  if (changed.size === 0) return []
  const groups = (await caseCollisionGroups(cwd)).filter((group) => changed.has(group[0].path.toLowerCase()))
  return Promise.all(groups.map((group) => describeCaseCollision(cwd, group)))
}

function countLines(text: string): number | null {
  if (text.includes('\0')) return null
  if (text.length === 0) return 0
  const breaks = text.split('\n').length - 1
  return text.endsWith('\n') ? breaks : breaks + 1
}

/** The name the file really has on disk (any case), as a repo-relative path. */
async function findDiskName(cwd: string, relativePath: string): Promise<string | null> {
  const folder = posix.dirname(relativePath)
  const wanted = posix.basename(relativePath).toLowerCase()
  const names = await readdir(resolveWithinRepo(cwd, folder)).catch(() => [] as string[])
  const found = names.find((name) => name.toLowerCase() === wanted)
  if (!found) return null
  return folder === '.' ? found : `${folder}/${found}`
}

async function diskBlobOf(cwd: string, diskPath: string): Promise<string | null> {
  const hashed = await readGit(['hash-object', '--', diskPath], cwd)
  return hashed.exitCode === 0 ? hashed.stdout.trim() : null
}

async function describeCaseCollision(cwd: string, group: IndexEntry[]): Promise<CaseCollision> {
  const diskPath = await findDiskName(cwd, group[0].path)
  const diskBlob = diskPath ? await diskBlobOf(cwd, diskPath) : null
  const versions = await Promise.all(
    group.map(async (entry) => {
      const content = await readGit(['cat-file', 'blob', entry.blob], cwd)
      return {
        path: entry.path,
        blob: entry.blob,
        mode: entry.mode,
        lines: content.exitCode === 0 ? countLines(content.stdout) : null,
        onDisk: diskBlob === entry.blob
      }
    })
  )
  const diskEdited = diskPath !== null && !versions.some((v) => v.onDisk)
  const diskLines =
    diskEdited && diskPath
      ? countLines(await readFile(resolveWithinRepo(cwd, diskPath), 'utf-8').catch(() => '\0'))
      : null
  return { versions, diskPath, diskEdited, diskLines }
}

/** A rename that only changes case needs a stop in between on a case-insensitive disk. */
async function renameCaseOnly(cwd: string, from: string, to: string): Promise<void> {
  const source = resolveWithinRepo(cwd, from)
  const target = resolveWithinRepo(cwd, to)
  const temp = `${target}.${process.pid}.case-rename`
  await rename(source, temp)
  await rename(temp, target)
}

/**
 * Leaves a single path of a case collision in the index, with the chosen
 * content: one of the versions in the index (`source` is its path) or the
 * file on disk as it is (CASE_COLLISION_DISK_SOURCE). The result is staged,
 * for the user to commit. Every other version is still in the last commit,
 * and disk edits that are in no version go to the OS trash — nothing is lost.
 */
export async function resolveCaseCollision(cwd: string, keepPath: string, source: string): Promise<void> {
  const t = tMain().git
  // Re-read from the index: the screen or the approval card may be stale.
  const listed = await readGit(['ls-files', '-s', '-z', '--', `:(icase,literal)${keepPath}`], cwd)
  throwOnFailure(listed, ['ls-files'])
  const group = parseLsFilesStage(listed.stdout).filter((e) => e.path.toLowerCase() === keepPath.toLowerCase())
  if (group.some((e) => e.stage !== 0)) throw new Error(t.caseCollisionConflicted(keepPath))
  const keep = group.find((e) => e.path === keepPath)
  if (!keep || group.length < 2) throw new Error(t.caseCollisionGone(keepPath))
  const others = group.filter((e) => e !== keep).map((e) => e.path)
  const diskPath = await findDiskName(cwd, keepPath)

  if (source === CASE_COLLISION_DISK_SOURCE) {
    if (!diskPath) throw new Error(t.caseCollisionNoDiskFile(keepPath))
    if (diskPath !== keepPath) await renameCaseOnly(cwd, diskPath, keepPath)
    throwOnFailure(await runGit(['rm', '--cached', '-q', '--', ...others.map(literalPath)], cwd), ['rm', '--cached'])
    throwOnFailure(await runGit(['add', '--', literalPath(keepPath)], cwd), ['add'])
    return
  }

  const chosen = group.find((e) => e.path === source)
  if (!chosen) throw new Error(t.caseCollisionGone(source))
  // Index first: if it fails, the file on disk is still untouched.
  throwOnFailure(await runGit(['rm', '--cached', '-q', '--', ...others.map(literalPath)], cwd), ['rm', '--cached'])
  throwOnFailure(
    await runGit(['update-index', '--cacheinfo', `${chosen.mode},${chosen.blob},${keepPath}`], cwd),
    ['update-index']
  )
  if (diskPath) {
    const target = resolveWithinRepo(cwd, diskPath)
    const diskBlob = await diskBlobOf(cwd, diskPath)
    if (group.some((e) => e.blob === diskBlob)) {
      await rm(target, { force: true })
    } else {
      // Edits that are in no version exist nowhere else.
      try {
        await shell.trashItem(target)
      } catch {
        // Put every version back in the index exactly as it was (not reset to
        // HEAD, which may lack them), so a retry still finds the collision.
        const entries = group.map((e) => `${e.mode} ${e.blob} ${e.stage}\t${e.path}\0`).join('')
        await runGit(['update-index', '-z', '--index-info'], cwd, { stdin: entries })
        throw new Error(t.caseCollisionTrashFailed(diskPath))
      }
    }
  }
  // Writes the chosen blob under the kept name — case included — with the
  // repository's line-ending filters and file mode.
  throwOnFailure(await runGit(['checkout-index', '-f', '--', keepPath], cwd), ['checkout-index'])
}

/**
 * The `## ` record from `git status -b`. Branch names may contain dots
 * (`fix/1.0.0`); the upstream separator is the literal `...`, not the first dot.
 * Detached HEAD is `## HEAD (no branch)`. The first space must not become the
 * branch name — `HEAD` is not a branch, and publishing it would commit onto
 * nothing and then try to push a branch called HEAD.
 */
export function parseStatusBranchHeader(header: string): {
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
} {
  let branch: string | null = null
  let upstream: string | null = null
  if (!header.startsWith('## HEAD (no branch)')) {
    const headerMatch = header.match(/^## (?:No commits yet on )?(.+?)(?:\.\.\.(\S+))?(?:\s|$)/)
    if (headerMatch) {
      branch = headerMatch[1]?.trim() || null
      upstream = headerMatch[2] ?? null
    }
  }
  const aheadMatch = header.match(/ahead (\d+)/)
  const behindMatch = header.match(/behind (\d+)/)
  return {
    branch,
    upstream,
    ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
    behind: behindMatch ? Number(behindMatch[1]) : 0
  }
}

// File names go to git as :(literal) pathspecs: "file[1].txt" is a glob that
// also matches file1.txt, and discarding one would wipe the other.
export async function stageFiles(paths: string[], cwd: string): Promise<void> {
  if (paths.length === 0) return
  throwOnFailure(await runGit(['add', '--', ...paths.map(literalPath)], cwd), ['add'])
}

export async function unstageFiles(paths: string[], cwd: string): Promise<void> {
  if (paths.length === 0) return
  // A staged rename is the new name plus the old one's deletion: unstaging only
  // the new name would leave the deletion staged for the next commit.
  const status = await getStatus(cwd)
  const sources = new Map(status.entries.flatMap((e) => (e.renamedFrom ? [[e.path, e.renamedFrom] as const] : [])))
  const all = [...new Set(paths.flatMap((p) => [p, ...(sources.has(p) ? [sources.get(p) as string] : [])]))].map(literalPath)
  // Before the first commit there is no HEAD to restore from: everything staged is new.
  const hasHead = (await readGit(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd)).exitCode === 0
  const args = hasHead ? ['restore', '--staged', '--', ...all] : ['rm', '--cached', '-f', '-q', '--', ...all]
  throwOnFailure(await runGit(args, cwd), args.slice(0, 2))
}

export async function discardFiles(paths: string[], cwd: string, statusByPath: Map<string, StatusEntry>): Promise<void> {
  const tracked: string[] = []
  const untracked: string[] = []

  for (const path of paths) {
    const entry = statusByPath.get(path)
    if (entry?.worktree === '?' && entry.index === '?') {
      untracked.push(path)
    } else {
      tracked.push(path)
    }
  }

  if (tracked.length > 0) {
    throwOnFailure(await runGit(['restore', '--worktree', '--', ...tracked.map(literalPath)], cwd), ['restore'])
  }
  for (const relativePath of untracked) {
    const target = resolveWithinRepo(cwd, relativePath)
    const stats = await lstat(target).catch(() => null)
    if (!stats) continue
    // A never-committed file has no copy anywhere in git, so a mistaken
    // discard would be unrecoverable — it goes to the OS trash instead
    // (as GitHub Desktop does). Deleted outright only where there is no trash.
    try {
      await shell.trashItem(target)
    } catch {
      await rm(target, { recursive: stats.isDirectory(), force: true })
    }
  }
}

export async function getDiff(path: string, cwd: string, staged: boolean): Promise<string> {
  const args = staged ? ['diff', '--cached', '-U3', '--', literalPath(path)] : ['diff', '-U3', '--', literalPath(path)]
  const result = await readGit(args, cwd)
  throwOnFailure(result, args)
  return result.stdout
}

export async function getStagedDiffAll(cwd: string): Promise<string> {
  const result = await readGit(['diff', '--cached', '-U3'], cwd)
  throwOnFailure(result, ['diff', '--cached'])
  return result.stdout
}

export async function getUnstagedDiffAll(cwd: string): Promise<string> {
  const result = await readGit(['diff', '-U3'], cwd)
  throwOnFailure(result, ['diff'])
  return result.stdout
}

export async function getBranchDiff(cwd: string, base: string, head: string): Promise<string> {
  assertNotOption(base, tMain().git.optionLabel.baseBranch)
  assertNotOption(head, tMain().git.optionLabel.sourceBranch)
  const range = `${base}...${head}`
  const result = await readGit(['diff', range, '-U3'], cwd)
  throwOnFailure(result, ['diff', range])
  return result.stdout
}

/**
 * The commit `paths` would make, built in a private copy of the index: the
 * real one is only read. `env` points git at the copy until `dispose`.
 */
async function buildCommitIndex(
  cwd: string,
  paths: string[]
): Promise<{ target: CommitTarget; env: Record<string, string>; dispose: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'opengitdesktop-commit-'))
  const dispose = (): Promise<void> => rm(dir, { recursive: true, force: true })
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index') }
    const indexPath = await readGit(['rev-parse', '--git-path', 'index'], cwd)
    throwOnFailure(indexPath, ['rev-parse', '--git-path'])
    // No index file yet (nothing was ever staged): the copy starts empty too.
    await copyFile(resolve(cwd, indexPath.stdout.trim()), env.GIT_INDEX_FILE).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
    })
    if (paths.length > 0) {
      throwOnFailure(await runGit(['add', '--', ...paths.map(literalPath)], cwd, { serialize: false, extraEnv: env }), ['add'])
    }
    const tree = await runGit(['write-tree'], cwd, { serialize: false, extraEnv: env })
    throwOnFailure(tree, ['write-tree'])
    const { branch, head } = await readBranchAndHead(cwd)
    return { target: { branch: branch ?? '', head: head ?? '', tree: tree.stdout.trim(), paths }, env, dispose }
  } catch (err) {
    await dispose()
    throw err
  }
}

/** For an approval card: what committing now would record, `paths` staged first. Changes nothing in the repository. */
export async function readCommitTarget(cwd: string, paths: string[]): Promise<CommitTarget> {
  const built = await buildCommitIndex(cwd, paths)
  await built.dispose()
  return built.target
}

/**
 * `expected` (an approved card): rebuilt in a private index and refused unless
 * branch, HEAD and the whole tree are exactly the approved ones — a checkout,
 * pull, file edited or staged while the card waited. Only then are its paths
 * staged and the commit made, so a refusal leaves the index untouched.
 * `guard` runs on the content about to be committed, before anything is staged.
 */
export async function commit(
  summary: string,
  description: string,
  cwd: string,
  expected?: CommitTarget,
  guard?: (indexEnv: Record<string, string>) => Promise<void>
): Promise<void> {
  await enqueue(queueKey(cwd), async () => {
    if (expected) {
      const built = await buildCommitIndex(cwd, expected.paths)
      try {
        const { branch, head, tree } = built.target
        if (branch !== expected.branch || head !== expected.head || tree !== expected.tree) {
          throw new Error(tMain().git.commitTargetChanged)
        }
        await guard?.(built.env)
      } finally {
        await built.dispose()
      }
      if (expected.paths.length > 0) {
        throwOnFailure(await runGit(['add', '--', ...expected.paths.map(literalPath)], cwd, { serialize: false }), ['add'])
      }
    } else {
      await guard?.({})
    }
    // An empty summary is only accepted by the UI to conclude a merge, where git
    // already prepared the message ("Merge remote-tracking branch …").
    if (!summary.trim()) {
      // --cleanup=strip: without an editor git keeps the prepared message's
      // "# Conflicts:" comment lines verbatim in the commit.
      throwOnFailure(await runGit(['commit', '--no-edit', '--cleanup=strip'], cwd, { serialize: false }), ['commit', '--no-edit'])
      return
    }
    const args = ['commit', '-m', summary]
    if (description.trim().length > 0) args.push('-m', description)
    throwOnFailure(await runGit(args, cwd, { serialize: false }), ['commit'])
  })
}

export async function applyPatch(
  cwd: string,
  patch: string,
  options: { cached?: boolean; reverse?: boolean } = {}
): Promise<void> {
  // No --ignore-whitespace: it matches context loosely but writes the patch's own
  // whitespace into the result, which would leave a phantom whitespace change right
  // after staging/discarding a hunk. Every caller mutates the index or the worktree,
  // so the apply must be byte-exact.
  const args = ['apply', '--whitespace=nowarn']
  if (options.cached) args.push('--cached')
  if (options.reverse) args.push('--reverse')
  args.push('-')
  const result = await runGit(args, cwd, { stdin: patch.endsWith('\n') ? patch : `${patch}\n` })
  throwOnFailure(result, args)
}

export async function resetSoftHead(cwd: string): Promise<void> {
  await enqueue(queueKey(cwd), () => resetSoftHeadInQueue(cwd))
}

/** Caller owns the repo queue; nested commands must not enqueue behind it. */
async function resetSoftHeadInQueue(cwd: string): Promise<void> {
  const parent = await readGit(['rev-parse', '--verify', 'HEAD~1'], cwd)
  if (parent.exitCode !== 0) {
    // HEAD~1 also fails on a shallow/grafted clone, where deleting the ref would
    // throw away the whole branch instead of one commit. Only the genuine root
    // commit — HEAD itself having no parents — may take the update-ref path.
    if (!(await isRootCommit(cwd))) {
      throw new Error(tMain().git.undoParentUnavailable)
    }
    throwOnFailure(await runGit(['update-ref', '-d', 'HEAD'], cwd, { serialize: false }), ['update-ref', '-d', 'HEAD'])
    return
  }
  throwOnFailure(await runGit(['reset', '--soft', 'HEAD~1'], cwd, { serialize: false }), ['reset', '--soft'])
}

async function isRootCommit(cwd: string): Promise<boolean> {
  // In a shallow clone the grafted boundary commit looks parentless to rev-list,
  // so rule that out before trusting the parent count.
  const shallow = await readGit(['rev-parse', '--is-shallow-repository'], cwd)
  if (shallow.exitCode !== 0 || shallow.stdout.trim() !== 'false') return false
  const head = await readGit(['rev-parse', '--verify', 'HEAD^{commit}'], cwd)
  if (head.exitCode !== 0) return false
  const roots = await readGit(['rev-list', '--max-parents=0', 'HEAD'], cwd)
  if (roots.exitCode !== 0) return false
  return roots.stdout.trim().split('\n').includes(head.stdout.trim())
}

export async function commitAmend(cwd: string, summary?: string, description?: string): Promise<void> {
  if (!summary?.trim()) {
    // Keeping the existing subject must not silently drop a body the user typed:
    // reuse the current subject and rewrite the message with the new description.
    if (description?.trim()) {
      const subject = await runGit(['log', '-1', '--pretty=%s'], cwd)
      throwOnFailure(subject, ['log', '-1'])
      throwOnFailure(
        await runGit(['commit', '--amend', '-m', subject.stdout.trim(), '-m', description.trim()], cwd),
        ['commit', '--amend']
      )
      return
    }
    throwOnFailure(await runGit(['commit', '--amend', '--no-edit'], cwd), ['commit', '--amend'])
    return
  }
  const args = ['commit', '--amend', '-m', summary.trim()]
  if (description?.trim()) args.push('-m', description.trim())
  throwOnFailure(await runGit(args, cwd), ['commit', '--amend'])
}

export async function getBranches(cwd: string): Promise<BranchInfo[]> {
  // %(worktreepath) names the folder each branch is checked out in: this one
  // for the current branch, another worktree's for a branch git will refuse
  // to check out here.
  let result = await readGit(
    ['branch', '--format=%(HEAD)' + FS + '%(refname:lstrip=2)' + FS + '%(worktreepath)'],
    cwd
  )
  // %(worktreepath) needs git 2.23+; older ones still list the branches, just
  // without knowing which are open elsewhere.
  if (result.exitCode !== 0 && /worktreepath/.test(result.stderr)) {
    result = await readGit(['branch', '--format=%(HEAD)' + FS + '%(refname:lstrip=2)'], cwd)
  }
  throwOnFailure(result, ['branch'])

  return Promise.all(
    result.stdout
      .split('\n')
      .filter(Boolean)
      .map(async (line): Promise<BranchInfo> => {
        const [head, name, worktree] = line.split(FS)
        const isCurrent = head === '*'
        if (isCurrent || !worktree) return { name, isCurrent }
        const worktreePath = normalize(worktree)
        return { name, isCurrent, worktreePath, worktreeMissing: !(await pathExists(worktreePath)) }
      })
  )
}

/** Same folder, whatever the slashes, trailing separator or (on Windows/macOS) case. */
function sameFolder(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const n = normalize(p).replace(/[/\\]+$/, '')
    return process.platform === 'linux' ? n : n.toLowerCase()
  }
  return norm(a) === norm(b)
}

/** Every worktree of the repository open at `cwd`, the main one first. */
export async function listWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  const [list, top] = await Promise.all([
    readGit(['worktree', 'list', '--porcelain'], cwd),
    readGit(['rev-parse', '--show-toplevel'], cwd)
  ])
  throwOnFailure(list, ['worktree', 'list'])
  const current = top.exitCode === 0 ? top.stdout.trim() : cwd
  return Promise.all(
    parseWorktreeList(list.stdout).map(async (w) => {
      const path = normalize(w.path)
      return {
        ...w,
        path,
        isCurrent: sameFolder(path, current),
        // git flags a worktree prunable once its folder is gone; check the disk too.
        missing: w.missing || !(await pathExists(path))
      }
    })
  )
}

/**
 * `git worktree prune`: forgets worktrees whose folder was deleted, which frees
 * their branches for checkout here. Locked worktrees are kept. Returns the
 * folders it forgot.
 */
export async function pruneWorktrees(cwd: string): Promise<string[]> {
  const before = await listWorktrees(cwd)
  const args = ['worktree', 'prune']
  throwOnFailure(await runGit(args, cwd), args)
  const after = new Set((await listWorktrees(cwd)).map((w) => w.path))
  return before.filter((w) => !after.has(w.path)).map((w) => w.path)
}

export async function createBranch(name: string, cwd: string, checkout: boolean, from?: string): Promise<void> {
  assertNotOption(name, tMain().git.optionLabel.branchName)
  if (from) assertNotOption(from, tMain().git.optionLabel.sourceBranch)
  const args = checkout ? ['checkout', '-b', name] : ['branch', name]
  if (from) args.push(from)
  throwOnFailure(await runGit(args, cwd), args)
}

/**
 * Remote-tracking branches (origin/foo), minus the symbolic origin/HEAD. Used
 * to offer branches that exist on the remote but were never checked out here.
 */
export async function getRemoteBranches(cwd: string): Promise<string[]> {
  const result = await readGit(['branch', '-r', '--format=%(refname:lstrip=2)%09%(symref)'], cwd)
  throwOnFailure(result, ['branch', '-r'])
  return result.stdout
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([name, symref]) => name && !symref && name.includes('/'))
    .map(([name]) => name)
}

/**
 * Creates the local branch tracking `remoteBranch` (`origin/feature`) and
 * switches to it. `git checkout --track` names the local branch after the
 * part following the first slash, so `upstream/main` would collide with an
 * existing `main` and be refused. In that case the local branch keeps the
 * full remote name (`upstream/main`), which is a different ref. `origin/*`
 * keeps the old refusal: a local `feature` already is that branch.
 */
export async function checkoutRemoteBranch(remoteBranch: string, cwd: string): Promise<SwitchBranchResult> {
  assertNotOption(remoteBranch, tMain().git.optionLabel.remoteBranch)
  const slash = remoteBranch.indexOf('/')
  const remoteName = slash === -1 ? '' : remoteBranch.slice(0, slash)
  const short = slash === -1 ? remoteBranch : remoteBranch.slice(slash + 1)
  const shortTaken = short !== remoteBranch && (await refExists(cwd, `refs/heads/${short}`))
  if (shortTaken && remoteName !== 'origin') {
    if (await refExists(cwd, `refs/heads/${remoteBranch}`)) return runCheckout(['checkout', remoteBranch], cwd)
    // The start point is the full remote-tracking ref, so a local name equal
    // to `upstream/main` is not read as the remote ref itself.
    return runCheckout(['checkout', '-b', remoteBranch, '--track', `refs/remotes/${remoteBranch}`], cwd)
  }
  return runCheckout(['checkout', '--track', remoteBranch], cwd)
}

/**
 * A checkout blocked by local changes comes back as data, not an error, so the
 * UI can offer to stash them. LC_ALL=C keeps git's message in English, which
 * is what parseCheckoutBlockers reads; any other failure still throws.
 */
async function runCheckout(args: string[], cwd: string): Promise<SwitchBranchResult> {
  const result = await runGit(args, cwd, { extraEnv: { LC_ALL: 'C', LANGUAGE: 'C' } })
  if (result.exitCode === 0) return { switched: true }
  const blockingFiles = parseCheckoutBlockers(result.stderr)
  if (blockingFiles) return { switched: false, blockingFiles }
  const inWorktree = parseWorktreeConflict(result.stderr)
  if (inWorktree) return { switched: false, worktreePath: normalize(inWorktree.path) }
  throwOnFailure(result, args)
  return { switched: true }
}

/**
 * `-d` refuses a branch that is not merged into its upstream/HEAD, which is the
 * safety net the UI relies on; `force` (-D) is only sent after the user
 * explicitly confirms losing those commits.
 */
export async function deleteBranch(name: string, cwd: string, force: boolean): Promise<void> {
  assertNotOption(name, tMain().git.optionLabel.branchName)
  const args = ['branch', force ? '-D' : '-d', name]
  throwOnFailure(await runGit(args, cwd), args)
}

export async function renameBranch(oldName: string, newName: string, cwd: string): Promise<void> {
  assertNotOption(oldName, tMain().git.optionLabel.branchName)
  assertNotOption(newName, tMain().git.optionLabel.newBranchName)
  const args = ['branch', '-m', oldName, newName]
  throwOnFailure(await runGit(args, cwd), args)
}

/**
 * Removes the branch from origin (e.g. after its pull request was merged).
 * With `expectedTip`, only while origin still has exactly that commit: a push
 * made after the last fetch makes git refuse instead of deleting it unseen.
 */
export async function deleteRemoteBranch(name: string, cwd: string, expectedTip?: string): Promise<void> {
  assertNotOption(name, tMain().git.optionLabel.branchName)
  const extraEnv = await buildAuthEnv(await getRemoteUrl(cwd))
  const args = ['push', ...(expectedTip ? [`--force-with-lease=refs/heads/${name}:${expectedTip}`] : []), 'origin', '--delete', name]
  const result = await runGit(args, cwd, { extraEnv })
  // Already gone there (GitHub deletes merged branches): only the stale origin/<name> is left.
  if (result.exitCode !== 0 && /remote ref does not exist/i.test(result.stderr)) {
    await runGit(['branch', '-d', '-r', `origin/${name}`], cwd)
    return
  }
  throwOnFailure(result, args)
}

export async function switchBranch(name: string, cwd: string): Promise<SwitchBranchResult> {
  assertNotOption(name, tMain().git.optionLabel.branchName)
  // The trailing -- makes git take the name as a branch only: without it, a
  // name that is also a file or folder restores that path from the index
  // (dropping its uncommitted edits) and exits 0 without switching.
  return runCheckout(['checkout', name, '--'], cwd)
}

// %b (body) is everything after the subject's blank line — the bullet-list
// description AI-generated commits carry, which the History view needs to
// show alongside the one-line summary.
const LOG_FORMAT_FIELDS = ['%H', '%h', '%an', '%ae', '%aI', '%s', '%b']

function parseCommitRecords(stdout: string): CommitSummary[] {
  return stdout
    .split(RS)
    .map((record) => record.replace(/^\n/, ''))
    .filter((record) => record.trim().length > 0)
    .map((record) => {
      const [hash, shortHash, authorName, authorEmail, date, summary, body] = record.split(FS)
      return { hash, shortHash, authorName, authorEmail, date, summary, body: (body ?? '').trim() }
    })
}

/**
 * Commits whose message has a term as a word, newest first, `wanted` at most.
 * git's --grep finds a term anywhere ("ai" in "mais"): it gathers candidates,
 * with or without accents, and messageMentions keeps the words. A window full
 * of candidates that aren't grows fourfold, so a common word inside others
 * never hides the commit that has it; going deeper costs about one more walk.
 */
async function commitsMentioning(cwd: string, terms: string[], wanted: number): Promise<{ commits: CommitSummary[]; failed: GitResult | null }> {
  const grep = ['-i', '-E', ...terms.map((term) => `--grep=${accentInsensitivePattern(term)}`)]
  for (let window = wanted * 5; ; window *= 4) {
    const result = await readGit(['log', '-n', String(window), ...grep, `--pretty=format:${LOG_FORMAT_FIELDS.join(FS)}${RS}`, 'HEAD'], cwd)
    if (result.exitCode !== 0) return { commits: [], failed: result }
    const candidates = parseCommitRecords(result.stdout)
    const commits = candidates.filter((c) => messageMentions(`${c.summary}\n${c.body}`, terms))
    // Fewer candidates than the window: git went through the whole history.
    if (commits.length >= wanted || candidates.length < window) return { commits: commits.slice(0, wanted), failed: null }
  }
}

/**
 * search_history's heavy lifting: commits of the current branch that mention a
 * term in their message, or changed a folder or file whose name is one. The
 * model sends only the words; the paths are found here, from the repository's
 * own file list. Newest first.
 */
export async function searchHistory(cwd: string, query: string, limit = 15): Promise<HistorySearchResult> {
  const terms = searchTerms(query)
  if (terms.length === 0) return { terms, paths: [], pathsCut: false, hits: [] }
  const { paths, cut } = matchingPaths(await listRepoFiles(cwd), terms)
  // Twice the limit from each side: merged and cut to the newest, neither crowds out the other.
  const take = String(limit * 2)
  const format = `${RS}${LOG_FORMAT_FIELDS.join(FS)}${GS}`
  const byMessage = commitsMentioning(cwd, terms, limit * 2)
  const byPath =
    paths.length > 0
      ? // core.quotePath=false: "ai/histórico.ts" comes as is, not as "ai/hist\303\263rico.ts".
        readGit(['-c', 'core.quotePath=false', 'log', '-n', take, `--pretty=format:${format}`, '--name-only', 'HEAD', '--', ...paths.map(literalPath)], cwd)
      : null
  const [messages, pathResult] = await Promise.all([byMessage, byPath])
  for (const result of [messages.failed, pathResult]) {
    if (!result || result.exitCode === 0) continue
    if (/does not have any commits yet|unknown revision|bad revision|ambiguous argument 'HEAD'/i.test(result.stderr)) {
      return { terms, paths, pathsCut: cut, hits: [] }
    }
    throwOnFailure(result, ['log'])
  }
  const hits = new Map<string, HistorySearchHit>()
  for (const commit of messages.commits) hits.set(commit.hash, { commit, byMessage: true, files: [] })
  for (const { commit, stat } of pathResult ? parseStatRecords(pathResult.stdout) : []) {
    const files = stat.split('\n').map((line) => line.trim()).filter(Boolean)
    // A merge lists no files of its own: it only brought in commits that are listed themselves.
    if (files.length === 0) continue
    const hit = hits.get(commit.hash)
    if (hit) hit.files = files
    else hits.set(commit.hash, { commit, byMessage: false, files })
  }
  // %aI carries each author's offset: compared as text, 22:00-03:00 would come before 00:30+00:00 of the next day.
  const newest = [...hits.values()].sort((a, b) => Date.parse(b.commit.date) - Date.parse(a.commit.date)).slice(0, limit)
  return { terms, paths, pathsCut: cut, hits: newest }
}

export async function getLog(cwd: string, limit = 100, path?: string): Promise<CommitSummary[]> {
  const format = LOG_FORMAT_FIELDS.join(FS)
  const args = ['log', `--pretty=format:${format}${RS}`, `-n`, String(limit)]
  if (path?.trim()) args.push('--', literalPath(path.trim()))
  const result = await readGit(args, cwd)
  if (result.exitCode !== 0) {
    // Empty repo with no commits yet is not an error condition for the UI.
    if (/does not have any commits yet|unknown revision/i.test(result.stderr)) return []
    throwOnFailure(result, ['log'])
  }

  return parseCommitRecords(result.stdout)
}

export async function getCommitDetails(cwd: string, ref: string): Promise<CommitDetails | null> {
  // The AI agent's read_commit tool passes a model-chosen ref here with no
  // approval step, and `git show --output=<file>` writes an arbitrary file.
  assertNotOption(ref, tMain().git.labels.commitRef)
  const format = [...LOG_FORMAT_FIELDS, '%P'].join(FS)
  const result = await readGit(['show', '-s', `--pretty=format:${format}${RS}`, ref], cwd)
  if (result.exitCode !== 0) {
    if (/unknown revision|bad revision|ambiguous argument/i.test(result.stderr)) return null
    throwOnFailure(result, ['show'])
  }

  const record = result.stdout.split(RS)[0]?.replace(/^\n/, '') ?? ''
  if (!record.trim()) return null

  const [hash, shortHash, authorName, authorEmail, date, summary, body, parents] = record.split(FS)
  return {
    hash,
    shortHash,
    authorName,
    authorEmail,
    date,
    summary,
    body: (body ?? '').trim(),
    parents: (parents ?? '').trim().split(/\s+/).filter(Boolean)
  }
}

// `git show` on a merge commit produces no diff/name-status by default —
// --diff-merges=first-parent (git >= 2.31) makes it behave like a normal
// commit's diff against its first parent. Older git rejects the flag, so
// fall back to the plain invocation (empty diff for merges, same as before).
async function runShowWithMergeDiff(args: string[], cwd: string): Promise<GitResult> {
  const withFlag = await readGit(['show', '--diff-merges=first-parent', ...args], cwd)
  if (withFlag.exitCode === 0 || !/unknown option|diff-merges/i.test(withFlag.stderr)) return withFlag
  return readGit(['show', ...args], cwd)
}

export async function getCommitFiles(hash: string, cwd: string): Promise<CommitFile[]> {
  assertNotOption(hash, tMain().git.labels.commitRef)
  // -z: names come raw (no "a\303\247..." quoting of non-ASCII) and a rename
  // is three records (status, old, new) instead of one tab-joined line.
  const result = await runShowWithMergeDiff(['--name-status', '-z', '--pretty=format:', hash], cwd)
  throwOnFailure(result, ['show'])

  const parts = result.stdout.split('\0')
  const files: CommitFile[] = []
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i].trim()
    if (!status) continue
    if (status[0] === 'R' || status[0] === 'C') {
      files.push({ status, oldPath: parts[i + 1], path: parts[i + 2] })
      i += 2
    } else {
      files.push({ status, path: parts[++i] })
    }
  }
  return files
}

export async function getCommitPatch(cwd: string, ref: string): Promise<string> {
  assertNotOption(ref, tMain().git.labels.commitRef)
  const result = await runShowWithMergeDiff(['-U3', '--pretty=format:', ref], cwd)
  throwOnFailure(result, ['show'])
  return result.stdout
}

export async function getCommitDiff(hash: string, path: string, cwd: string): Promise<string> {
  assertNotOption(hash, tMain().git.labels.commitRef)
  // Same first-parent handling as getCommitPatch/getCommitFiles — a plain
  // `git show` on a merge commit prints no diff at all.
  const result = await runShowWithMergeDiff(['-U3', '--pretty=format:', hash, '--', literalPath(path)], cwd)
  throwOnFailure(result, ['show'])
  return result.stdout
}

/**
 * The remote's URL, or null. `strict` keeps null for a repository without that remote (git exits 2) and
 * throws when the folder could not be read at all (128: not there, not a repository, refused), which a
 * caller that remembers the answer must not take for "no remote".
 */
export async function getRemoteUrl(cwd: string, remoteName = 'origin', strict = false): Promise<string | null> {
  assertNotOption(remoteName, tMain().git.optionLabel.remoteName)
  const result = await readGit(['remote', 'get-url', remoteName], cwd)
  if (strict && result.exitCode !== 0 && result.exitCode !== 2) throw new Error(result.stderr.trim() || `git remote get-url: ${result.exitCode}`)
  if (result.exitCode !== 0) return null
  return result.stdout.trim() || null
}

async function readConfigValue(cwd: string, key: string, scope: 'local' | 'global'): Promise<string | null> {
  const result = await readGit(['config', `--${scope}`, '--get', key], cwd)
  // git config sai com código 1 quando a chave não existe naquele escopo — não é falha.
  if (result.exitCode !== 0) return null
  return result.stdout.trim() || null
}

export async function getGitIdentity(cwd: string): Promise<{ local: GitIdentity; global: GitIdentity }> {
  const [localName, localEmail, globalName, globalEmail] = await Promise.all([
    readConfigValue(cwd, 'user.name', 'local'),
    readConfigValue(cwd, 'user.email', 'local'),
    readConfigValue(cwd, 'user.name', 'global'),
    readConfigValue(cwd, 'user.email', 'global')
  ])
  return { local: { name: localName, email: localEmail }, global: { name: globalName, email: globalEmail } }
}

export async function setGitIdentity(
  cwd: string,
  scope: 'local' | 'global',
  values: { name?: string; email?: string }
): Promise<void> {
  // Interpolated into the option: "file=<path>" would write any config file.
  if (scope !== 'local' && scope !== 'global') throw new Error(tMain().git.invalidValue(String(scope)))
  if (values.name) throwOnFailure(await runGit(['config', `--${scope}`, 'user.name', values.name], cwd), ['config'])
  if (values.email) throwOnFailure(await runGit(['config', `--${scope}`, 'user.email', values.email], cwd), ['config'])
}

export async function fetchRemote(cwd: string): Promise<void> {
  const extraEnv = await buildAuthEnv(await getRemoteUrl(cwd))
  // --prune drops origin/* refs of branches deleted on the remote (by a merged
  // PR, a teammate), which otherwise linger in the branch menu forever.
  throwOnFailure(await runGit(['fetch', '--prune'], cwd, { extraEnv }), ['fetch'])
}

// Non-destructive check for incoming commits — updates no local state,
// unlike fetchRemote(). Ported from AiToolService's "check_incoming_commits" tool.
export async function fetchDryRun(cwd: string): Promise<GitResult> {
  const extraEnv = await buildAuthEnv(await getRemoteUrl(cwd))
  return runGit(['fetch', '--dry-run'], cwd, { extraEnv })
}

// Pull/merge can legitimately "fail" with exit code 1 when there are
// conflicts — that is not a process error, it is a valid state the UI
// surfaces via getStatus() afterwards, so callers must not throw here.
export async function pull(cwd: string): Promise<GitResult> {
  const extraEnv = await buildAuthEnv(await getRemoteUrl(cwd))
  return runGit(['pull'], cwd, { extraEnv })
}

// The remote's default branch practically never changes for a given clone, and
// resolving it can cost a network round-trip, so successful answers are
// memoized for the lifetime of the process (failures are not, so a repo checked
// while offline can still resolve later).
const defaultBranchCache = new Map<string, string>()

async function readOriginHead(cwd: string): Promise<string | null> {
  const result = await readGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], cwd)
  if (result.exitCode !== 0) return null
  const value = result.stdout.trim() // "origin/main"
  return (value.startsWith('origin/') ? value.slice('origin/'.length) : value) || null
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  const result = await readGit(['rev-parse', '--verify', '--quiet', ref], cwd)
  return result.exitCode === 0
}

/**
 * Remote default branch name ('main', 'master', …) without the `origin/` prefix.
 * Nothing guarantees refs/remotes/origin/HEAD exists — `--single-branch` clones
 * and clones made by older git often lack it — so this falls back to asking the
 * remote, then to probing the conventional names.
 */
export async function resolveDefaultBranch(cwd: string): Promise<string | null> {
  const key = queueKey(cwd)
  const cached = defaultBranchCache.get(key)
  if (cached) return cached

  let name = await readOriginHead(cwd)

  if (!name) {
    // Asks the remote and writes refs/remotes/origin/HEAD, so at most one
    // network round-trip per repo per process.
    const extraEnv = await buildAuthEnv(await getRemoteUrl(cwd))
    await runGit(['remote', 'set-head', 'origin', '--auto'], cwd, { extraEnv })
    name = await readOriginHead(cwd)
  }

  if (!name) {
    for (const candidate of ['main', 'master']) {
      if (await refExists(cwd, `refs/remotes/origin/${candidate}`)) {
        name = candidate
        break
      }
    }
  }

  if (name) defaultBranchCache.set(key, name)
  return name
}

// `rev-list --left-right --count A...B` prints "<ahead>\t<behind>" — both
// counts from a single invocation.
async function countAheadBehind(
  cwd: string,
  left: string,
  right: string
): Promise<{ ahead: number; behind: number } | null> {
  const result = await readGit(['rev-list', '--left-right', '--count', `${left}...${right}`], cwd)
  if (result.exitCode !== 0) return null
  const [ahead, behind] = result.stdout.trim().split(/\s+/).map(Number)
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return null
  return { ahead, behind }
}

export function firstErrorLine(value: string, fallback: string): string {
  const line = value
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  return line || fallback
}

/**
 * How far this repo sits from `origin/<default branch>`. With `fetch: true` it
 * refreshes the remote-tracking refs first (working tree untouched), which is
 * what makes the counts trustworthy — `fetch --dry-run` never updates them.
 */
/**
 * The Start screen re-checks every recent repository every few seconds. Two of
 * its git calls rarely change between ticks, so they are kept briefly:
 * - the origin URL, until .git/config changes (adding, removing or re-pointing
 *   a remote always rewrites it; a worktree, whose .git is a file, is simply
 *   not cached);
 * - the ahead/behind counts, keyed by the exact commits compared and computed
 *   from those same object ids — one for-each-ref replaces three
 *   rev-list/rev-parse calls until any of those refs moves.
 * git status itself is never cached: it is what sees files edited elsewhere.
 */
const remoteUrlCache = new Map<string, { url: string | null; stamp: string }>()
const defaultComparisonCache = new Map<string, { key: string; result: DefaultComparison }>()

interface DefaultComparison {
  vsHead: { ahead: number; behind: number } | null
  hasLocalDefault: boolean
  vsLocalDefault: { ahead: number; behind: number } | null
}

export async function getRemoteUrlForPolling(cwd: string): Promise<string | null> {
  const key = queueKey(cwd)
  let stamp: string | null = null
  try {
    const config = await stat(join(cwd, '.git', 'config'))
    stamp = `${config.mtimeMs}:${config.size}`
  } catch {
    stamp = null
  }
  const cached = remoteUrlCache.get(key)
  if (stamp && cached?.stamp === stamp) return cached.url
  const url = await getRemoteUrl(cwd)
  if (stamp) remoteUrlCache.set(key, { url, stamp })
  else remoteUrlCache.delete(key)
  return url
}

async function compareWithDefault(
  cwd: string,
  currentBranch: string | null | undefined,
  localRef: string,
  remoteRef: string
): Promise<DefaultComparison> {
  const cacheKey = queueKey(cwd)
  const headRef = currentBranch && currentBranch !== 'HEAD' ? `refs/heads/${currentBranch}` : null
  let fingerprint: string | null = null
  let ids: Map<string, string> | null = null
  if (headRef) {
    const refs = [...new Set([headRef, localRef, remoteRef])]
    const listed = await readGit(['for-each-ref', '--format=%(refname) %(objectname)', ...refs], cwd)
    if (listed.exitCode === 0) {
      // for-each-ref matches by prefix, so keep exact names only.
      const found = new Map<string, string>()
      for (const line of listed.stdout.split('\n')) {
        const [name, id] = line.trim().split(' ')
        if (name && id && refs.includes(name)) found.set(name, id)
      }
      // Unborn current branch: nothing stable to key on.
      if (found.has(headRef)) {
        ids = found
        fingerprint = [headRef, localRef, remoteRef].map((r) => `${r}=${found.get(r) ?? '-'}`).join(' ')
      }
    }
  }
  const cached = defaultComparisonCache.get(cacheKey)
  if (fingerprint && cached?.key === fingerprint) return cached.result

  if (ids && headRef && fingerprint) {
    // Count against the very ids the key was built from, so a ref moving
    // mid-check can never file new counts under the old key.
    const head = ids.get(headRef) as string
    const remote = ids.get(remoteRef) ?? remoteRef
    const local = ids.get(localRef)
    const [vsHead, vsLocalDefault] = await Promise.all([
      countAheadBehind(cwd, head, remote),
      local ? countAheadBehind(cwd, local, remote) : Promise.resolve(null)
    ])
    const result = { vsHead, hasLocalDefault: Boolean(local), vsLocalDefault }
    defaultComparisonCache.set(cacheKey, { key: fingerprint, result })
    return result
  }

  // Detached or unborn HEAD: the uncached path. A missing local default just
  // makes its rev-list fail (null), so all three can run at once.
  const [vsHead, hasLocalDefault, vsLocalDefaultRaw] = await Promise.all([
    countAheadBehind(cwd, 'HEAD', remoteRef),
    refExists(cwd, localRef),
    countAheadBehind(cwd, localRef, remoteRef)
  ])
  defaultComparisonCache.delete(cacheKey)
  return { vsHead, hasLocalDefault, vsLocalDefault: hasLocalDefault ? vsLocalDefaultRaw : null }
}

/** HEAD's subject and committer date, or null on an unborn branch. */
async function readLastCommit(cwd: string): Promise<{ subject: string; date: string } | null> {
  const result = await readGit(['log', '-1', '--format=%cI%x00%s', 'HEAD', '--'], cwd)
  if (result.exitCode !== 0) return null
  const [date, subject] = result.stdout.trim().split('\0')
  return date ? { date, subject: subject ?? '' } : null
}

export async function getRepoUpdateStatus(
  cwd: string,
  options?: { fetch?: boolean }
): Promise<RepoUpdateStatus> {
  // Both are read-only and skip the repo queue, so they can overlap.
  const [status, remoteUrl, lastCommit] = await Promise.all([
    getStatus(cwd),
    getRemoteUrlForPolling(cwd),
    readLastCommit(cwd)
  ])
  const common = {
    lastCommit,
    branch: status.branch,
    defaultBranch: null as string | null,
    behindDefault: 0,
    aheadOfDefault: 0,
    hasLocalDefault: false,
    localDefaultBehind: 0,
    localDefaultAhead: 0,
    ahead: status.ahead,
    behind: status.behind,
    localChanges: status.entries.length,
    canFastForward: false
  }

  if (!remoteUrl) {
    return { ...common, state: 'noRemote', message: tMain().git.noRemote }
  }

  if (options?.fetch) {
    try {
      await fetchRemote(cwd)
    } catch (err) {
      return {
        ...common,
        state: 'failed',
        message: firstErrorLine(err instanceof Error ? err.message : String(err), tMain().git.fetchFailed)
      }
    }
  }

  const defaultBranch = await resolveDefaultBranch(cwd)
  if (!defaultBranch) {
    return {
      ...common,
      state: 'noDefaultBranch',
      message: tMain().git.noDefaultBranchDetected
    }
  }

  const remoteRef = `refs/remotes/origin/${defaultBranch}`
  const localRef = `refs/heads/${defaultBranch}`
  const { vsHead, hasLocalDefault, vsLocalDefault } = await compareWithDefault(cwd, status.branch, localRef, remoteRef)

  const behindDefault = vsHead?.behind ?? 0
  const localDefaultBehind = vsLocalDefault?.behind ?? 0
  const localDefaultAhead = vsLocalDefault?.ahead ?? 0
  const canFastForward = localDefaultBehind > 0 && localDefaultAhead === 0

  const diverged = localDefaultBehind > 0 && localDefaultAhead > 0
  const state: RepoUpdateStatus['state'] = diverged ? 'diverged' : behindDefault > 0 ? 'behind' : 'upToDate'
  // Without a local default branch there is nothing to fast-forward, so the
  // card offers no checkbox and no action — saying only "N commits atrás"
  // would leave the user staring at a warning with no way to act on it.
  const t = tMain().git
  const behindMessage =
    t.behindDefault(behindDefault, defaultBranch) + (hasLocalDefault ? '' : t.noLocalDefaultToAdvance(defaultBranch))

  const message = diverged
    ? t.localDefaultDivergedDetail(defaultBranch, localDefaultAhead, localDefaultBehind)
    : behindDefault > 0
      ? behindMessage
      : t.upToDateWith(defaultBranch)

  return {
    ...common,
    state,
    message,
    defaultBranch,
    behindDefault,
    aheadOfDefault: vsHead?.ahead ?? 0,
    hasLocalDefault,
    localDefaultBehind,
    localDefaultAhead,
    canFastForward
  }
}

// Explicit base first as typed, then the remote's view of it (what PRs merge
// into), then the local branch. Without a remote, falls back to main/master.
async function resolveIntegrationBase(cwd: string, requested?: string): Promise<{ ref: string; label: string }> {
  const wanted = requested?.trim()
  if (wanted) assertNotOption(wanted, tMain().git.optionLabel.baseBranch)
  const names = wanted ? [wanted] : [(await resolveDefaultBranch(cwd)) ?? 'main', 'master']

  for (const name of names) {
    for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`]) {
      if (await refExists(cwd, ref)) return { ref, label: ref.replace(/^refs\/(heads|remotes)\//, '') }
    }
  }
  throw new Error(tMain().git.baseBranchNotFound(names[0]))
}

// `git patch-id` hashes a diff independently of the commit carrying it, so the
// same changes hash the same after a squash or rebase merge. --verbatim, not
// --stable: --stable ignores whitespace, which would call a branch whose
// remaining changes are whitespace-only "integrated" — and let it be deleted.
// Returns patch-id → commit hash (all zeros when fed a plain diff).
async function patchIds(cwd: string, patch: string): Promise<Map<string, string>> {
  const ids = new Map<string, string>()
  if (!patch.trim()) return ids
  const result = await runGit(['patch-id', '--verbatim'], cwd, { serialize: false, stdin: patch })
  if (result.exitCode !== 0) return ids
  for (const line of result.stdout.split('\n')) {
    const [id, commit] = line.trim().split(/\s+/)
    if (id && commit) ids.set(id, commit)
  }
  return ids
}

// How far back on the base to look for a squash/rebase of a branch. A branch
// forked thousands of commits ago would otherwise pull a huge `log -p`.
const EQUIVALENCE_SCAN_LIMIT = 500

/**
 * Which branches (local, plus remote ones never checked out here) still carry
 * work the base branch lacks. Pure reads against the refs as of the last
 * fetch. A branch whose commits git does not find on the base is still
 * reported as 'equivalent' when its changes landed there by squash or rebase.
 */
export async function getBranchIntegration(
  cwd: string,
  base?: string,
  /** Inspect just this local branch — what the delete check needs. */
  onlyLocal?: string
): Promise<BranchIntegrationReport> {
  const baseRef = await resolveIntegrationBase(cwd, base)
  const baseShort = baseRef.label.replace(/^origin\//, '')

  const result = await readGit(
    [
      'for-each-ref',
      `--format=%(refname)${FS}%(refname:lstrip=2)${FS}%(HEAD)${FS}%(symref)${FS}%(upstream:lstrip=2)${FS}%(upstream:track)${FS}%(objectname:short)${FS}%(committerdate:short)${FS}%(subject)`,
      'refs/heads',
      'refs/remotes'
    ],
    cwd
  )
  throwOnFailure(result, ['for-each-ref'])

  const refs = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref, name, head, symref, upstream, track, tip, date, subject] = line.split(FS)
      return { ref, name, head, symref, upstream, track, tip, date, subject }
    })
  const localNames = new Set(refs.filter((r) => r.ref.startsWith('refs/heads/')).map((r) => r.name))

  const localTipByName = new Map(refs.filter((r) => r.ref.startsWith('refs/heads/')).map((r) => [r.name, r.tip]))
  const candidates = refs.filter((r) => {
    if (onlyLocal !== undefined) return r.ref === `refs/heads/${onlyLocal}`
    if (r.symref || r.ref === baseRef.ref) return false
    if (r.ref.startsWith('refs/heads/')) return r.name !== baseShort
    // Remote: `origin/feature` is the local `feature` looked at from the other
    // side, so it is not a second branch. `upstream/feature` is, unless it
    // points at the same commit — a fork's main can be ahead of origin/main
    // while sharing the short name.
    const slash = r.name.indexOf('/')
    const remoteName = slash === -1 ? '' : r.name.slice(0, slash)
    const branchName = slash === -1 ? r.name : r.name.slice(slash + 1)
    if (localNames.has(r.name)) return false
    if (refs.some((local) => local.ref.startsWith('refs/heads/') && local.upstream === r.name)) return false
    if (remoteName === 'origin' && (branchName === baseShort || localNames.has(branchName))) return false
    const localTip = localTipByName.get(branchName)
    if (localTip && localTip === r.tip) return false
    return true
  })

  // Several branches usually fork from the same base commit — scan it once.
  const baseScans = new Map<string, Promise<Map<string, string>>>()
  const basePatchIds = (mergeBase: string): Promise<Map<string, string>> => {
    let scan = baseScans.get(mergeBase)
    if (!scan) {
      scan = readGit(
        ['log', '-p', '--no-merges', '--no-color', '--no-ext-diff', `--max-count=${EQUIVALENCE_SCAN_LIMIT}`, `${mergeBase}..${baseRef.ref}`],
        cwd
      ).then((r) => (r.exitCode === 0 ? patchIds(cwd, r.stdout) : new Map()))
      baseScans.set(mergeBase, scan)
    }
    return scan
  }

  const findEquivalent = async (ref: string, ahead: number): Promise<string | undefined> => {
    const mergeBase = await readGit(['merge-base', baseRef.ref, ref], cwd)
    if (mergeBase.exitCode !== 0) return undefined // unrelated histories
    const onBase = await basePatchIds(mergeBase.stdout.trim())
    if (onBase.size === 0) return undefined

    // Squash merge: the branch's whole diff matches one base commit.
    const whole = await readGit(['diff', '--no-color', '--no-ext-diff', mergeBase.stdout.trim(), ref], cwd)
    for (const id of (await patchIds(cwd, whole.stdout)).keys()) {
      if (onBase.has(id)) return onBase.get(id)
    }

    // Rebase merge / cherry-pick: each commit has its own twin on the base.
    // Needs every commit of the branch — a capped log could miss the one
    // without a twin — so very long branches just stay 'unmerged'.
    if (ahead > EQUIVALENCE_SCAN_LIMIT) return undefined
    const own = await readGit(['log', '-p', '--no-merges', '--no-color', '--no-ext-diff', `${baseRef.ref}..${ref}`], cwd)
    const ownIds = [...(await patchIds(cwd, own.stdout)).keys()]
    if (ownIds.length > 0 && ownIds.every((id) => onBase.has(id))) return onBase.get(ownIds[ownIds.length - 1])
    return undefined
  }

  const inspect = async (r: (typeof candidates)[number]): Promise<BranchIntegration> => {
    const counts = await countAheadBehind(cwd, r.ref, baseRef.ref)
    const ahead = counts?.ahead ?? 0
    const equivalentCommit = ahead > 0 ? await findEquivalent(r.ref, ahead) : undefined
    return {
      name: r.name,
      remoteOnly: r.ref.startsWith('refs/remotes/'),
      isCurrent: r.head === '*',
      upstream: r.upstream || null,
      upstreamGone: r.track === '[gone]',
      ahead,
      behind: counts?.behind ?? 0,
      tip: r.tip,
      lastCommitDate: r.date,
      lastCommitSummary: r.subject,
      state: ahead === 0 ? 'merged' : equivalentCommit ? 'equivalent' : 'unmerged',
      equivalentCommit: equivalentCommit?.slice(0, 7)
    }
  }

  // A few at a time: a repo with dozens of branches would otherwise spawn
  // several git processes per branch all at once.
  // Pre-sized on purpose: parallel workers write their result into its own slot.
  // oxlint-disable-next-line unicorn/no-new-array
  const branches: BranchIntegration[] = new Array(candidates.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < candidates.length) {
      const index = next++
      branches[index] = await inspect(candidates[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, candidates.length) }, worker))

  const defaultBranch = await resolveDefaultBranch(cwd)
  const protectedNames = [...new Set([...ALWAYS_PROTECTED_BRANCHES, baseShort, defaultBranch].filter(Boolean).map((n) => n!.toLowerCase()))]
  return { base: baseRef.label, protectedNames, branches }
}

// Never deletable through the agent, whatever it was asked — on top of the
// base and the remote's default branch, which are added per repo.
const ALWAYS_PROTECTED_BRANCHES = ['main', 'master']

const DELETE_CHECK_COMMIT_LIMIT = 10

/**
 * What deleting a local branch would lose, measured against the same base the
 * integration report uses: whether its work is already there (merged, or
 * squash/rebase-equivalent) and, when it is not, which commits are missing
 * and whether they exist anywhere but this machine.
 */
export async function getBranchDeleteCheck(cwd: string, name: string): Promise<BranchDeleteCheck> {
  assertNotOption(name, tMain().git.optionLabel.branchName)
  const report = await getBranchIntegration(cwd, undefined, name)
  const branch = report.branches[0]
  if (!branch) throw new Error(tMain().git.notALocalBranch(name))
  const ref = `refs/heads/${name}`

  let missingCommits: BranchDeleteCheck['missingCommits'] = []
  if (branch.state === 'unmerged') {
    const log = await readGit(
      ['log', `--max-count=${DELETE_CHECK_COMMIT_LIMIT}`, `--format=%h${FS}%cs${FS}%s`, `${report.base}..${ref}`, '--'],
      cwd
    )
    if (log.exitCode === 0) {
      missingCommits = log.stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [hash, date, summary] = line.split(FS)
          return { hash, date, summary }
        })
    }
  }

  let localOnly: number | null = null
  if (branch.upstream && !branch.upstreamGone) {
    const count = await readGit(['rev-list', '--count', ref, '--not', report.base, `refs/remotes/${branch.upstream}`, '--'], cwd)
    if (count.exitCode === 0) localOnly = Number(count.stdout.trim())
  }

  // Only origin/<same name>: that is the branch deleteRemoteBranch removes.
  let remoteOnly: number | null = null
  let remoteTip: string | null = null
  if (branch.upstream === `origin/${name}` && !branch.upstreamGone) {
    const tracking = `refs/remotes/${branch.upstream}`
    const [count, tip] = await Promise.all([
      readGit(['rev-list', '--count', tracking, '--not', report.base, ref, '--'], cwd),
      readGit(['rev-parse', '--verify', '--quiet', tracking], cwd)
    ])
    if (count.exitCode === 0 && tip.exitCode === 0) {
      remoteOnly = Number(count.stdout.trim())
      remoteTip = tip.stdout.trim()
    }
  }

  return { base: report.base, branch, missingCommits, localOnly, remoteOnly, remoteTip }
}

/**
 * Deletes a local branch the user confirmed after seeing its delete check.
 * -D, because the check (not git's HEAD-relative -d) is what decided; the
 * tip guard makes sure what gets deleted is what the dialog described.
 */
export async function deleteCheckedBranch(cwd: string, name: string, expectedTip: string): Promise<void> {
  assertNotOption(name, tMain().git.optionLabel.branchName)
  throwOnFailure(await deleteBranchAtTip(cwd, name, expectedTip), ['branch', '-D', name])
}

/**
 * `branch -D` only while the branch still points at `expectedTip` (a full or
 * abbreviated hash). The check and the delete hold the repo queue together,
 * so no queued operation can move the branch in between. Both sides are
 * resolved to full hashes: a short prefix alone could match a new commit.
 */
async function deleteBranchAtTip(cwd: string, name: string, expectedTip: string): Promise<GitResult> {
  return enqueue(queueKey(cwd), async () => {
    const t = tMain().git
    const tip = await readGit(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], cwd)
    if (tip.exitCode !== 0) throw new Error(t.notALocalBranch(name))
    const expected = /^[0-9a-f]{4,64}$/i.test(expectedTip)
      ? await readGit(['rev-parse', '--verify', '--quiet', `${expectedTip}^{commit}`], cwd)
      : null
    if (!expected || expected.exitCode !== 0 || expected.stdout.trim() !== tip.stdout.trim()) {
      throw new Error(t.branchMovedSinceCheck(name))
    }
    return runGit(['branch', '-D', name], cwd, { serialize: false })
  })
}

/**
 * The agent's only way to delete branches. Re-checks everything here, right
 * before deleting, instead of trusting what the approval card showed: only
 * local branches, never a protected one or the current one, and only when
 * their work is already on the base (merged, or squash/rebase-equivalent).
 * Anything else is refused per branch, never deleted.
 */
export async function deleteIntegratedBranches(
  cwd: string,
  names: string[],
  base?: string
): Promise<BranchDeletionResult[]> {
  const t = tMain().git
  const report = await getBranchIntegration(cwd, base)
  const local = new Map(report.branches.filter((b) => !b.remoteOnly).map((b) => [b.name, b]))
  const protectedNames = new Set(report.protectedNames)

  const results: BranchDeletionResult[] = []
  for (const name of new Set(names.map((n) => n.trim()).filter(Boolean))) {
    const info = local.get(name)
    let reason: string | undefined
    if (protectedNames.has(name.toLowerCase())) reason = t.protectedBranch(name)
    else if (!info) reason = t.notALocalBranch(name)
    else if (info.isCurrent) reason = t.cannotDeleteCurrent(name)
    else if (info.state === 'unmerged') reason = t.branchNotIntegrated(name, info.ahead, report.base)
    if (reason || !info) {
      results.push({ name, deleted: false, reason })
      continue
    }

    // -D, not -d: -d checks against HEAD/upstream rather than the base, and
    // rejects squash-merged branches outright. Integration was verified above,
    // for the tip it had then: a branch that moved since is refused.
    let result: GitResult
    try {
      result = await deleteBranchAtTip(cwd, name, info.tip)
    } catch (err) {
      results.push({ name, deleted: false, reason: err instanceof Error ? err.message : String(err) })
      continue
    }
    results.push(
      result.exitCode === 0
        ? { name, deleted: true, tip: info.tip }
        : { name, deleted: false, reason: firstErrorLine(result.stderr, t.deleteBranchFailed(name)) }
    )
  }
  return results
}

/**
 * Brings the local default branch up to `origin/<default>` by fast-forward only,
 * never creating a merge and never leaving the repo in a conflicted state.
 * Returns the outcome instead of throwing so a batch run can report per repo.
 */
export async function updateToDefaultBranch(cwd: string): Promise<RepoUpdateResult> {
  const defaultBranch = await resolveDefaultBranch(cwd)
  if (!defaultBranch) {
    return { outcome: 'skippedNoDefault', message: tMain().git.noDefaultBranch, commitsPulled: 0 }
  }
  assertNotOption(defaultBranch, tMain().git.labels.defaultBranch)

  const localRef = `refs/heads/${defaultBranch}`
  if (!(await refExists(cwd, localRef))) {
    return {
      outcome: 'skippedNoDefault',
      message: tMain().git.noLocalBranch(defaultBranch),
      commitsPulled: 0
    }
  }

  const counts = await countAheadBehind(cwd, localRef, `refs/remotes/origin/${defaultBranch}`)
  if (!counts) {
    return { outcome: 'failed', message: tMain().git.compareFailed(defaultBranch), commitsPulled: 0 }
  }
  if (counts.behind === 0) {
    return { outcome: 'alreadyUpToDate', message: tMain().git.alreadyUpToDate(defaultBranch), commitsPulled: 0 }
  }
  if (counts.ahead > 0) {
    return {
      outcome: 'skippedDiverged',
      message: tMain().git.localDefaultDiverged(defaultBranch, counts.ahead),
      commitsPulled: 0
    }
  }

  const status = await getStatus(cwd)
  const extraEnv = await buildAuthEnv(await getRemoteUrl(cwd))

  if (status.branch === defaultBranch) {
    if (status.entries.length > 0) {
      return {
        outcome: 'skippedDirty',
        message: tMain().git.uncommittedChanges(status.entries.length),
        commitsPulled: 0
      }
    }
    const result = await runGit(['pull', '--ff-only'], cwd, { extraEnv })
    if (result.exitCode !== 0) {
      return {
        outcome: 'failed',
        message: firstErrorLine(result.stderr, tMain().git.pullFfOnlyFailed),
        commitsPulled: 0
      }
    }
    return {
      outcome: 'updated',
      message: tMain().git.commitsPulled(counts.behind, defaultBranch),
      commitsPulled: counts.behind
    }
  }

  // Not on the default branch: advance the local ref without a checkout, so the
  // working tree and the current branch stay exactly as they are. Without a
  // leading '+' the refspec refuses non-fast-forward updates, and git itself
  // refuses to write a branch that is checked out (here or in a worktree).
  const result = await runGit(['fetch', 'origin', `${defaultBranch}:${defaultBranch}`], cwd, { extraEnv })
  if (result.exitCode !== 0) {
    return {
      outcome: 'failed',
      message: firstErrorLine(result.stderr, tMain().git.advanceFailed(defaultBranch)),
      commitsPulled: 0
    }
  }
  return {
    outcome: 'updated',
    message: tMain().git.advancedWhileOnOther(defaultBranch, counts.behind, status.branch ?? tMain().git.detachedHead),
    commitsPulled: counts.behind
  }
}

/**
 * True when the upstream's tip was, at some point, this branch's own tip — so
 * the only reason the remote is "ahead" is that the user rewrote those commits
 * locally (undo last commit / amend after a push), not that someone else pushed.
 * Rebasing onto the upstream there resurrects exactly what the user removed:
 * an amended commit whose content matches is silently dropped as "already
 * applied" and the old one survives. The branch reflog is what remembers it.
 */
async function upstreamWasLocalTip(cwd: string): Promise<boolean> {
  const upstream = await runGit(['rev-parse', '--verify', '--quiet', '@{upstream}'], cwd)
  const head = await runGit(['symbolic-ref', '--quiet', 'HEAD'], cwd)
  if (upstream.exitCode !== 0 || head.exitCode !== 0) return false
  const reflog = await runGit(['reflog', 'show', '--format=%H', '-n', '200', head.stdout.trim(), '--'], cwd)
  if (reflog.exitCode !== 0) return false
  return reflog.stdout.split('\n').includes(upstream.stdout.trim())
}

async function integrateUpstreamIfBehind(cwd: string, extraEnv?: Record<string, string>): Promise<void> {
  const behind = await runGit(['rev-list', '--count', 'HEAD..@{upstream}'], cwd)
  if (behind.exitCode !== 0) return
  const count = Number(behind.stdout.trim())
  if (!Number.isFinite(count) || count <= 0) return

  if (await upstreamWasLocalTip(cwd)) throw new Error(tMain().git.historyRewritten)

  // A plain rebase linearizes: a merge the user made locally (e.g. main into
  // their feature branch, conflicts already resolved) would be flattened into
  // its individual commits and the resolution replayed — or lost. When the
  // unpublished commits contain a merge, integrate with a merge instead.
  const localMerges = await runGit(['rev-list', '--merges', '--count', '@{upstream}..HEAD'], cwd)
  if (localMerges.exitCode === 0 && Number(localMerges.stdout.trim()) > 0) {
    // --ff overrides a user's pull.ff=only, which older git (< 2.34) applies
    // even with an explicit --no-rebase and would refuse the divergent merge.
    const merge = await runGit(['pull', '--no-rebase', '--ff', '--no-edit', '--autostash'], cwd, { extraEnv })
    if (merge.exitCode === 0) return
    await runGit(['merge', '--abort'], cwd).catch(() => undefined)
    throw new Error(merge.stderr.trim() || tMain().git.divergedMergeFailed)
  }

  const rebase = await runGit(['pull', '--rebase', '--autostash'], cwd, { extraEnv })
  if (rebase.exitCode === 0) return

  await runGit(['rebase', '--abort'], cwd).catch(() => undefined)
  throw new Error(rebase.stderr.trim() || tMain().git.divergedRebaseFailed)
}

export async function pushBranch(cwd: string, branch: string, setUpstream: boolean): Promise<void> {
  if (setUpstream) assertNotOption(branch, tMain().git.labels.branchName)
  const extraEnv = await buildAuthEnv(await getRemoteUrl(cwd))

  // First publish has no upstream yet — nothing to integrate.
  if (!setUpstream) {
    throwOnFailure(await runGit(['fetch', 'origin'], cwd, { extraEnv }), ['fetch', 'origin'])
    await integrateUpstreamIfBehind(cwd, extraEnv)
  }

  const args = setUpstream ? ['push', '-u', 'origin', branch] : ['push']
  const result = await runGit(args, cwd, { extraEnv })
  if (result.exitCode === 0) return

  // Race: remote moved between fetch and push — one more integrate attempt.
  if (/non-fast-forward|fetch first|behind/i.test(`${result.stderr}\n${result.stdout}`)) {
    throwOnFailure(await runGit(['fetch', 'origin'], cwd, { extraEnv }), ['fetch', 'origin'])
    await integrateUpstreamIfBehind(cwd, extraEnv)
    throwOnFailure(await runGit(args, cwd, { extraEnv }), args)
    return
  }

  throwOnFailure(result, args)
}

/**
 * Publishes a locally rewritten branch over its upstream. --force-with-lease
 * refuses if the remote moved since our last fetch, so it can only overwrite
 * the commits the user themselves replaced — never someone else's new work.
 */
export async function forcePushBranch(cwd: string): Promise<void> {
  const extraEnv = await buildAuthEnv(await getRemoteUrl(cwd))
  // Deliberately no fetch here: the lease compares the remote against our
  // origin/<branch> as of the push that detected the rewrite. Fetching first
  // would move that ref to whatever the remote has now, and the "lease" would
  // then happily overwrite a teammate's commit pushed in the meantime.
  const args = ['push', '--force-with-lease']
  throwOnFailure(await runGit(args, cwd, { extraEnv }), args)
}

/**
 * New commit that undoes `hash` — the safe way to back out something already
 * pushed. A merge commit needs to know which parent is the mainline (-m 1).
 * Like merge/pull, a conflict is a normal outcome: the result is returned, not
 * thrown, and the UI reads the conflicted files from status.
 */
export async function revertCommit(hash: string, cwd: string): Promise<GitResult> {
  assertNotOption(hash, tMain().git.labels.commitRef)
  const details = await getCommitDetails(cwd, hash)
  const args = ['revert', '--no-edit']
  if (details && details.parents.length > 1) args.push('-m', '1')
  args.push(hash)
  return runGit(args, cwd)
}

export async function mergeBranch(branchName: string, cwd: string): Promise<GitResult> {
  assertNotOption(branchName, tMain().git.optionLabel.branchName)
  return runGit(['merge', '--no-edit', branchName], cwd)
}

/**
 * The merge, rebase, cherry-pick or revert that stopped midway (on conflicts,
 * usually), or null. A rebase is told by its folder only: git leaves
 * REBASE_HEAD behind after the rebase is over.
 */
export async function getOperationInProgress(cwd: string): Promise<GitOperation | null> {
  // One git call, then plain file checks: the status poll runs this every few
  // seconds. The per-worktree git dir is where these files live.
  const gitDirResult = await readGit(['rev-parse', '--absolute-git-dir'], cwd)
  if (gitDirResult.exitCode !== 0) return null
  const gitDir = gitDirResult.stdout.trim()
  const exists = (...parts: string[]): Promise<boolean> => access(join(gitDir, ...parts)).then(() => true, () => false)

  if (await exists('rebase-merge')) return 'rebase'
  // rebase-apply is also `git am`'s folder; this app neither starts nor continues one.
  if ((await exists('rebase-apply')) && !(await exists('rebase-apply', 'applying'))) return 'rebase'
  const heads: [string, GitOperation][] = [
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert']
  ]
  for (const [file, operation] of heads) {
    if (await exists(file)) return operation
  }
  return null
}

/** Aborts the operation in progress, back to where it started (`git <operation> --abort`). */
export async function abortOperation(cwd: string): Promise<void> {
  const operation = await getOperationInProgress(cwd)
  if (!operation) throw new Error(tMain().git.noOperationInProgress)
  const args = [operation, '--abort']
  throwOnFailure(await runGit(args, cwd), args)
}

/**
 * Continues a rebase, cherry-pick or revert once its conflicts are resolved,
 * keeping each commit's own message (GIT_EDITOR=true skips the editor). A
 * merge is not continued here: it ends with a commit. The result comes back
 * as is: a rebase can stop again on the next commit's conflicts.
 *
 * `skip` drops the commit it stopped on instead, for when the resolution left
 * it empty. Only then: with anything staged or changed against HEAD, a skip
 * would throw that work away, so it is refused.
 */
export async function continueOperation(cwd: string, skip = false): Promise<GitResult> {
  const operation = await getOperationInProgress(cwd)
  if (operation === null || operation === 'merge') throw new Error(tMain().git.nothingToContinue)
  if (skip) {
    const [staged, unstaged] = await Promise.all([readGit(['diff', '--cached', '--quiet'], cwd), readGit(['diff', '--quiet'], cwd)])
    if (staged.exitCode !== 0 || unstaged.exitCode !== 0) throw new Error(tMain().git.skipNotEmpty)
  }
  return runGit([operation, skip ? '--skip' : '--continue'], cwd, { extraEnv: { GIT_EDITOR: 'true' } })
}

/** A pathspec that matches this one path: `[ab].txt` or `*.png` are file names here, not globs. */
function literalPath(relativePath: string): string {
  return `:(literal)${relativePath}`
}

/**
 * Which sides of a conflicted path still have the file: index stage 2 (ours,
 * HEAD) and 3 (theirs, what is coming in). A missing side deleted it.
 */
export async function getConflictSides(cwd: string, relativePath: string): Promise<ConflictSides> {
  const listed = await readGit(['ls-files', '-u', '-z', '--', literalPath(relativePath)], cwd)
  throwOnFailure(listed, ['ls-files', '-u'])
  // Each record: "<mode> <object> <stage><TAB><path>".
  const stages = new Set(
    listed.stdout
      .split('\0')
      .filter(Boolean)
      .map((record) => record.split('\t')[0].split(' ')[2])
  )
  if (stages.size === 0) throw new Error(tMain().git.notConflicted(relativePath))
  return { ours: stages.has('2'), theirs: stages.has('3') }
}

/**
 * Ends a conflict by keeping one side's whole file — for what has no text
 * blocks to pick from (binary files, one side deleted the file). When that
 * side deleted it, keeping it means accepting the deletion.
 */
export async function resolveConflictWithSide(cwd: string, relativePath: string, side: ConflictSide): Promise<void> {
  // Anything else would land in the `git rm` branch below.
  if (side !== 'ours' && side !== 'theirs') throw new Error(tMain().git.invalidValue(String(side)))
  const sides = await getConflictSides(cwd, relativePath)
  if (sides[side]) {
    throwOnFailure(await runGit(['checkout', `--${side}`, '--', literalPath(relativePath)], cwd), ['checkout', `--${side}`])
    throwOnFailure(await runGit(['add', '--', literalPath(relativePath)], cwd), ['add'])
  } else {
    throwOnFailure(await runGit(['rm', '-q', '--', literalPath(relativePath)], cwd), ['rm'])
  }
}

/**
 * A conflicted file merged again in diff3 style, so each block also carries
 * the merge-base lines: what the code looked like before either side changed
 * it. Built from the index stages (1 base, 2 ours, 3 theirs) in a temp folder;
 * the working copy, which the user may be editing, is never touched. null when
 * a stage is missing (add/add, modify/delete) or the merge itself fails.
 */
export async function getConflictDiff3(cwd: string, relativePath: string): Promise<string | null> {
  const stages = await Promise.all([1, 2, 3].map((stage) => readGit(['show', `:${stage}:${relativePath}`], cwd)))
  if (stages.some((s) => s.exitCode !== 0)) return null

  const dir = await mkdtemp(join(tmpdir(), 'opengitdesktop-merge-'))
  try {
    const [base, ours, theirs] = ['base', 'ours', 'theirs'].map((name) => join(dir, name))
    await Promise.all([writeFile(base, stages[0].stdout), writeFile(ours, stages[1].stdout), writeFile(theirs, stages[2].stdout)])
    // zdiff3 moves the lines both sides share out of the conflict, as the
    // default style git merge wrote into the working file does; plain diff3
    // keeps them in, and the blocks would no longer match (attachBaseLines).
    // zdiff3 needs git 2.35+; older ones fall back to diff3.
    const mergeFile = (style: string): ReturnType<typeof readGit> =>
      readGit(['merge-file', '-p', style, '-L', 'ours', '-L', 'base', '-L', 'theirs', ours, base, theirs], cwd)
    let merged = await mergeFile('--zdiff3')
    if (merged.exitCode === null || merged.exitCode > 127) merged = await mergeFile('--diff3')
    // The exit code is the number of conflicts (capped at 127); above that,
    // git failed (bad option 129, error 255).
    if (merged.exitCode === null || merged.exitCode > 127) return null
    return merged.stdout
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function listStashes(cwd: string): Promise<StashEntry[]> {
  const result = await readGit(['stash', 'list', `--pretty=format:%gd${FS}%H${FS}%s`], cwd)
  throwOnFailure(result, ['stash', 'list'])

  return result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref, hash, message] = line.split(FS)
      return { ref, hash, message }
    })
}

export async function pushStash(cwd: string, message: string): Promise<void> {
  const args = message.trim() ? ['stash', 'push', '-u', '-m', message.trim()] : ['stash', 'push', '-u']
  throwOnFailure(await runGit(args, cwd), args)
}

/**
 * Full patch of a stash, so its content can be reviewed before applying.
 * --include-untracked (git >= 2.32) adds the new files `stash push -u` saved;
 * older git rejects the flag and gets the tracked part only.
 */
export async function getStashPatch(cwd: string, ref: string): Promise<string> {
  assertNotOption(ref, tMain().git.labels.stashRef)
  // core.quotePath=false keeps non-ASCII names unquoted, so splitPatchByFile reads their headers.
  const withUntracked = await readGit(['-c', 'core.quotePath=false', 'stash', 'show', '-p', '--include-untracked', ref], cwd)
  if (withUntracked.exitCode === 0) return withUntracked.stdout
  if (!/unknown option|include-untracked/i.test(withUntracked.stderr)) throwOnFailure(withUntracked, ['stash', 'show'])
  const plain = await readGit(['-c', 'core.quotePath=false', 'stash', 'show', '-p', ref], cwd)
  throwOnFailure(plain, ['stash', 'show'])
  return plain.stdout
}

/**
 * stash@{n} shifts when a stash is created or removed (here, in a terminal, by
 * another tool): with the stash commit the user picked, the action only runs
 * if the ref still names it.
 */
async function assertStashAt(cwd: string, ref: string, expectedHash?: string): Promise<void> {
  assertNotOption(ref, tMain().git.labels.stashRef)
  if (!expectedHash) return
  const current = await readGit(['rev-parse', '--verify', '--quiet', ref], cwd)
  if (current.exitCode !== 0 || current.stdout.trim() !== expectedHash) throw new Error(tMain().git.stashMoved(ref))
}

export async function applyStash(cwd: string, ref: string, expectedHash?: string): Promise<void> {
  await assertStashAt(cwd, ref, expectedHash)
  throwOnFailure(await runGit(['stash', 'apply', ref], cwd), ['stash', 'apply'])
}

export async function popStash(cwd: string, ref: string, expectedHash?: string): Promise<void> {
  await assertStashAt(cwd, ref, expectedHash)
  throwOnFailure(await runGit(['stash', 'pop', ref], cwd), ['stash', 'pop'])
}

export async function dropStash(cwd: string, ref: string, expectedHash?: string): Promise<void> {
  await assertStashAt(cwd, ref, expectedHash)
  throwOnFailure(await runGit(['stash', 'drop', ref], cwd), ['stash', 'drop'])
}

// Resolves a repo-relative path and guards against escaping the repo root,
// since these are used to read/write arbitrary tracked files by path.
function resolveWithinRepo(cwd: string, relativePath: string): string {
  const root = resolve(cwd)
  const target = resolve(cwd, relativePath)
  if (process.platform === 'win32') {
    const rootLower = root.toLowerCase()
    const targetLower = target.toLowerCase()
    if (targetLower !== rootLower && !targetLower.startsWith(rootLower + sep.toLowerCase())) {
      throw new Error(tMain().paths.outsideRepo(relativePath))
    }
  } else if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(tMain().paths.outsideRepo(relativePath))
  }
  return target
}

function isSameOrInside(root: string, target: string): boolean {
  const a = process.platform === 'win32' ? root.toLowerCase() : root
  const b = process.platform === 'win32' ? target.toLowerCase() : target
  return b === a || b.startsWith(a.endsWith(sep) ? a : a + sep)
}

/**
 * resolveWithinRepo() is purely lexical, so a symlink committed to a cloned
 * repo ("notes.txt -> ~/.ssh/id_rsa") or a Windows alias of .git (the 8.3
 * short name "GIT~1", or ".git." — Win32 drops trailing dots) walks right past
 * it. realpath resolves all of those to the real on-disk location, which is
 * what gets checked here. For a path that does not exist yet, the nearest
 * existing ancestor is what gets resolved.
 */
function toRepoRelative(realRoot: string, target: string): string {
  return relative(realRoot, target).split(sep).join('/')
}

/** The repo-relative name of the file `relativePath` really reads (links and Windows short names resolved). */
export async function realRepoRelativePath(cwd: string, relativePath: string): Promise<string> {
  return toRepoRelative(await realpath(resolve(cwd)), await resolveRealWithinRepo(cwd, relativePath))
}

export async function resolveRealWithinRepo(cwd: string, relativePath: string): Promise<string> {
  const lexical = resolveWithinRepo(cwd, relativePath)
  const realRoot = await realpath(resolve(cwd))

  let existing = lexical
  let suffix = ''
  for (;;) {
    try {
      const real = await realpath(existing)
      const target = suffix ? join(real, suffix) : real
      if (!isSameOrInside(realRoot, target)) {
        throw new Error(tMain().paths.outsideRepo(relativePath))
      }
      return target
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      // There but unresolvable: a link to a missing target, which a write
      // would create wherever the link points.
      if (await lstat(existing).then(() => true, () => false)) {
        throw new Error(tMain().paths.outsideRepo(relativePath), { cause: err })
      }
      const parent = dirname(existing)
      if (parent === existing) throw err
      suffix = suffix ? join(basename(existing), suffix) : basename(existing)
      existing = parent
    }
  }
}

/**
 * resolveRealWithinRepo, refusing the repo's own internals too (see
 * isInsideGitDir): .git/config can hold a token, and a write to .git/config or
 * .git/hooks runs code on the next git command.
 */
async function resolveRealOutsideGitDir(
  cwd: string,
  relativePath: string,
  refusal: (path: string) => string
): Promise<{ target: string; realRoot: string }> {
  const target = await resolveRealWithinRepo(cwd, relativePath)
  const realRoot = await realpath(resolve(cwd))
  if (isInsideGitDir(realRoot, target)) throw new Error(refusal(relativePath))
  return { target, realRoot }
}

export async function readRepoFile(cwd: string, relativePath: string): Promise<string> {
  // Same real-path check as writeRepoFile. A lexical join follows a symlink
  // (`notes.txt` → `~/.ssh/id_rsa`) out of the repo, and this reader feeds the
  // diff, conflict resolution and the fix proposal that goes to the model.
  const { target } = await resolveRealOutsideGitDir(cwd, relativePath, tMain().paths.insideGitDir)
  return readFile(target, 'utf-8')
}

// --- Files the AI agent is allowed to see -----------------------------------
//
// One rule, enforced in main so no renderer caller can forget it: tracked files
// plus new files that are not gitignored. Whatever the user deliberately kept
// out of git — .env, keys, credentials — is exactly what must not be shipped to
// a cloud model, and node_modules would only burn tokens.

/**
 * `--cached` are the tracked files; `--others --exclude-standard` adds new ones
 * that .gitignore does not cover. Together they *are* the policy, so the listing
 * can never show a file that readFileForAgent would refuse.
 */
export async function listRepoFiles(cwd: string, pattern?: string): Promise<string[]> {
  // -z: names come raw, not quoted ("caf\303\251.txt") and not trimmed.
  const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard']
  // After `--` so a pattern starting with "-" cannot be read as an option.
  if (pattern?.trim()) args.push('--', pattern.trim())
  const result = await readGit(args, cwd)
  throwOnFailure(result, args)
  return result.stdout.split('\0').filter(Boolean)
}

/**
 * check-ignore consults the index by default, so a tracked file that happens to
 * match a .gitignore pattern is correctly reported as NOT ignored.
 */
export async function isPathIgnored(cwd: string, relativePath: string): Promise<boolean> {
  const result = await readGit(['check-ignore', '-q', '--', relativePath], cwd)
  return result.exitCode === 0
}

// "Published" means some remote-tracking ref already has the commit — not "is
// behind the upstream": a branch pushed without -u has no upstream, yet its
// commits are on the remote (push updates refs/remotes/<remote>/<branch>).
const UNPUBLISHED_RANGE = ['HEAD', '--not', '--remotes']

export async function isCommitPublished(cwd: string, ref = 'HEAD'): Promise<boolean> {
  assertNotOption(ref, tMain().git.labels.ref)
  const result = await readGit(['rev-list', '-n', '1', ref, '--not', '--remotes'], cwd)
  throwOnFailure(result, ['rev-list', ref, '--not', '--remotes'])
  return result.stdout.trim() === ''
}

/**
 * The chat's undo holds the repo queue across every check and the reset. A
 * queued push or HEAD move must finish before validation, or wait until undo
 * finishes; it cannot invalidate the checks while the reset waits its turn.
 */
export async function undoUnpublishedCommit(cwd: string, expectedHash: string): Promise<void> {
  await enqueue(queueKey(cwd), async () => {
    const head = await readGit(['rev-parse', '--verify', 'HEAD'], cwd)
    if (head.exitCode !== 0) throw new Error(tMain().git.noCommitsYet)
    const hash = head.stdout.trim()
    if (hash !== expectedHash) {
      throw new Error(tMain().git.lastCommitChanged)
    }
    if ((await readGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], cwd)).exitCode === 0) {
      throw new Error(tMain().git.mergeInProgress)
    }
    if (await isCommitPublished(cwd, hash)) {
      throw new Error(tMain().git.lastCommitPublished)
    }
    await resetSoftHeadInQueue(cwd)
  })
}

export async function locateFileInHistory(cwd: string, relativePath: string): Promise<FileHistoryLocation> {
  const path = normalizeGitIgnorePattern(relativePath)
  const absolute = resolveWithinRepo(cwd, path)

  const upstreamResult = await readGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd)
  const upstream = upstreamResult.exitCode === 0 ? upstreamResult.stdout.trim() || null : null

  // --full-history without --first-parent: push sends every unpublished commit,
  // including a merged branch's commit that added the file and a later one that
  // removed it before the merge. --diff-filter=d skips deletions, so the fix
  // commit that only drops the file is never mistaken for the offending one.
  // Diff merges against their first parent too: conflict resolutions can add
  // content absent from both parents. This does not limit history traversal.
  // Suppress the patch output enabled by --diff-merges; only metadata is needed.
  const touching = await readGit(
    [
      'log', '--full-history', '--diff-merges=first-parent', '--no-patch',
      '--diff-filter=d', '--format=%H%x09%h%x09%s', ...UNPUBLISHED_RANGE, '--', literalPath(path)
    ],
    cwd
  )
  const localCommits =
    touching.exitCode === 0
      ? touching.stdout
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const [hash, shortHash, ...summary] = line.split('\t')
            return { hash, shortHash, summary: summary.join('\t') }
          })
      : []

  // `reset --soft HEAD~1` walks first parents only: a commit on a merged branch
  // is gone once the oldest first-parent commit containing it (the merge) is.
  let undoCount = 0
  if (localCommits.length > 0) {
    const fpResult = await readGit(['rev-list', '--first-parent', ...UNPUBLISHED_RANGE], cwd)
    const firstParents = fpResult.exitCode === 0 ? fpResult.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : []
    for (const commit of localCommits) {
      let index = firstParents.indexOf(commit.hash)
      if (index === -1) {
        for (let i = firstParents.length - 1; i >= 0; i--) {
          if ((await readGit(['merge-base', '--is-ancestor', commit.hash, firstParents[i]], cwd)).exitCode === 0) {
            index = i
            break
          }
        }
      }
      undoCount = Math.max(undoCount, index + 1)
    }
  }

  const remoteResult = await readGit(['log', '-1', '--format=%h', '--remotes', '--', literalPath(path)], cwd)
  const onRemote = remoteResult.exitCode === 0 && remoteResult.stdout.trim() !== ''

  let existsOnDisk = true
  try {
    await access(absolute)
  } catch {
    existsOnDisk = false
  }
  const inIndex = (await readGit(['ls-files', '--error-unmatch', '--', literalPath(path)], cwd)).exitCode === 0

  return { path, upstream, localCommits, undoCount, onRemote, existsOnDisk, inIndex }
}

/** A NUL byte in the head of the file is the usual "this is not text" signal. */
function looksBinary(content: string): boolean {
  return content.slice(0, 8000).includes('\0')
}

/**
 * The .gitignore rule alone leaves a hole: git never ignores its own directory,
 * so check-ignore reports .git/config as readable — and that file routinely
 * holds an embedded token ("https://user:ghp_xxx@github.com/..."), which is the
 * exact thing the ignore rule exists to keep away from the model. The repo's
 * internals are not source code the agent has any reason to read anyway.
 *
 * Takes the already-resolved absolute path, so "src/../.git/config" cannot slip
 * past a string match. Every segment is checked rather than just the first: a
 * nested clone or a vendored dependency carries its own .git with its own
 * credentials.
 */
function isInsideGitDir(root: string, absoluteTarget: string): boolean {
  return absoluteTarget
    .slice(root.length)
    .split(/[\\/]/)
    .some((segment) => segment.toLowerCase() === '.git')
}

// The model reads by line range and sees a few thousand characters at a time;
// past this, the whole file would only sit in the main process's heap.
const AGENT_READ_MAX_MB = 10

export async function readFileForAgent(cwd: string, relativePath: string): Promise<string> {
  // Throws on anything outside the repo, and hands back the real (symlinks and
  // Windows aliases resolved) absolute path — which is what makes the .git
  // check safe to do by segment.
  const { target, realRoot } = await resolveRealOutsideGitDir(cwd, relativePath, tMain().git.agentReadGitDir)
  // Both names: a symlink or a Windows short name ("SECRET~1.LOC") is not what
  // .gitignore lists, but the file it reads is.
  if ((await isPathIgnored(cwd, relativePath)) || (await isPathIgnored(cwd, toRepoRelative(realRoot, target)))) {
    throw new Error(tMain().git.agentReadIgnored(relativePath))
  }
  if ((await stat(target)).size > AGENT_READ_MAX_MB * 1024 * 1024) {
    throw new Error(tMain().git.agentReadTooLarge(relativePath, AGENT_READ_MAX_MB))
  }
  const content = await readFile(target, 'utf-8')
  if (looksBinary(content)) {
    throw new Error(tMain().git.agentReadBinary(relativePath))
  }
  return content
}

export async function writeRepoFile(cwd: string, relativePath: string, content: string): Promise<void> {
  // Real path, so a symlinked file or folder in the repo cannot redirect the
  // write (a conflict resolution or an AI-proposed fix) outside of it.
  const { target } = await resolveRealOutsideGitDir(cwd, relativePath, tMain().paths.insideGitDir)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, 'utf-8')
}

// Windows separators become /, but a backslash that escapes a glob character,
// #, !, a space or itself stays: it is how a literal name is written
// (toIgnorePattern writes "file\[1\].txt"). An escaped trailing space is kept.
function normalizeGitIgnorePattern(pattern: string): string {
  let normalized = pattern
    .replace(/\\(?![[\]*?#! \\])/g, '/')
    .replace(/^\s+/, '')
    .replace(/(?<!\\)\s+$/, '')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  return normalized
}

export async function addToGitIgnore(
  cwd: string,
  patterns: string[]
): Promise<{ success: boolean; message: string }> {
  // A line break would slip extra rules (a "!" negation, say) into the file.
  if (patterns.some((p) => /[\r\n]/.test(p))) return { success: false, message: tMain().git.gitignorePatternMultiline }
  const normalized = [...new Set(patterns.map(normalizeGitIgnorePattern).filter(Boolean))]
  if (normalized.length === 0) return { success: true, message: '' }

  try {
    // Through readRepoFile/writeRepoFile: a .gitignore committed as a link to a
    // file outside the repo (~/.gitconfig) is refused, not appended to.
    let existingText = ''
    const existing = new Set<string>()
    try {
      existingText = await readRepoFile(cwd, '.gitignore')
      for (const line of existingText.split('\n')) existing.add(line.trim())
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }

    const toAdd = normalized.filter((p) => !existing.has(p))
    if (toAdd.length === 0) {
      return { success: true, message: tMain().git.gitignorePatternExists }
    }

    let next = existingText
    if (next.length > 0 && !next.endsWith('\n')) next += '\n'
    next += toAdd.map((p) => `${p}\n`).join('')
    await writeRepoFile(cwd, '.gitignore', next)
    return { success: true, message: tMain().git.gitignoreAdded(toAdd.join(', ')) }
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : String(err) }
  }
}

export async function stopTracking(
  cwd: string,
  paths: string[]
): Promise<{ success: boolean; message: string }> {
  const distinct = [...new Set(paths.filter(Boolean))]
  if (distinct.length === 0) return { success: true, message: '' }

  const result = await runGit(['rm', '--cached', '-f', '--', ...distinct.map(literalPath)], cwd)
  if (result.exitCode === 0) return { success: true, message: '' }
  const message = (result.stderr || result.stdout).trim()
  return { success: false, message: message || tMain().git.stopTrackingFailed }
}

export function resolveRepoPath(cwd: string, relativePath: string): string {
  return resolveWithinRepo(cwd, relativePath)
}

// --- History graph, stats, blame, tags, local reorganization ---------------

const GS = '\x1d' // group separator: ends the formatted part of a log record

/**
 * History graph source. By default only what is reachable from HEAD — the
 * checked-out branch's own history, so switching branches changes the list.
 * `allBranches` adds every local branch, remote branch and tag, so the graph
 * shows where branches split and meet. `--date-order` keeps parents below all
 * of their children, which the lane layout relies on. The stash is
 * deliberately not a source: its internal commits are not history. A file
 * filter always follows the current branch only.
 */
/**
 * Commits on local branches (or a detached HEAD) that no remote-tracking ref
 * reaches. Asked of git directly: the graph may show only the current branch,
 * whose log need not contain any remote ref to reason from. Null when there is
 * no remote, or git could not answer.
 */
async function getUnpublishedHashes(cwd: string): Promise<Set<string> | null> {
  const remotes = await readGit(['remote'], cwd)
  if (remotes.exitCode !== 0 || !remotes.stdout.trim()) return null
  const result = await readGit(['rev-list', 'HEAD', '--branches', '--not', '--remotes'], cwd)
  if (result.exitCode !== 0) return null
  return new Set(result.stdout.split('\n').map((line) => line.trim()).filter(Boolean))
}

export async function getGraphLog(cwd: string, limit = 400, path?: string, allBranches = false): Promise<GraphCommit[]> {
  const format = [...LOG_FORMAT_FIELDS, '%P', '%D'].join(FS)
  const args = ['log', '--date-order', '--decorate=full', `--pretty=format:${format}${RS}`, '-n', String(limit)]
  if (path?.trim()) args.push('HEAD', '--', literalPath(path.trim()))
  else if (allBranches) args.push('--branches', '--remotes', '--tags', 'HEAD')
  else args.push('HEAD')
  const [result, unpublished] = await Promise.all([readGit(args, cwd), getUnpublishedHashes(cwd)])
  if (result.exitCode !== 0) {
    if (/does not have any commits yet|unknown revision|bad revision|ambiguous argument 'HEAD'/i.test(result.stderr)) return []
    throwOnFailure(result, ['log'])
  }
  return result.stdout
    .split(RS)
    .map((record) => record.replace(/^\n/, ''))
    .filter((record) => record.trim().length > 0)
    .map((record) => {
      const [hash, shortHash, authorName, authorEmail, date, summary, body, parents, decorations] = record.split(FS)
      return {
        hash,
        shortHash,
        authorName,
        authorEmail,
        date,
        summary,
        body: (body ?? '').trim(),
        parents: (parents ?? '').trim().split(/\s+/).filter(Boolean),
        refs: parseDecorations((decorations ?? '').trim()),
        ...(unpublished ? { unpublished: unpublished.has(hash) } : {})
      }
    })
}

function parseStatRecords(stdout: string): { commit: CommitSummary; stat: string }[] {
  return stdout
    .split(RS)
    .filter((record) => record.includes(GS))
    .map((record) => {
      const [head, stat] = record.split(GS)
      const [hash, shortHash, authorName, authorEmail, date, summary, body] = head.replace(/^\n/, '').split(FS)
      return { commit: { hash, shortHash, authorName, authorEmail, date, summary, body: (body ?? '').trim() }, stat: stat ?? '' }
    })
}

/** Recent commits of the current branch with their +/− totals (numstat, so no locale parsing). */
export async function getLogWithStats(cwd: string, limit = 20): Promise<CommitSummaryWithStats[]> {
  const format = `${RS}${LOG_FORMAT_FIELDS.join(FS)}${GS}`
  const result = await readGit(['log', '-n', String(limit), `--pretty=format:${format}`, '--numstat'], cwd)
  if (result.exitCode !== 0) {
    if (/does not have any commits yet|unknown revision/i.test(result.stderr)) return []
    throwOnFailure(result, ['log'])
  }
  return parseStatRecords(result.stdout).map(({ commit, stat }) => ({ ...commit, ...sumNumstat(stat) }))
}

/** Per-file +/− of one commit (merges diffed against their first parent). */
export async function getCommitFileStats(cwd: string, ref: string): Promise<CommitFileStat[]> {
  assertNotOption(ref, tMain().git.labels.commitRef)
  const [numstat, files] = await Promise.all([
    runShowWithMergeDiff(['--numstat', '--pretty=format:', ref], cwd),
    getCommitFiles(ref, cwd)
  ])
  throwOnFailure(numstat, ['show', '--numstat'])
  const rows = numstat.stdout.split('\n').filter((line) => /^(\d+|-)\t(\d+|-)\t/.test(line))
  return rows.map((line, index) => {
    const [adds, dels, ...rest] = line.split('\t')
    const binary = adds === '-'
    const listed = files[index]
    return {
      path: listed ? listed.path : rest.join('\t'),
      status: listed?.status ?? 'M',
      additions: binary ? 0 : Number(adds),
      deletions: binary ? 0 : Number(dels),
      binary
    }
  })
}

/**
 * Commits on `head` missing from `base`, newest first. With `base` null the
 * comparison is against every remote-tracking branch — "what only exists here".
 */
export async function getCommitRange(cwd: string, head: string, base: string | null, limit = 30): Promise<CommitRange> {
  assertNotOption(head, tMain().git.labels.ref)
  if (base) assertNotOption(base, tMain().git.labels.ref)
  const range = base ? [`${base}..${head}`] : [head, '--not', '--remotes']
  const [count, log] = await Promise.all([
    readGit(['rev-list', '--count', ...range], cwd),
    readGit(['log', `--pretty=format:${LOG_FORMAT_FIELDS.join(FS)}${RS}`, '-n', String(limit), ...range], cwd)
  ])
  throwOnFailure(count, ['rev-list', '--count'])
  throwOnFailure(log, ['log'])
  return { commits: parseCommitRecords(log.stdout), total: Number(count.stdout.trim()) || 0 }
}

/** Branches and tags (local and remote) that already contain a commit. */
export async function getRefsContaining(cwd: string, ref: string): Promise<CommitRef[]> {
  assertNotOption(ref, tMain().git.labels.commitRef)
  const result = await readGit(
    ['for-each-ref', '--contains', ref, '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'],
    cwd
  )
  throwOnFailure(result, ['for-each-ref', '--contains'])
  return parseDecorations(
    result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((name) => (name.startsWith('refs/tags/') ? `tag: ${name}` : name))
      .join(', ')
  )
}

const BLAME_MAX_LINES = 8000

/** Line-by-line authorship of a file — the working tree version, or `rev`'s. */
export async function getFileBlame(cwd: string, relativePath: string, rev?: string): Promise<FileBlame> {
  const path = normalizeGitIgnorePattern(relativePath)
  resolveWithinRepo(cwd, path)
  if (rev) assertNotOption(rev, tMain().git.labels.commitRef)
  const args = ['blame', '--porcelain', ...(rev ? [rev] : []), '--', path]
  const result = await readGit(args, cwd)
  throwOnFailure(result, ['blame'])
  const { lines, commits } = parseBlamePorcelain(result.stdout)
  const kept = lines.slice(0, BLAME_MAX_LINES)
  const used = new Set(kept.map((l) => l.hash))
  return {
    path,
    rev: rev ?? null,
    lines: kept,
    commits: Object.fromEntries(Object.entries(commits).filter(([hash]) => used.has(hash))),
    totalLines: lines.length,
    truncated: lines.length > kept.length
  }
}

/** Commits that touched a file, following renames, with that file's +/−. */
export async function getFileTimeline(cwd: string, relativePath: string, limit = 200): Promise<FileTimelineEntry[]> {
  const path = normalizeGitIgnorePattern(relativePath)
  resolveWithinRepo(cwd, path)
  const format = `${RS}${LOG_FORMAT_FIELDS.join(FS)}${GS}`
  const result = await readGit(['log', '--follow', '-n', String(limit), `--pretty=format:${format}`, '--numstat', '--', literalPath(path)], cwd)
  if (result.exitCode !== 0) {
    if (/does not have any commits yet|unknown revision/i.test(result.stderr)) return []
    throwOnFailure(result, ['log', '--follow'])
  }
  return parseStatRecords(result.stdout).map(({ commit, stat }) => {
    const { additions, deletions } = sumNumstat(stat)
    return { ...commit, additions, deletions }
  })
}

export async function listTags(cwd: string): Promise<TagInfo[]> {
  const format = [
    '%(refname:lstrip=2)',
    '%(objecttype)',
    '%(objectname)',
    '%(*objectname)',
    '%(creatordate:iso-strict)',
    '%(contents:subject)'
  ].join(FS)
  const result = await readGit(['for-each-ref', 'refs/tags', '--sort=-creatordate', `--format=${format}`], cwd)
  throwOnFailure(result, ['for-each-ref', 'refs/tags'])
  return result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, type, object, peeled, date, subject] = line.split(FS)
      const annotated = type === 'tag'
      const target = annotated && peeled ? peeled : object
      return { name, target, shortTarget: target.slice(0, 7), date, annotated, message: annotated ? (subject ?? '') : '' }
    })
}

async function assertValidTagName(cwd: string, name: string): Promise<void> {
  if (!name.trim() || name.startsWith('-')) throw new Error(tMain().git.tagNameInvalid(name))
  const check = await readGit(['check-ref-format', `refs/tags/${name}`], cwd)
  if (check.exitCode !== 0) throw new Error(tMain().git.tagNameInvalid(name))
}

async function tagExists(cwd: string, name: string): Promise<boolean> {
  return (await readGit(['rev-parse', '-q', '--verify', `refs/tags/${name}`], cwd)).exitCode === 0
}

/** Annotated tag (the message defaults to the name), so it carries a date and an author. */
export async function createTag(cwd: string, name: string, ref = 'HEAD', message?: string): Promise<TagInfo> {
  await assertValidTagName(cwd, name)
  assertNotOption(ref, tMain().git.labels.commitRef)
  if (await tagExists(cwd, name)) throw new Error(tMain().git.tagExists(name))
  const args = ['tag', '-a', name, '-m', message?.trim() || name, ref]
  throwOnFailure(await runGit(args, cwd), ['tag', '-a', name])
  const created = (await listTags(cwd)).find((tag) => tag.name === name)
  if (!created) throw new Error(tMain().git.tagMissing(name))
  return created
}

/** Publishes one tag — never `--tags`, which would push every local tag at once. */
export async function pushTag(cwd: string, name: string): Promise<void> {
  await assertValidTagName(cwd, name)
  if (!(await tagExists(cwd, name))) throw new Error(tMain().git.tagMissing(name))
  const extraEnv = await buildAuthEnv(await getRemoteUrl(cwd))
  const args = ['push', 'origin', `refs/tags/${name}`]
  throwOnFailure(await runGit(args, cwd, { extraEnv }), args)
}

/** Nearest tag reachable from `ref` (from its parent when `strict`, so a tag on `ref` itself is skipped), or null. */
export async function getLatestTag(cwd: string, ref = 'HEAD', strict = false): Promise<string | null> {
  assertNotOption(ref, tMain().git.labels.ref)
  const target = strict ? `${ref}^` : ref
  const result = await readGit(['describe', '--tags', '--abbrev=0', target], cwd)
  return result.exitCode === 0 ? result.stdout.trim() || null : null
}

const MAX_LOCAL_REBASE_COMMITS = 100


/** Checked-out branch (null when detached) and HEAD hash (null before the first commit), read from git itself. */
async function readBranchAndHead(cwd: string): Promise<{ branch: string | null; head: string | null }> {
  const branchResult = await readGit(['symbolic-ref', '--short', '-q', 'HEAD'], cwd)
  const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() || null : null
  const headResult = await readGit(['rev-parse', '--verify', '-q', 'HEAD'], cwd)
  const head = headResult.exitCode === 0 ? headResult.stdout.trim() : null
  return { branch, head }
}

export async function getLocalRebaseInfo(cwd: string): Promise<LocalRebaseInfo> {
  const { branch, head } = await readBranchAndHead(cwd)
  const empty: LocalRebaseInfo = { branch, head, base: null, commits: [], blocked: null }
  if (!branch || !head) return { ...empty, blocked: 'detached' }

  const range = await getCommitRange(cwd, 'HEAD', null, MAX_LOCAL_REBASE_COMMITS + 1)
  const commits = [...range.commits].reverse()
  const info: LocalRebaseInfo = { ...empty, commits: commits.slice(-MAX_LOCAL_REBASE_COMMITS) }
  if (range.total > MAX_LOCAL_REBASE_COMMITS) return { ...info, blocked: 'tooMany' }
  if (commits.length < 2) return { ...info, blocked: 'tooFew' }

  const merges = await readGit(['rev-list', '--merges', '-n', '1', 'HEAD', '--not', '--remotes'], cwd)
  if (merges.stdout.trim()) return { ...info, blocked: 'merges' }

  const parent = await readGit(['rev-parse', '-q', '--verify', `${commits[0].hash}^`], cwd)
  if (parent.exitCode !== 0) return { ...info, blocked: 'root' }
  const withBase = { ...info, base: parent.stdout.trim() }

  if ((await getOperationInProgress(cwd)) !== null) return { ...withBase, blocked: 'operationInProgress' }
  const dirty = await readGit(['status', '--porcelain', '--untracked-files=no'], cwd)
  if (dirty.stdout.trim()) return { ...withBase, blocked: 'dirty' }
  return withBase
}

/**
 * Replays the local commits on their base in the planned order, on a detached
 * HEAD. The branch itself only moves at the very end, with a compare-and-swap
 * against the head the plan was built from — so a failure at any step leaves
 * it exactly where it was, and nothing that was published is ever touched
 * (getLocalRebaseInfo only offers commits no remote has).
 */
export async function runLocalRebase(cwd: string, steps: RebaseStep[], expectedHead: string): Promise<LocalRebaseResult> {
  return enqueue(queueKey(cwd), async () => {
    const m = tMain().git
    const info = await getLocalRebaseInfo(cwd)
    if (info.head !== expectedHead) throw new Error(m.rebaseHeadChanged)
    if (info.blocked) throw new Error(m.rebaseBlocked(m.rebaseBlockReason[info.blocked] ?? info.blocked))
    const validation = validateRebasePlan(
      steps,
      info.commits.map((c) => c.hash)
    )
    if (!validation.ok) throw new Error(m.rebasePlanMismatch)
    const branch = info.branch as string
    const base = info.base as string
    const byHash = new Map(info.commits.map((c) => [c.hash, c]))

    // No editor may ever open: every message is given on the command line.
    const env = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', LC_ALL: 'C', LANGUAGE: 'C' }
    const git = (args: string[]): Promise<GitResult> => runGit(args, cwd, { serialize: false, extraEnv: env })

    const restore = async (): Promise<void> => {
      await git(['cherry-pick', '--abort'])
      // The tracked tree was clean when this started, so forcing the checkout
      // only discards the half-applied step, never the user's own work.
      await git(['checkout', '-f', '-q', branch])
    }

    const detach = await git(['checkout', '-q', '--detach', base])
    if (detach.exitCode !== 0) {
      await git(['checkout', '-q', branch])
      throwOnFailure(detach, ['checkout', '--detach'])
    }

    for (const step of validation.steps) {
      if (step.action === 'drop') continue
      const commit = byHash.get(step.hash)
      const fail = async (result: GitResult): Promise<never> => {
        await restore()
        const detail = (result.stderr || result.stdout).trim().split('\n').slice(0, 6).join(' ')
        throw new Error(m.rebaseStepFailed(commit?.summary ?? step.hash.slice(0, 7), detail))
      }

      if (step.action === 'pick' || step.action === 'reword') {
        const pick = await git(['cherry-pick', '--allow-empty', step.hash])
        if (pick.exitCode !== 0) await fail(pick)
        if (step.action === 'reword') {
          const amend = await git(['commit', '--amend', '--allow-empty', '-m', (step.message ?? '').trim()])
          if (amend.exitCode !== 0) await fail(amend)
        }
        continue
      }

      // squash / fixup: fold this commit's changes into the one just made.
      const previous = await git(['log', '-1', '--format=%B'])
      const pick = await git(['cherry-pick', '--no-commit', step.hash])
      if (pick.exitCode !== 0) await fail(pick)
      let message = previous.stdout.trim()
      if (step.action === 'squash') {
        const own = commit ? [commit.summary, commit.body].filter(Boolean).join('\n\n') : ''
        message = step.message?.trim() || [message, own].filter(Boolean).join('\n\n')
      }
      const amend = await git(['commit', '--amend', '--allow-empty', '-m', message])
      if (amend.exitCode !== 0) await fail(amend)
    }

    const newHead = (await git(['rev-parse', 'HEAD'])).stdout.trim()
    const update = await git([
      'update-ref',
      '-m',
      'OpenGitDesktop: reorganize local commits',
      `refs/heads/${branch}`,
      newHead,
      expectedHead
    ])
    if (update.exitCode !== 0) {
      await restore()
      throwOnFailure(update, ['update-ref'])
    }
    const back = await git(['checkout', '-q', branch])
    throwOnFailure(back, ['checkout', branch])
    const count = await git(['rev-list', '--count', `${base}..${newHead}`])
    return { newHead, commitCount: Number(count.stdout.trim()) || 0 }
  })
}

/* ── Read-only overviews for Changes and Dashboard ─────────────────────── */

/** +/− per file, for the index and for the working tree. */
export async function getWorkingTreeStats(cwd: string): Promise<WorkingTreeStats> {
  const [unstaged, staged] = await Promise.all([
    readGit(['diff', '--numstat', '-z'], cwd),
    readGit(['diff', '--cached', '--numstat', '-z'], cwd)
  ])
  return {
    staged: staged.exitCode === 0 ? parseNumstatZ(staged.stdout) : [],
    unstaged: unstaged.exitCode === 0 ? parseNumstatZ(unstaged.stdout) : []
  }
}

/** Every local branch, most recently moved first. */
export async function getBranchOverview(cwd: string): Promise<BranchOverview[]> {
  const fields = [
    '%(refname:lstrip=2)',
    '%(HEAD)',
    '%(committerdate:iso-strict)',
    '%(upstream:lstrip=2)',
    '%(upstream:track,nobracket)',
    '%(contents:subject)'
  ]
  const result = await readGit(['for-each-ref', '--sort=-committerdate', `--format=${fields.join('%1f')}`, 'refs/heads'], cwd)
  if (result.exitCode !== 0) return []
  return parseBranchOverview(result.stdout)
}

/** Line churn since `sinceDays` ago (or the whole history when null), merges left out. */
export async function getRepoChurn(cwd: string, sinceDays: number | null, limit = 3000): Promise<RepoChurn> {
  const args = ['log', '--no-merges', '-n', String(limit), '-z', '--numstat', `--format=${RS}%aI`]
  if (sinceDays !== null) args.push(`--since=${Math.max(1, Math.round(sinceDays))}.days.ago`)
  const result = await readGit(args, cwd)
  if (result.exitCode !== 0) {
    if (/does not have any commits yet|unknown revision/i.test(result.stderr)) return { commits: [], hotspots: [], truncated: false }
    throwOnFailure(result, ['log', '--numstat'])
  }
  return parseChurnLog(result.stdout, limit)
}
