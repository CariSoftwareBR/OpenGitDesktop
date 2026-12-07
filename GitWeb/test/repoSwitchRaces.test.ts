import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GraphCommit, RepoStatus } from '../src/shared/git'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const status = vi.fn()
const graphLog = vi.fn()
const commit = vi.fn()
const push = vi.fn()
const init = vi.fn()
const initialCommit = vi.fn()
vi.stubGlobal('window', {
  api: {
    git: {
      isRepository: async () => true,
      status,
      branches: async () => [],
      remoteBranches: async () => [],
      graphLog,
      commit,
      push,
      init,
      initialCommit
    },
    recentRepos: { add: async () => ({ repos: [], groups: [] }) },
    settings: { setLastRepositoryPath: async () => undefined }
  }
})
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
vi.mock('../src/renderer/src/lib/branchProtection', () => ({ directPushBlock: async () => null }))

const { useRepoStore } = await import('../src/renderer/src/store/repoStore')
const { useAppSettingsStore } = await import('../src/renderer/src/store/appSettingsStore')

function repoStatus(branch: string, upstream: string | null, paths: string[] = []): RepoStatus {
  return { branch, upstream, ahead: 0, behind: 0, entries: paths.map((path) => ({ path, index: '?', worktree: '?' })) }
}

beforeEach(() => {
  for (const fn of [status, graphLog, commit, push, init, initialCommit]) fn.mockReset()
  status.mockResolvedValue(repoStatus('main', 'origin/main'))
  graphLog.mockResolvedValue([])
  useRepoStore.setState({ currentRepoPath: null, status: null, isBusy: false, error: null, log: [], logScope: 'branch' })
})

describe('openRepository', () => {
  it('leaves the start screen usable when closed while still loading', async () => {
    const slow = deferred<RepoStatus>()
    status.mockReturnValueOnce(slow.promise)
    const opening = useRepoStore.getState().openRepository('/big')
    await vi.waitFor(() => expect(useRepoStore.getState().currentRepoPath).toBe('/big'))
    useRepoStore.getState().closeRepository()
    slow.resolve(repoStatus('main', null))
    await opening
    expect(useRepoStore.getState().isBusy).toBe(false)
  })

  it('drops the previous repo status as soon as another repo opens', async () => {
    useRepoStore.setState({ currentRepoPath: '/A', status: repoStatus('main', null, ['only-in-a.txt']) })
    const slow = deferred<RepoStatus>()
    status.mockReturnValueOnce(slow.promise)
    const opening = useRepoStore.getState().openRepository('/B')
    await vi.waitFor(() => expect(useRepoStore.getState().currentRepoPath).toBe('/B'))
    expect(useRepoStore.getState().status).toBeNull()
    slow.resolve(repoStatus('main', null))
    await opening
  })
})

describe('createRepository', () => {
  it('keeps the reason the first commit failed after opening the repo', async () => {
    init.mockResolvedValue(undefined)
    initialCommit.mockRejectedValue(new Error('sensitive file blocked'))
    await useRepoStore.getState().createRepository('/new', { initialCommit: true })
    expect(useRepoStore.getState().currentRepoPath).toBe('/new')
    expect(useRepoStore.getState().error).toContain('sensitive file blocked')
  })
})

describe('commitChanges with commit-and-push', () => {
  it('pushes the branch of the repo committed to, even after switching repos', async () => {
    useAppSettingsStore.setState({ settings: { commitAndPush: true } as never })
    status.mockImplementation(async (path: string) => (path === '/A' ? repoStatus('main', 'origin/main') : repoStatus('experiment', null)))
    useRepoStore.setState({ currentRepoPath: '/A', status: repoStatus('main', 'origin/main', ['x']) })
    const committing = deferred<void>()
    commit.mockReturnValue(committing.promise)
    push.mockResolvedValue(undefined)

    const done = useRepoStore.getState().commitChanges('msg', '')
    await vi.waitFor(() => expect(commit).toHaveBeenCalled())
    await useRepoStore.getState().openRepository('/B')
    committing.resolve()
    await done

    expect(push).toHaveBeenCalledWith('/A', 'main', false)
  })
})

describe('refreshLog', () => {
  it('keeps the newest request when an older one answers last', async () => {
    useRepoStore.setState({ currentRepoPath: '/repo' })
    const older = deferred<GraphCommit[]>()
    const newer = deferred<GraphCommit[]>()
    graphLog.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)

    const first = useRepoStore.getState().refreshLog()
    const second = useRepoStore.getState().refreshLog()
    newer.resolve([{ hash: 'new' } as GraphCommit])
    await second
    older.resolve([{ hash: 'old' } as GraphCommit])
    await first

    expect(useRepoStore.getState().log.map((c) => c.hash)).toEqual(['new'])
  })
})
