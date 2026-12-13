// Background "how far is this repo from origin/<default branch>?" check for the
// recent-repos list. All the git work happens in the main process
// (getRepoUpdateStatus), so one IPC round-trip per repo is enough.

import type { RepoUpdateStatus } from '../../../shared/git'
import { getT } from './i18n'

export type { RepoUpdateStatus, RepoUpdateResult, RepoUpdateState, RepoUpdateOutcome } from '../../../shared/git'

/**
 * `fetch: true` refreshes the remote-tracking refs first — required for the
 * commit counts to be current, since nothing else updates them. It costs a
 * network round-trip, so pass false right after an operation that already
 * fetched.
 */
export async function checkRepoUpdate(repoPath: string, fetch: boolean): Promise<RepoUpdateStatus> {
  return window.api.git.repoUpdateStatus(repoPath, { fetch })
}

// Mirrors the old app's SemaphoreSlim(2) throttle: hitting every repo's remote
// in parallel with no cap can hammer a slow network/VPN.
export async function runWithConcurrency<T>(
  items: T[],
  worker: (item: T) => Promise<void>,
  concurrency = 2
): Promise<void> {
  let index = 0
  async function pump(): Promise<void> {
    while (index < items.length) {
      await worker(items[index++])
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, pump))
}

// Local checks only spawn short git processes; fetches wait on the network,
// so a handful in flight hides most of the latency without flooding a VPN.
const LOCAL_CHECK_CONCURRENCY = 8
const FETCH_CONCURRENCY = 6

/**
 * The repositories that still need a `git fetch`: GitHub says in one request
 * where the rest point, and they already match. All of them if that fails.
 */
export async function reposNeedingFetch(paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set()
  return new Set(await window.api.git.reposNeedingFetch(paths).catch(() => paths))
}

/**
 * Two passes: first every repo is measured against its remote-tracking refs as
 * they are (no network, so the list fills in almost at once, flagged
 * `refreshing`), then the ones whose remote moved are fetched and measured
 * again; for the others that first answer was already the real one.
 */
export async function scanReposForUpdates(
  repoPaths: string[],
  onResult: (path: string, check: RepoUpdateStatus) => void
): Promise<void> {
  const toFetch: string[] = []
  const locals = new Map<string, RepoUpdateStatus>()
  await runWithConcurrency(
    repoPaths,
    async (path) => {
      try {
        const local = await checkRepoUpdate(path, false)
        // Without a remote there is nothing to fetch — this answer is final.
        if (local.state === 'noRemote') {
          onResult(path, local)
          return
        }
        locals.set(path, local)
        onResult(path, { ...local, refreshing: true })
      } catch {
        // Keep the placeholder; the fetch pass reports the real error.
      }
      toFetch.push(path)
    },
    LOCAL_CHECK_CONCURRENCY
  )

  // Same order as the cards, regardless of which local check finished first.
  const pending = repoPaths.filter((path) => toFetch.includes(path))
  const needed = await reposNeedingFetch(pending)
  for (const path of pending) {
    const local = locals.get(path)
    if (local && !needed.has(path)) onResult(path, local)
  }
  await runWithConcurrency(
    pending.filter((path) => needed.has(path) || !locals.has(path)),
    async (path) => {
      try {
        onResult(path, await checkRepoUpdate(path, true))
      } catch (err) {
        onResult(path, failedCheck(err))
      }
    },
    FETCH_CONCURRENCY
  )
}

const EMPTY_CHECK: Omit<RepoUpdateStatus, 'state' | 'message'> = {
  branch: null,
  defaultBranch: null,
  behindDefault: 0,
  aheadOfDefault: 0,
  hasLocalDefault: false,
  localDefaultBehind: 0,
  localDefaultAhead: 0,
  ahead: 0,
  behind: 0,
  localChanges: 0,
  canFastForward: false
}

/** A repo whose check threw — kept as a real status so one failure never blanks the row. */
export function failedCheck(err: unknown): RepoUpdateStatus {
  return { ...EMPTY_CHECK, state: 'failed', message: err instanceof Error ? err.message : String(err) }
}

export function checkingPlaceholder(): RepoUpdateStatus {
  return { ...EMPTY_CHECK, state: 'checking', message: getT().stores.checking }
}
