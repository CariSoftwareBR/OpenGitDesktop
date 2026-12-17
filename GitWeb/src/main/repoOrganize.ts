import { randomUUID } from 'crypto'
import { mkdir, readFile, readdir, realpath, rename, rmdir, stat as statPath } from 'fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'
import { firstErrorLine, getRemoteUrl, readGit } from './gitProcess'
import { pathExists } from './pathExists'
import { listRecentRepositories, moveRecentRepositories } from './recentRepositories'
import { scanForRepositories } from './repoScan'
import { ownerFolders, parseRemoteUrl } from '../shared/remoteOwner'
import { sleep } from '../shared/sleep'
import type {
  ReorganizePlan,
  ReorganizeResult,
  RepoCheckProblem,
  RepoMove,
  RepoMoveFailure,
  RepoMoveProgress
} from '../shared/repoOrganize'

const RENAME_ATTEMPTS = 5
const RENAME_RETRY_MS = 300
// Deeper than the "open a folder" scan: a GitLab repository in a subgroup lands
// at root/group/subgroup/repo, and has to be recognized as organized afterwards.
const SCAN_DEPTH = 4

/** The repository is safe but neither here nor there: the user has to be told where it is. */
class StrandedRepositoryError extends Error {
  constructor(readonly location: string) {
    super(location)
  }
}

function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b)
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

async function hasGitDir(path: string): Promise<boolean> {
  return statPath(join(path, '.git')).then((s) => s.isDirectory(), () => false)
}

async function hasWorktreeRegistrations(gitDir: string): Promise<boolean> {
  try {
    return (await readdir(join(gitDir, 'worktrees'))).length > 0
  } catch (err) {
    // An unreadable registration directory must not be treated as safe to move.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return false
  }
}

/** Deinitialized submodules keep their Git directories (and worktrees) under .git/modules. */
async function hasModuleWorktrees(gitDir: string): Promise<boolean> {
  const pending = [join(gitDir, 'modules')]
  while (pending.length > 0) {
    const dir = pending.pop()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      continue
    }
    if (entries.some((entry) => entry.name === 'HEAD' && entry.isFile())) {
      if (await hasWorktreeRegistrations(dir)) return true
      // Only nested modules matter here, not the object database or refs.
      pending.push(join(dir, 'modules'))
    } else {
      // Submodule names can contain multiple path segments.
      for (const entry of entries) if (entry.isDirectory()) pending.push(join(dir, entry.name))
    }
  }
  return false
}

/**
 * Only the repository's own .git is read (submodules included, under .git/modules):
 * walking the whole working tree took minutes on folders with large dependency trees.
 */
async function hasLinkedWorktrees(path: string): Promise<boolean> {
  let gitDir = join(path, '.git')
  // Gone since the scan, or a broken link: nothing there to link to, and one folder must not sink the whole plan.
  const stat = await statPath(gitDir).catch(() => null)
  if (!stat) return false
  if (!stat.isDirectory()) {
    const match = /^gitdir:\s*(.+)$/m.exec(await readFile(gitDir, 'utf8'))
    if (!match) return false
    gitDir = resolve(path, match[1].trim())
  }
  // The folder itself may be a linked checkout, with an absolute backlink.
  return (await pathExists(join(gitDir, 'commondir'))) || await hasWorktreeRegistrations(gitDir) || await hasModuleWorktrees(gitDir)
}

/** Folders above the target that are themselves repositories (the repository's own folder aside). */
async function repositoriesAboveTarget(root: string, move: RepoMove): Promise<string[]> {
  const found: string[] = []
  for (let dir = dirname(move.to); isInside(root, dir); dir = dirname(dir)) {
    if ((await hasGitDir(dir)) && !samePath(dir, move.from)) found.push(dir)
  }
  return found
}

/** The base folder may already be that account's folder — no root/acme/acme/site then. */
function targetFor(root: string, repoPath: string, folders: string[]): string {
  const parent = samePath(basename(root), folders[folders.length - 1]) ? root : join(root, ...folders)
  return join(parent, basename(repoPath))
}

/**
 * Orders the moves so each one runs after the repositories in its way have left
 * (say root/acme, whose account is also acme). Returns what could be scheduled:
 * a repository in the way that stays put — or two waiting on each other — leaves
 * the remaining moves out, so the preview never promises what can't happen.
 */
async function scheduleMoves(root: string, moves: RepoMove[]): Promise<{ scheduled: RepoMove[]; blocked: RepoMove[] }> {
  const inTheWay = new Map(await Promise.all(moves.map(async (move) => [move, await repositoriesAboveTarget(root, move)] as const)))
  const scheduled: RepoMove[] = []
  const gone = new Set<string>()
  let pending = moves
  for (;;) {
    const ready = pending.filter((move) => inTheWay.get(move)!.every((dir) => gone.has(pathKey(dir))))
    if (ready.length === 0) return { scheduled, blocked: pending }
    scheduled.push(...ready)
    for (const move of ready) gone.add(pathKey(move.from))
    pending = pending.filter((move) => !ready.includes(move))
  }
}

