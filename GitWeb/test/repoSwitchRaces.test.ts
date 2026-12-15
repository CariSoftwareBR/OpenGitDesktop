import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GraphCommit, RepoStatus } from '../src/shared/git'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: Error) => void } {
  let resolve: (value: T) => void = () => undefined
  let reject: (err: Error) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const status = vi.fn()
const graphLog = vi.fn()
const commit = vi.fn()
const push = vi.fn()
const init = vi.fn()
const initialCommit = vi.fn()
const branches = vi.fn()
const stashList = vi.fn()
const commitFiles = vi.fn()
const commitDiff = vi.fn()
const diff = vi.fn()
const applyPatch = vi.fn()
const remoteUrl = vi.fn()
const listPullRequests = vi.fn()
const listPullRequestFiles = vi.fn()
const listPullRequestComments = vi.fn()
const getSession = vi.fn()
const deviceFlowStart = vi.fn()
const deviceFlowPoll = vi.fn()
vi.stubGlobal('window', {
  api: {
    git: {
      isRepository: async () => true,
      status,
      branches,
      remoteBranches: async () => [],
      graphLog,
      commit,
      push,
      init,
      initialCommit,
      stashList,
      commitFiles,
      commitDiff,
      diff,
      applyPatch,
      remoteUrl
    },
    github: {
      listPullRequests,
      listPullRequestFiles,
      listPullRequestComments,
      getPullRequest: async () => ({}),
      getSession,
      deviceFlowStart,
      deviceFlowPoll
    },
    recentRepos: { add: async () => ({ repos: [], groups: [] }) },
    settings: { setLastRepositoryPath: async () => undefined }
  }
})
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
vi.mock('../src/renderer/src/lib/branchProtection', () => ({ directPushBlock: async () => null }))

const { useRepoStore } = await import('../src/renderer/src/store/repoStore')
const { useAppSettingsStore } = await import('../src/renderer/src/store/appSettingsStore')
const { usePullRequestStore } = await import('../src/renderer/src/store/pullRequestStore')

function repoStatus(branch: string, upstream: string | null, paths: string[] = []): RepoStatus {
  return { branch, upstream, ahead: 0, behind: 0, entries: paths.map((path) => ({ path, index: '?', worktree: '?' })) }
}

beforeEach(() => {
  for (const fn of [status, graphLog, commit, push, init, initialCommit, branches, stashList, commitFiles, commitDiff, diff, applyPatch, remoteUrl]) fn.mockReset()
  for (const fn of [listPullRequests, listPullRequestFiles, listPullRequestComments, getSession, deviceFlowStart, deviceFlowPoll]) fn.mockReset()
  status.mockResolvedValue(repoStatus('main', 'origin/main'))
  graphLog.mockResolvedValue([])
  branches.mockResolvedValue([])
  commitDiff.mockResolvedValue('')
  diff.mockResolvedValue('')
  useRepoStore.setState({
    currentRepoPath: null,
    status: null,
    isBusy: false,
    error: null,
    log: [],
    logScope: 'branch',
    logPath: null,
    selectedCommit: null,
    selectedFile: null
  })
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

describe('refreshBranches and refreshStashes', () => {
  it('keep the newest branch list when an older one answers last', async () => {
    useRepoStore.setState({ currentRepoPath: '/repo' })
    const older = deferred<unknown[]>()
    const newer = deferred<unknown[]>()
    branches.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)

    const first = useRepoStore.getState().refreshBranches()
    const second = useRepoStore.getState().refreshBranches()
    newer.resolve([{ name: 'new', isCurrent: true }])
    await second
    older.resolve([{ name: 'old', isCurrent: true }])
    await first

    expect(useRepoStore.getState().branches.map((b) => b.name)).toEqual(['new'])
  })

  it('keep the newest stash list when an older one answers last', async () => {
    useRepoStore.setState({ currentRepoPath: '/repo', stashes: [] })
    const older = deferred<unknown[]>()
    const newer = deferred<unknown[]>()
    stashList.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)

    const first = useRepoStore.getState().refreshStashes()
    const second = useRepoStore.getState().refreshStashes()
    newer.resolve([])
    await second
    older.resolve([{ index: 0, message: 'old' }])
    await first

    expect(useRepoStore.getState().stashes).toEqual([])
  })
})

describe('pull request store', () => {
  const remote = { host: 'github.com', owner: 'acme', repo: 'site' }

  it('keeps the newest list, and no stale error, when an older load answers last', async () => {
    usePullRequestStore.setState({ remote, user: { login: 'me' }, pullRequests: [], error: null, isBusy: false } as never)
    const older = deferred<unknown[]>()
    const newer = deferred<unknown[]>()
    listPullRequests.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)

    const first = usePullRequestStore.getState().refreshPullRequests()
    const second = usePullRequestStore.getState().refreshPullRequests()
    newer.resolve([{ number: 2 }])
    await second
    expect(usePullRequestStore.getState().isBusy).toBe(false)
    older.reject(new Error('old failure'))
    await first

    expect(usePullRequestStore.getState().pullRequests.map((p) => p.number)).toEqual([2])
    expect(usePullRequestStore.getState().error).toBeNull()
  })

  it('does not show the previous repository PR once another repository is detected', async () => {
    const pr = { number: 1, state: 'closed', merged: true }
    usePullRequestStore.setState({ remote, user: { login: 'me' }, pullRequests: [pr], detail: null, isBusy: false } as never)
    const files = deferred<unknown[]>()
    listPullRequestFiles.mockReturnValueOnce(files.promise)
    listPullRequestComments.mockResolvedValueOnce([])

    const selecting = usePullRequestStore.getState().selectPullRequest(1)
    await vi.waitFor(() => expect(listPullRequestFiles).toHaveBeenCalled())
    useRepoStore.setState({ currentRepoPath: '/B' })
    remoteUrl.mockResolvedValueOnce(null)
    await usePullRequestStore.getState().detectRemote()
    files.resolve([{ filename: 'a.txt' }])
    await selecting

    expect(usePullRequestStore.getState().detail).toBeNull()
    expect(usePullRequestStore.getState().isBusy).toBe(false)
  })
})

