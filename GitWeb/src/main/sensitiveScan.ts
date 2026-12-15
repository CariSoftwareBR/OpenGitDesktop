import { open } from 'fs/promises'
import { join } from 'path'
import { readGit, throwOnFailure } from './gitProcess'
import { getSettings } from './settings'
import { tMain } from './i18n'
import { findingPaths, scanForSensitive, type SensitiveScanResult } from '../shared/sensitiveFiles'

/**
 * `staged`: what the next commit would contain.
 * `all`: everything the AI's auto-stage would add (tracked changes and new
 * files) — scanned before it stages, so the approval card can already show it.
 */
export type SensitiveScanScope = 'staged' | 'all'

// Untracked files are read from disk: bigger ones are almost never config.
const MAX_UNTRACKED_BYTES = 512 * 1024
// A folder of thousands of new files (a build output not yet ignored) must
// not stall the AI's approval card: past this many, only their names count.
const MAX_UNTRACKED_READS = 500

function splitZ(output: string): string[] {
  return output.split('\0').filter(Boolean)
}

// null: unreadable or binary; TOO_BIG: over MAX_UNTRACKED_BYTES, content unread.
const TOO_BIG = Symbol('tooBig')

async function readTextFile(path: string): Promise<string | null | typeof TOO_BIG> {
  const handle = await open(path, 'r').catch(() => null)
  if (!handle) return null
  try {
    const { size } = await handle.stat()
    if (size > MAX_UNTRACKED_BYTES) return TOO_BIG
    const buffer = Buffer.alloc(size)
    await handle.read(buffer, 0, size, 0)
    // A NUL byte early on means binary: nothing to read line by line.
    if (buffer.subarray(0, 8192).includes(0)) return null
    return buffer.toString('utf8')
  } finally {
    await handle.close()
  }
}

// -c core.quotePath=false keeps non-ASCII paths readable in the diff headers.
// --diff-filter=d: a deletion only removes content, it never adds a secret.
const DIFF_ARGS = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '-U0', '--diff-filter=d']

/** `indexEnv`: points git at another index file, such as the private copy an approved commit is checked in. */
export async function scanSensitive(cwd: string, scope: SensitiveScanScope, indexEnv?: Record<string, string>): Promise<SensitiveScanResult> {
  const staged = await readGit([...DIFF_ARGS, '--cached'], cwd, indexEnv)
  throwOnFailure(staged, ['diff', '--cached'])
  const stagedNames = await readGit(['diff', '--cached', '--name-only', '-z', '--diff-filter=d'], cwd, indexEnv)
  throwOnFailure(stagedNames, ['diff', '--cached', '--name-only'])
  if (scope === 'staged') return { findings: scanForSensitive(splitZ(stagedNames.stdout), staged.stdout), truncated: false }

  const unstaged = await readGit([...DIFF_ARGS], cwd, indexEnv)
  throwOnFailure(unstaged, ['diff'])
  const unstagedNames = await readGit(['diff', '--name-only', '-z', '--diff-filter=d'], cwd, indexEnv)
  throwOnFailure(unstagedNames, ['diff', '--name-only'])
  const untracked = await readGit(['ls-files', '--others', '--exclude-standard', '-z'], cwd, indexEnv)
  throwOnFailure(untracked, ['ls-files', '--others'])

  const untrackedPaths = splitZ(untracked.stdout)
  const extraFiles: { path: string; content: string }[] = []
  let truncated = untrackedPaths.length > MAX_UNTRACKED_READS
  for (const path of untrackedPaths.slice(0, MAX_UNTRACKED_READS)) {
    const content = await readTextFile(join(cwd, path))
    if (content === TOO_BIG) truncated = true
    else if (content !== null) extraFiles.push({ path, content })
  }
  const paths = [...new Set([...splitZ(stagedNames.stdout), ...splitZ(unstagedNames.stdout), ...untrackedPaths])]
  return { findings: scanForSensitive(paths, `${staged.stdout}\n${unstaged.stdout}`, extraFiles), truncated }
}

/**
 * The main-process guard behind every commit path: with the check on and set
 * to block, a commit carrying a finding is refused here, whatever the renderer
 * did. In warn mode the renderer asks first; the commit itself goes through.
 */
export async function assertNoBlockedSensitive(cwd: string, indexEnv?: Record<string, string>): Promise<void> {
  const settings = await getSettings()
  if (!settings.sensitiveCheck || settings.sensitiveCheckMode !== 'block') return
  // Concluding a merge records what both histories already hold: a secret the
  // other branch committed is not this commit's to block (the UI skips it too).
  if ((await readGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], cwd)).exitCode === 0) return
  const { findings } = await scanSensitive(cwd, 'staged', indexEnv)
  if (findings.length > 0) throw new Error(tMain().git.sensitiveBlocked(findingPaths(findings).join(', ')))
}

// Publishing pushes the whole history, so the check looks at the commits
// reachable from HEAD — capped, because git's output is held in memory and a
// long history is rarely the fresh project this is meant for.
const MAX_HISTORY_COMMITS = 500

/** Sensitive files anywhere in the history about to be pushed for the first time. */
export async function scanHistory(cwd: string): Promise<SensitiveScanResult> {
  const range = ['--max-count', String(MAX_HISTORY_COMMITS), 'HEAD']
  const names = await readGit(['log', '--name-only', '--format=', '--diff-filter=d', '-z', ...range], cwd)
  throwOnFailure(names, ['log', '--name-only'])
  const patch = await readGit(['-c', 'core.quotePath=false', 'log', '-p', '--no-color', '--no-ext-diff', '-U0', '--diff-filter=d', '--format=', ...range], cwd)
  throwOnFailure(patch, ['log', '-p'])
  const paths = [...new Set(names.stdout.split(/[\0\n]/).filter(Boolean))]
  const count = await readGit(['rev-list', '--count', 'HEAD'], cwd)
  throwOnFailure(count, ['rev-list', '--count'])
  return { findings: scanForSensitive(paths, patch.stdout), truncated: Number(count.stdout.trim()) > MAX_HISTORY_COMMITS }
}