export async function planReorganization(rootPath: string): Promise<ReorganizePlan> {
  const root = resolve(rootPath)
  const plan: ReorganizePlan = { root, rootIsRepository: false, moves: [], alreadyOrganized: 0, skipped: [] }
  if (await hasGitDir(root)) return { ...plan, rootIsRepository: true }

  // Every repository, not the first 200 of the open-folder list: the plan must cover the whole folder.
  const found = await scanForRepositories(root, SCAN_DEPTH, Infinity)
  const remotes = await Promise.all(found.map((path) => getRemoteUrl(path).catch(() => null)))

  const candidates: RepoMove[] = []
  found.forEach((path, index) => {
    const remote = remotes[index]
    if (!remote) {
      plan.skipped.push({ path, reason: 'noRemote' })
      return
    }
    const folders = ownerFolders(parseRemoteUrl(remote)?.owner ?? '')
    if (!folders) {
      plan.skipped.push({ path, reason: 'unknownOwner' })
      return
    }
    const to = targetFor(root, path, folders)
    if (samePath(path, to)) plan.alreadyOrganized++
    else candidates.push({ from: path, to })
  })

  const claimed = new Set<string>()
  const possible: RepoMove[] = []
  for (const move of candidates.sort((a, b) => a.to.localeCompare(b.to))) {
    if (await hasLinkedWorktrees(move.from)) {
      plan.skipped.push({ path: move.from, reason: 'hasWorktrees', target: move.to })
    } else if (claimed.has(pathKey(move.to)) || (await pathExists(move.to))) {
      plan.skipped.push({ path: move.from, reason: 'targetExists', target: move.to })
    } else {
      claimed.add(pathKey(move.to))
      possible.push(move)
    }
  }

  const { scheduled, blocked } = await scheduleMoves(root, possible)
  plan.moves = scheduled
  for (const move of blocked) plan.skipped.push({ path: move.from, reason: 'ownerFolderIsRepo', target: move.to })
  return plan
}

function isLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

// Antivirus, the indexer or a background `git` can hold a folder for a moment.
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (err) {
      if (attempt >= RENAME_ATTEMPTS || !isLockError(err)) throw err
      await sleep(RENAME_RETRY_MS)
    }
  }
}

/** Walks up from `from`, stopping below `stop`. rmdir only takes empty folders, so anything with content stays. */
async function removeEmptyFolders(from: string, stop: string): Promise<void> {
  try {
    for (let dir = from; isInside(stop, dir); dir = dirname(dir)) await rmdir(dir)
  } catch {
    // Not empty, or held open: nothing to tidy up.
  }
}

async function moveRepository(move: RepoMove, root: string): Promise<void> {
  // root/acme → root/acme/acme: a folder can't be renamed into itself, so it
  // steps aside first and the account's folder is created where it was.
  if (isInside(move.from, move.to)) {
    const aside = join(root, `.ogd-move-${randomUUID()}`)
    await renameWithRetry(move.from, aside)
    try {
      await mkdir(dirname(move.to), { recursive: true })
      await renameWithRetry(aside, move.to)
    } catch (err) {
      // Only what this move created goes: the folder above the original stays,
      // or the repository would have nowhere to come back to.
      await removeEmptyFolders(dirname(move.to), dirname(move.from))
      try {
        await renameWithRetry(aside, move.from)
      } catch {
        throw new StrandedRepositoryError(aside)
      }
      throw err
    }
    return
  }

  await mkdir(dirname(move.to), { recursive: true })
  try {
    await renameWithRetry(move.from, move.to)
  } catch (err) {
    await removeEmptyFolders(dirname(move.to), root)
    throw err
  }
  await removeEmptyFolders(dirname(move.from), root)
}

/** What Git sees in a repository, taken before the move and compared after it. */
interface RepoSnapshot {
  head: string | null
  origin: string | null
  /** Null when `git status` works; otherwise its first line of error. */
  statusError: string | null
}

async function snapshot(path: string): Promise<RepoSnapshot> {
  const [head, origin, status] = await Promise.all([
    readGit(['rev-parse', '--verify', '--quiet', 'HEAD'], path),
    getRemoteUrl(path).catch(() => null),
    readGit(['status', '--porcelain', '--untracked-files=no'], path)
  ])
  return {
    head: head.exitCode === 0 ? head.stdout.trim() : null,
    origin,
    statusError: status.exitCode === 0 ? null : firstErrorLine(status.stderr, `exit ${status.exitCode}`)
  }
}

