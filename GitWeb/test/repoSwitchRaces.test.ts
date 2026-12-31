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
const addPullRequestComment = vi.fn()
const addPullRequestReviewComment = vi.fn()
const submitPullRequestReview = vi.fn()
const setPullRequestState = vi.fn()
const createPullRequest = vi.fn()
const loginWithPat = vi.fn()
const deviceFlowStart = vi.fn()
const deviceFlowPoll = vi.fn()
vi.stubGlobal('window', {
  api: {
    git: {
      repositoryRoot: async (path: string) => path,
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
      getPullRequest: async () => ({ number: 7, state: 'open', headSha: 'abc' }),
      addPullRequestComment,
      addPullRequestReviewComment,
      submitPullRequestReview,
      setPullRequestState,
      createPullRequest,
      loginWithPat,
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
const { useGithubAuthStore } = await import('../src/renderer/src/store/githubAuthStore')

function repoStatus(branch: string, upstream: string | null, paths: string[] = []): RepoStatus {
  return { branch, upstream, ahead: 0, behind: 0, mergeInProgress: false, operation: null, entries: paths.map((path) => ({ path, index: '?', worktree: '?' })) }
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
    useRepoStore.setState({ view: 'messages' })
    useRepoStore.getState().closeRepository()
    // Going back lands on the recent repositories, whatever was open.
    expect(useRepoStore.getState().view).toBe('changes')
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

describe('an action that ends after another repository was opened', () => {
  it('leaves what is on screen alone and names the repository that failed', async () => {
    const slow = deferred<void>()
    commit.mockReturnValueOnce(slow.promise)
    useRepoStore.setState({ currentRepoPath: '/work/A', status: repoStatus('main', 'origin/main') })
    const committing = useRepoStore.getState().commitChanges('x', '')
    await vi.waitFor(() => expect(commit).toHaveBeenCalled())
    await useRepoStore.getState().openRepository('/work/B')
    useRepoStore.setState({ selectedFile: { path: 'b.txt', staged: false, conflicted: false } as never, diffText: 'diff of B', isBusy: true })
    slow.reject(new Error('hook refused'))
    expect(await committing).toBe(false)
    const now = useRepoStore.getState()
    expect([now.selectedFile?.path, now.diffText, now.isBusy]).toEqual(['b.txt', 'diff of B', true])
    expect(now.error).toBe('A: hook refused')
  })

  it('says the commit was made when only the push failed', async () => {
    useAppSettingsStore.setState({ settings: { commitAndPush: true } as never })
    useRepoStore.setState({ currentRepoPath: '/work/A', status: repoStatus('main', 'origin/main') })
    commit.mockResolvedValue(undefined)
    push.mockRejectedValue(new Error('offline'))
    expect(await useRepoStore.getState().commitChanges('x', '')).toBe(true)
    expect(useRepoStore.getState().error).toContain('offline')
    expect(useRepoStore.getState().isBusy).toBe(false)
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

describe('focusCommitInHistory', () => {
  it('does not overwrite the log of a scope chosen while it was loading', async () => {
    useRepoStore.setState({ currentRepoPath: '/repo' })
    const focusing = deferred<GraphCommit[]>()
    graphLog.mockReturnValueOnce(focusing.promise).mockResolvedValueOnce([{ hash: 'every-branch' } as GraphCommit])

    const shown = useRepoStore.getState().focusCommitInHistory('target')
    await vi.waitFor(() => expect(graphLog).toHaveBeenCalledTimes(1))
    await useRepoStore.getState().setLogScope('all')
    focusing.resolve([{ hash: 'target' } as GraphCommit])

    expect(await shown).toBe(false)
    expect(useRepoStore.getState().log.map((c) => c.hash)).toEqual(['every-branch'])
  })

  it('lets a refresh under way land when the commit is already listed', async () => {
    useRepoStore.setState({ currentRepoPath: '/repo', logPath: null, log: [{ hash: 'old' } as GraphCommit] })
    const refreshing = deferred<GraphCommit[]>()
    graphLog.mockReturnValueOnce(refreshing.promise)
    commitFiles.mockResolvedValue([])

    const refresh = useRepoStore.getState().refreshLog()
    expect(await useRepoStore.getState().focusCommitInHistory('old')).toBe(true)
    refreshing.resolve([{ hash: 'new' } as GraphCommit, { hash: 'old' } as GraphCommit])
    await refresh
    expect(useRepoStore.getState().log.map((c) => c.hash)).toEqual(['new', 'old'])
  })
})

describe('selectCommit', () => {
  it('does not bring back a commit cleared while its files were loading', async () => {
    useRepoStore.setState({ currentRepoPath: '/repo' })
    const files = deferred<unknown[]>()
    commitFiles.mockReturnValueOnce(files.promise)

    const selecting = useRepoStore.getState().selectCommit('abc')
    useRepoStore.getState().clearSelectedCommit()
    files.resolve([{ path: 'a.txt' }])
    await selecting

    expect(useRepoStore.getState().selectedCommit).toBeNull()
    expect(commitDiff).not.toHaveBeenCalled()
  })
})

describe('applyHunk', () => {
  const shownDiff = ['diff --git a/a.txt b/a.txt', 'index 1111111..2222222 100644', '--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-old', '+new', ''].join('\n')

  it('leaves alone a file clicked while the hunk was being applied', async () => {
    const modified = (path: string) => ({ path, index: ' ', worktree: 'M' })
    status.mockResolvedValue({ ...repoStatus('main', null), entries: [modified('a.txt'), modified('b.txt')] })
    useRepoStore.setState({
      currentRepoPath: '/repo',
      status: { ...repoStatus('main', null), entries: [modified('a.txt'), modified('b.txt')] },
      selectedFile: { path: 'a.txt', staged: false, conflicted: false },
      diffText: shownDiff,
      isHunkBusy: false
    })
    diff.mockResolvedValueOnce(shownDiff)
    const applying = deferred<void>()
    applyPatch.mockReturnValueOnce(applying.promise)

    const staging = useRepoStore.getState().applyHunk('a.txt', 0, 'stage')
    await vi.waitFor(() => expect(applyPatch).toHaveBeenCalled())
    await useRepoStore.getState().selectFile('b.txt', false)
    applying.resolve()
    await staging

    expect(useRepoStore.getState().error).toBeNull()
    expect(useRepoStore.getState().selectedFile?.path).toBe('b.txt')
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

  it('stays busy until the comment is sent, whatever loads meanwhile', async () => {
    const pr = { number: 7, state: 'closed', merged: true }
    usePullRequestStore.setState({ remote, user: { login: 'me' }, pullRequests: [pr], detail: { pr, files: [], comments: [], selectedFile: null }, isBusy: false } as never)
    const sending = deferred<unknown>()
    addPullRequestComment.mockReturnValueOnce(sending.promise)
    listPullRequests.mockResolvedValueOnce([pr])
    listPullRequestComments.mockResolvedValue([])

    const comment = usePullRequestStore.getState().addComment('hi')
    await usePullRequestStore.getState().refreshPullRequests()
    expect(usePullRequestStore.getState().isBusy).toBe(true)
    sending.resolve({ id: 1, body: 'hi' })
    expect(await comment).toBe(true)
    expect(usePullRequestStore.getState().isBusy).toBe(false)
  })

  it('is free again after going back from a pull request still loading', async () => {
    const pr = { number: 7, state: 'closed', merged: true }
    usePullRequestStore.setState({ remote, user: { login: 'me' }, pullRequests: [pr], detail: null, isBusy: false } as never)
    const files = deferred<unknown[]>()
    listPullRequestFiles.mockReturnValueOnce(files.promise)
    listPullRequestComments.mockResolvedValueOnce([])

    const selecting = usePullRequestStore.getState().selectPullRequest(7)
    usePullRequestStore.getState().clearPullRequestDetail()
    files.resolve([])
    await selecting
    expect(usePullRequestStore.getState().isBusy).toBe(false)
    expect(usePullRequestStore.getState().detail).toBeNull()
  })

  it('drops the text of a new pull request with the repository it was for', async () => {
    usePullRequestStore.getState().setNewPullRequest({ title: 'mine' })
    expect(usePullRequestStore.getState().newPullRequest).toEqual({ title: 'mine', body: '' })
    remoteUrl.mockResolvedValueOnce(null)
    await usePullRequestStore.getState().detectRemote()
    expect(usePullRequestStore.getState().newPullRequest).toEqual({ title: '', body: '' })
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

describe('a pull request action answered after another repository was opened', () => {
  const pr = { number: 7, title: 'x', state: 'open', merged: false, headSha: 'abc', headRef: 'f' }
  const store = usePullRequestStore.getState
  const actions: [string, ReturnType<typeof vi.fn>, () => Promise<unknown>][] = [
    ['addComment', addPullRequestComment, () => store().addComment('hi')],
    ['addLineComment', addPullRequestReviewComment, () => store().addLineComment('a.txt', 1, 'hi')],
    ['submitReview', submitPullRequestReview, () => store().submitReview('COMMENT', 'hi')],
    ['setState', setPullRequestState, () => store().setState('closed')],
    ['createPullRequest', createPullRequest, () => store().createPullRequest({ title: 'x', body: '', head: 'f', base: 'main', draft: false })],
    ['loginWithToken', loginWithPat, () => store().loginWithToken('t')]
  ]

  /** Repository B on screen: busy with its own load, and with a PR of the same number. */
  async function switchDuring(call: ReturnType<typeof vi.fn>, action: () => Promise<unknown>, settle: (d: ReturnType<typeof deferred>) => void) {
    call.mockReset()
    listPullRequestComments.mockResolvedValue([{ id: 1, body: 'from A' }])
    listPullRequests.mockResolvedValue([])
    remoteUrl.mockResolvedValue(null)
    usePullRequestStore.setState({
      remote: { host: 'github.com', owner: 'a', repo: 'a' },
      user: { login: 'me' },
      pullRequests: [pr],
      detail: { pr, files: [], comments: [], selectedFile: null }
    } as never)
    const answer = deferred<unknown>()
    call.mockReturnValueOnce(answer.promise)
    const running = action()
    await vi.waitFor(() => expect(call).toHaveBeenCalled())
    await store().detectRemote()
    const shown = { user: { login: 'b' }, detail: { pr, files: [], comments: [], selectedFile: null }, isBusy: true, error: null, successMessage: null }
    usePullRequestStore.setState(shown as never)
    settle(answer)
    await running
    expect(store()).toMatchObject(shown)
  }

  it.each(actions)('%s leaves the new screen alone', (_name, call, action) =>
    switchDuring(call, action, (answer) => answer.resolve({ id: 2, body: 'hi', number: 8, login: 'me' }))
  )

  it.each(actions)('%s leaves the new screen alone when it fails', (_name, call, action) =>
    switchDuring(call, action, (answer) => answer.reject(new Error('from A')))
  )
})

describe('github sign-in', () => {
  it('does not let a closed device flow settle onto the one opened after it', async () => {
    useGithubAuthStore.setState({ deviceFlow: null })
    const first = deferred<unknown>()
    deviceFlowStart
      .mockResolvedValueOnce({ flowId: 'A', userCode: 'AAAA', verificationUri: 'u' })
      .mockResolvedValueOnce({ flowId: 'B', userCode: 'BBBB', verificationUri: 'u' })
    deviceFlowPoll.mockReturnValueOnce(first.promise).mockReturnValueOnce(new Promise(() => undefined))

    const closed = useGithubAuthStore.getState().startDeviceFlowLogin('github.com')
    await vi.waitFor(() => expect(deviceFlowPoll).toHaveBeenCalledTimes(1))
    useGithubAuthStore.getState().clearDeviceFlow()
    void useGithubAuthStore.getState().startDeviceFlowLogin('github.com')
    await vi.waitFor(() => expect(deviceFlowPoll).toHaveBeenCalledTimes(2))
    first.resolve({ status: 'cancelled' })

    expect(await closed).toBeNull()
    expect(useGithubAuthStore.getState().deviceFlow).toMatchObject({ flowId: 'B', status: 'polling' })
  })

  it('does not let a session read started before a sign-in undo it', async () => {
    useGithubAuthStore.setState({ user: null, userHost: null, userLoading: false })
    const session = deferred<unknown>()
    getSession.mockReturnValueOnce(session.promise)

    const loading = useGithubAuthStore.getState().loadCurrentUser('github.com')
    useGithubAuthStore.getState().setCurrentUser({ login: 'me' } as never, 'github.com')
    session.resolve(null)
    await loading

    expect(useGithubAuthStore.getState().user?.login).toBe('me')
    expect(useGithubAuthStore.getState().userLoading).toBe(false)
  })
})