/** Looks at the repository in its new folder: the first thing that isn't as it was, or null when it all checks out. */
async function checkMoved(move: RepoMove, before: RepoSnapshot | null): Promise<{ problem: RepoCheckProblem; detail?: string } | null> {
  // After root/acme → root/acme/acme the old path is the account folder, so only a repository there counts.
  if (await pathExists(join(move.from, '.git'))) return { problem: 'leftBehind' }
  try {
    const top = await readGit(['rev-parse', '--show-toplevel'], move.to)
    if (top.exitCode !== 0) return { problem: 'notRepository', detail: firstErrorLine(top.stderr, '') || undefined }
    // Git reports the physical path: under a symlinked root (macOS /var → /private/var) only the real one matches.
    const found = resolve(top.stdout.trim())
    if (!samePath(found, move.to) && !samePath(found, await realpath(move.to))) {
      return { problem: 'notRepository', detail: top.stdout.trim() }
    }
    if (!before) return null
    const after = await snapshot(move.to)
    if (after.head !== before.head) return { problem: 'headChanged' }
    if (after.origin !== before.origin) return { problem: 'remoteChanged' }
    // A status that already failed before the move isn't the move's doing.
    if (after.statusError && !before.statusError) return { problem: 'statusFails', detail: after.statusError }
    return null
  } catch (err) {
    return { problem: 'notRepository', detail: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Moves what the user confirmed. The plan is worked out again here rather than
 * trusted from the renderer, and a repository that no longer fits it stays put.
 * One failure never stops the rest; renames are atomic, so each repository is
 * either fully in the old place or fully in the new one. Each moved repository
 * is then checked in its new folder; one that doesn't check out is reported, not moved back.
 */
export async function applyReorganization(
  rootPath: string,
  confirmedMoves: RepoMove[],
  onProgress: (progress: RepoMoveProgress) => void = () => {}
): Promise<Pick<ReorganizeResult, 'moved' | 'failed' | 'suspect'>> {
  const plan = await planReorganization(rootPath)
  const planned = new Map(plan.moves.map((move) => [pathKey(move.from), move]))
  const result: Pick<ReorganizeResult, 'moved' | 'failed' | 'suspect'> = { moved: [], failed: [], suspect: [] }

  const fail = (move: RepoMove, reason: RepoMoveFailure, detail?: string): void => {
    result.failed.push({ ...move, reason, detail })
    onProgress({ from: move.from, state: 'failed' })
  }

  const confirmed = new Set<string>()
  for (const move of confirmedMoves) {
    const key = pathKey(resolve(move.from))
    const current = planned.get(key)
    if (!current || !samePath(current.to, resolve(move.to))) fail(move, 'planChanged')
    else confirmed.add(key)
  }

  for (const move of plan.moves) {
    if (!confirmed.has(pathKey(move.from))) continue
    // Earlier moves may have failed: what looked clear in the plan may not be.
    const inTheWay = await repositoriesAboveTarget(plan.root, move)
    if (await pathExists(move.to)) fail(move, 'targetExists')
    // Names the repository holding the account folder: it couldn't be moved out of the way.
    else if (inTheWay.length > 0) fail(move, 'ownerFolderIsRepo', inTheWay[0])
    else {
      onProgress({ from: move.from, state: 'moving' })
      // Without a picture of before, the check still confirms Git finds the repository where it went.
      const before = await snapshot(move.from).catch(() => null)
      try {
        await moveRepository(move, plan.root)
      } catch (err) {
        if (err instanceof StrandedRepositoryError) fail(move, 'stranded', err.location)
        else if (isLockError(err)) fail(move, 'inUse')
        else fail(move, 'other', err instanceof Error ? err.message : String(err))
        continue
      }
      result.moved.push(move)
      onProgress({ from: move.from, state: 'checking' })
      const issue = await checkMoved(move, before)
      if (issue) result.suspect.push({ ...move, ...issue })
      onProgress({ from: move.from, state: issue ? 'suspect' : 'moved' })
    }
  }
  return result
}

/** The folders have already changed when the recents are written, so that failing can't hide what moved. */
export async function reorganizeRepositories(
  rootPath: string,
  confirmedMoves: RepoMove[],
  onProgress?: (progress: RepoMoveProgress) => void
): Promise<ReorganizeResult> {
  const result = await applyReorganization(rootPath, confirmedMoves, onProgress)
  try {
    return { ...result, recent: await moveRecentRepositories(result.moved) }
  } catch (err) {
    return {
      ...result,
      recent: await listRecentRepositories(),
      recentError: err instanceof Error ? err.message : String(err)
    }
  }
}
