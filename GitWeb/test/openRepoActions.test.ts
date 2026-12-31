import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { allTranslations } from '../src/shared/i18n'

type Mocks = Record<string, ReturnType<typeof vi.fn>>
const git: Mocks = {}
const github: Mocks = {}
const fs: Mocks = {}
/** Every method answers with an empty list unless a test says otherwise. */
const auto = (mocks: Mocks): Mocks => new Proxy(mocks, { get: (target, key: string) => (target[key] ??= vi.fn(async () => [])) })
vi.stubGlobal('window', {
  api: {
    git: auto(git),
    github: auto(github),
    fs: auto(fs),
    recentRepos: { add: async () => ({ repos: [], groups: [] }) },
    settings: { setLastRepositoryPath: async () => undefined }
  }
})
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })
vi.mock('../src/renderer/src/lib/branchProtection', () => ({ directPushBlock: async () => null }))

const { useRepoStore } = await import('../src/renderer/src/store/repoStore')
const { usePullRequestStore } = await import('../src/renderer/src/store/pullRequestStore')
const { default: Markdown } = await import('../src/renderer/src/components/Markdown')
const repo = useRepoStore.getState
const prs = usePullRequestStore.getState

const status = (branch: string, extra: object = {}): never =>
  ({ branch, upstream: `origin/${branch}`, ahead: 0, behind: 0, operation: null, entries: [], ...extra }) as never
const pr = (extra: object = {}): object => ({
  number: 1, title: 't', state: 'open', merged: false, headRef: 'develop', headSha: 'sha1', headOwner: 'forker', baseRef: 'main', ...extra
})
const show = (shown: object): void => usePullRequestStore.setState({ detail: { pr: shown, files: [], comments: [], selectedFile: null } } as never)

/** Runs `action` in /A and opens /B before the call it waits on settles. */
async function openAnotherDuring(mocks: Mocks, name: string, settle: (done: { resolve: (v: unknown) => void; reject: (e: Error) => void }) => void, action: () => Promise<unknown>): Promise<void> {
  let done!: { resolve: (v: unknown) => void; reject: (e: Error) => void }
  mocks[name] = vi.fn(() => new Promise((resolve, reject) => (done = { resolve, reject })))
  const running = action()
  await vi.waitFor(() => expect(mocks[name]).toHaveBeenCalled())
  await repo().openRepository('/B')
  settle(done)
  await running
}

beforeEach(() => {
  for (const mocks of [git, github, fs]) for (const key of Object.keys(mocks)) delete mocks[key]
  git.repositoryRoot = vi.fn(async (path: string) => path)
  git.status = vi.fn(async (path: string) => status(path === '/B' ? 'b-main' : 'a-main'))
  git.remoteUrl = vi.fn(async () => 'https://github.com/me/r.git')
  github.getSession = vi.fn(async () => null)
  useRepoStore.setState({
    currentRepoPath: '/A', status: status('a-main'), branches: [], isBusy: false, error: null,
    switchBlocked: null, forcePushPrompt: null, view: 'changes', leaveViewGuard: null, selectedFile: null
  })
  usePullRequestStore.setState({
    remote: { host: 'github.com', owner: 'me', repo: 'r' } as never, user: { login: 'me' } as never, pullRequests: [], detail: null, lastMerged: null, error: null
  })
})

describe('another repository opened while an action runs', () => {
  it('gets no dialog about a switch that was not its own', async () => {
    await openAnotherDuring(git, 'switchBranch', (d) => d.resolve({ switched: false, blockingFiles: ['f'] }), () => repo().switchBranch('x'))
    expect(repo().currentRepoPath).toBe('/B')
    expect(repo().switchBlocked).toBeNull()
  })

  it('gets no force push question about a branch that is not its own', async () => {
    const rewritten = allTranslations((messages) => messages.main.git.historyRewritten)[0]
    useRepoStore.setState({ status: status('a-main', { ahead: 1 }) })
    await openAnotherDuring(git, 'push', (d) => d.reject(new Error(rewritten)), () => repo().sync())
    expect(repo().forcePushPrompt).toBeNull()
  })

  it('forces the push of the branch the question was about', async () => {
    git.forcePush = vi.fn(async () => undefined)
    useRepoStore.setState({ status: status('b-main'), forcePushPrompt: { branch: 'feat' } })
    await repo().forcePush()
    expect(git.forcePush).toHaveBeenCalledWith('/A', 'feat')
  })

  it('never receives the merge', async () => {
    git.merge = vi.fn()
    git.checkoutRemoteBranch = vi.fn()
    await openAnotherDuring(git, 'fetch', (d) => d.resolve(undefined), () => repo().integrateBaseIntoBranch('feat', 'main'))
    expect(git.checkoutRemoteBranch).not.toHaveBeenCalled()
    expect(git.merge).not.toHaveBeenCalled()
  })

  it('hears only of a failure, with the name of where it happened', async () => {
    const boom = (d: { reject: (e: Error) => void }): void => d.reject(new Error('boom'))
    const actions: [string, () => Promise<unknown>][] = [
      ['stage', () => repo().stagePaths(['f'])],
      ['unstage', () => repo().unstagePaths(['f'])],
      ['createTag', () => repo().createTag('t', 'x')],
      ['pushTag', () => repo().pushTag('t')],
      ['stashPush', () => repo().stashAndSwitch()],
      ['pruneWorktrees', () => repo().pruneWorktreesAndSwitch('z')],
      ['runLocalRebase', () => repo().runLocalRebase([], 'x')],
      ['fetch', () => repo().integrateBaseIntoBranch('f', 'main')],
      ['diff', () => repo().applyHunk('f', 0, 'stage')]
    ]
    for (const [name, action] of actions) {
      useRepoStore.setState({ currentRepoPath: '/A', error: null, switchBlocked: { from: 'a', target: 'z', remote: false, files: [] } })
      // /B is busy with something of its own by the time the action ends.
      await openAnotherDuring(git, name, (d) => { useRepoStore.setState({ isBusy: true }); boom(d) }, action)
      expect(repo().error, name).toBe('A: boom')
      expect(repo().isBusy, name).toBe(true)
    }
  })

  it('keeps its own commit on screen and its own fetch time', async () => {
    const selectedCommit = { hash: 'bbb', files: [], selectedPath: null } as never
    for (const [name, action] of [
      ['runLocalRebase', () => repo().runLocalRebase([], 'x')],
      ['fetch', () => repo().integrateBaseIntoBranch('f', 'main')]
    ] as [string, () => Promise<unknown>][]) {
      useRepoStore.setState({ currentRepoPath: '/A' })
      await openAnotherDuring(git, name, (d) => { useRepoStore.setState({ selectedCommit, lastFetchedAt: null }); d.resolve({ commitCount: 1 }) }, action)
      expect(repo(), name).toMatchObject({ selectedCommit, lastFetchedAt: null })
    }
  })

  it('does not offer to delete the branch merged in the previous one', async () => {
    usePullRequestStore.setState({ lastMerged: { number: 1, headRef: 'f', baseRef: 'main', headSha: 's', fromFork: false }, isMerging: true })
    await prs().detectRemote()
    expect(prs().lastMerged).toBeNull()
    expect(prs().isMerging).toBe(false)
  })
})

describe('a pull request on screen', () => {
  it('remembers whether its branch lives in a fork, and the commit merged', async () => {
    for (const [headOwner, fromFork] of [['forker', true], [null, true], ['Me', false]]) {
      github.getPullRequest = vi.fn(async () => pr({ headOwner }))
      show(pr({ headOwner }))
      await prs().merge('merge')
      expect(prs().lastMerged).toMatchObject({ headSha: 'sha1', fromFork })
    }
  })

  it('is not approved over commits nobody saw', async () => {
    github.getPullRequest = vi.fn(async () => pr({ headSha: 'sha2' }))
    show(pr())
    await prs().submitReview('APPROVE', 'ok')
    expect(github.submitPullRequestReview).toBeUndefined()
    expect(prs().error).toContain('#1')
  })

  it('is not merged into another base than the one on screen', async () => {
    github.getPullRequest = vi.fn(async () => pr({ baseRef: 'release' }))
    show(pr())
    await prs().merge('merge')
    expect(github.mergePullRequest).toBeUndefined()
    expect(prs().error).toContain('release')
    expect(prs().detail?.pr.baseRef).toBe('release')
  })

  it('reads the files again when the list was behind, and can then be reviewed', async () => {
    github.getPullRequest = vi.fn(async () => pr({ headSha: 'sha2', mergeable: true }))
    github.listPullRequestFiles = vi.fn(async () => [{ filename: 'new' }]).mockResolvedValueOnce([{ filename: 'old' }])
    usePullRequestStore.setState({ pullRequests: [pr()] as never })
    await prs().selectPullRequest(1)
    await vi.waitFor(() => expect(prs().detail?.pr.headSha).toBe('sha2'))
    expect(prs().detail?.files.map((f) => f.filename)).toEqual(['new'])
    expect(prs().detail?.selectedFile).toBe('new')
    expect(await prs().submitReview('REQUEST_CHANGES', 'ok')).toBe(true)
  })

  it('reloads a moved head even when the list on screen does not have the PR', async () => {
    github.getPullRequest = vi.fn(async () => pr({ headSha: 'sha2' }))
    show(pr())
    expect(await prs().submitReview('REQUEST_CHANGES', 'text')).toBe(false)
    expect(prs().detail?.pr.headSha).toBe('sha2')
    expect(await prs().submitReview('REQUEST_CHANGES', 'text')).toBe(true)
  })

  it('says when a comment was not published', async () => {
    show(pr())
    github.addPullRequestComment = vi.fn(async () => Promise.reject(new Error('offline')))
    expect(await prs().addComment('long text')).toBe(false)
    github.addPullRequestComment = vi.fn(async () => ({ id: 9 }))
    expect(await prs().addComment('long text')).toBe(true)
    // Published, whatever happens to the list read afterwards: sent again it would be there twice.
    github.listPullRequestComments = vi.fn(async () => Promise.reject(new Error('offline')))
    expect(await prs().addComment('long text')).toBe(true)
  })
})

describe('the GitHub session of the open repository', () => {
  it('is asked for again when it could not be read, and only then', async () => {
    github.getSession = vi.fn(async () => Promise.reject(new Error('offline')))
    await prs().detectRemote()
    // Still offline: the error the user closed does not come back at each focus of the window.
    prs().clearError()
    await Promise.all([prs().retrySession(), prs().retrySession()])
    expect(github.getSession).toHaveBeenCalledTimes(2)
    expect(prs()).toMatchObject({ error: null, remote: { repo: 'r' } })
    github.getSession = vi.fn(async () => ({ login: 'me' }))
    await prs().retrySession()
    expect(prs().user?.login).toBe('me')
    expect(prs().error).toBeNull()
    // Signed out is an answer, not a failure.
    github.getSession = vi.fn(async () => null)
    await prs().detectRemote()
    await prs().retrySession()
    expect(github.getSession).toHaveBeenCalledOnce()
  })

  it('is found once the repository is published, without touching one already there', async () => {
    git.remoteUrl = vi.fn(async () => null)
    await prs().detectRemote()
    expect(prs().remote).toBeNull()
    git.remoteUrl = vi.fn(async () => 'https://github.com/me/r.git')
    await prs().detectNewRemote()
    expect(prs().remote?.repo).toBe('r')
    await prs().detectNewRemote()
    expect(git.remoteUrl).toHaveBeenCalledOnce()
  })
})

describe('a stash that stopped on conflicts', () => {
  it('shows the conflicted files at once', async () => {
    const conflicted = { path: 'a.txt', index: 'U', worktree: 'U' }
    git.status = vi.fn(async () => status('a-main', { entries: [conflicted] }))
    for (const [name, run] of [['stashPop', () => repo().popStash('stash@{0}')], ['stashApply', () => repo().applyStash('stash@{0}')]] as const) {
      useRepoStore.setState({ status: status('a-main'), error: null })
      git[name] = vi.fn(async () => Promise.reject(new Error('CONFLICT (content)')))
      await run()
      expect(repo().status?.entries).toEqual([conflicted])
      expect(repo().error).toContain('CONFLICT')
    }
  })
})

describe('a diff', () => {
  const added = 'diff --git a/n.txt b/n.txt\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+x\n'

  it('of a file git only knows by name goes to the Trash when its hunk is discarded', async () => {
    git.diff = vi.fn(async () => added)
    await repo().applyHunk('n.txt', 0, 'discard')
    expect(git.applyPatch).toBeUndefined()
    expect(git.discard).toHaveBeenCalledWith(['n.txt'], '/A')
    await repo().applyHunk('n.txt', 0, 'stage')
    expect(git.applyPatch).toHaveBeenCalledOnce()
  })

  it('follows the file on disk while it is open, but never under a conflict or a hunk being applied', async () => {
    const partly = { entries: [{ path: 'a.txt', index: 'M', worktree: 'M' }] }
    git.status = vi.fn(async () => status('a-main', partly))
    git.diff = vi.fn(async () => 'v1')
    useRepoStore.setState({ status: status('a-main', partly) })
    await repo().selectFile('a.txt', true)
    expect(repo().diffText).toBe('v1')
    git.diff.mockImplementation(async () => 'v2')
    await repo().refreshStatus()
    await vi.waitFor(() => expect(repo().diffText).toBe('v2'))
    expect(git.diff).toHaveBeenLastCalledWith('a.txt', '/A', true)

    git.diff.mockClear()
    useRepoStore.setState({ isHunkBusy: true })
    await repo().refreshStatus()
    useRepoStore.setState({ isHunkBusy: false, selectedFile: { path: 'a.txt', staged: false, conflicted: true } })
    await repo().refreshStatus()
    expect(git.diff).not.toHaveBeenCalled()

    // Another file clicked while the quiet read was on its way.
    useRepoStore.setState({ selectedFile: { path: 'a.txt', staged: true, conflicted: false } })
    let answer: (text: string) => void = () => undefined
    git.diff.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    await repo().refreshStatus()
    git.diff.mockImplementation(async () => 'other')
    await repo().selectFile('b.txt', false)
    answer('late')
    await Promise.resolve()
    expect(repo().diffText).toBe('other')
  })

  it('too large to lay out is said to be, not loaded', async () => {
    git.diff = vi.fn(async () => added + '+x\n'.repeat(4_000_000))
    const listed = { entries: [{ path: 'n.txt', index: ' ', worktree: 'M' }] }
    git.status = vi.fn(async () => status('a-main', listed))
    useRepoStore.setState({ status: status('a-main', listed) })
    await repo().selectFile('n.txt', false)
    expect(repo().diffText.length).toBeLessThan(200)
    // Nor read again at each poll.
    await repo().refreshStatus()
    expect(git.diff).toHaveBeenCalledOnce()
  })
})

describe('a review text that was not published', () => {
  it('stays until that same text goes out', async () => {
    const offline = vi.fn(async () => Promise.reject(new Error('offline')))
    show(pr())
    github.addPullRequestReviewComment = offline
    await prs().addLineComment('a.ts', 10, 'long text')
    github.addPullRequestReviewComment = vi.fn(async () => ({ id: 1 }))
    await prs().addLineComment('a.ts', 20, 'other')
    expect(prs().unsentLineComment).toEqual({ number: 1, path: 'a.ts', line: 10, body: 'long text' })
    await prs().addLineComment('a.ts', 10, 'long text')
    expect(prs().unsentLineComment).toBeNull()

    github.getPullRequest = vi.fn(async (_h, _o, _r, number) => pr({ number }))
    github.submitPullRequestReview = offline
    await prs().submitReview('REQUEST_CHANGES', 'review of 1')
    github.submitPullRequestReview = vi.fn(async () => undefined)
    show(pr({ number: 2 }))
    await prs().submitReview('REQUEST_CHANGES', 'review of 2')
    expect(prs().unsentReview).toEqual({ number: 1, body: 'review of 1' })
    show(pr())
    await prs().submitReview('REQUEST_CHANGES', 'review of 1')
    expect(prs().unsentReview).toBeNull()
  })
})

describe('resolving a conflict', () => {
  it('refuses when the file changed since it was shown', async () => {
    fs.readRepoFile = vi.fn(async () => 'edited in another program')
    await repo().resolveConflict('a.ts', 'resolved', 'as shown')
    expect(fs.writeRepoFile).toBeUndefined()
    expect(repo().error).toBeTruthy()
    fs.readRepoFile = vi.fn(async () => 'as shown')
    await repo().resolveConflict('a.ts', 'resolved', 'as shown')
    expect(fs.writeRepoFile).toHaveBeenCalledWith('/A', 'a.ts', 'resolved')
  })
})

describe('leaving a view with unsaved work', () => {
  it('asks before another repository opens', () => {
    let agree: () => void = () => undefined
    const leave = vi.fn()
    useRepoStore.setState({ leaveViewGuard: (go) => { agree = go; return true } })
    repo().leaveView(leave)
    expect(leave).not.toHaveBeenCalled()
    agree()
    expect(leave).toHaveBeenCalledTimes(1)
  })
})

describe('unsaved work on screen when an action ends', () => {
  it('is asked about before the view changes', async () => {
    const guard = vi.fn(() => true)
    const conflicted = status('f', { entries: [{ path: 'a', index: 'U', worktree: 'U' }] })
    git.status = vi.fn(async () => conflicted)
    git.merge = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }))
    git.revertCommit = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: '' }))
    useRepoStore.setState({ status: conflicted, view: 'actions', leaveViewGuard: guard })
    await repo().integrateBaseIntoBranch('f', 'main')
    await repo().revertCommit('abc')
    expect(guard).toHaveBeenCalledTimes(2)
    expect(repo().view).toBe('actions')
  })

  it('does not hide that the clone was left without its original', async () => {
    git.clone = vi.fn(async () => ({ status: 'ok' }))
    git.addUpstreamRemote = vi.fn(async () => Promise.reject(new Error('no upstream')))
    useRepoStore.setState({ view: 'actions', leaveViewGuard: () => true })
    expect(await repo().cloneRepository('u', '/C', { upstreamUrl: 'x' })).toBe('ok')
    expect(repo().error).toContain('no upstream')
  })
})

describe('Markdown', () => {
  const outside = '![a](https://evil.example/?q=secret)\n\n<img src="https://evil.example/2">\n\n<picture><source srcset="https://evil.example/3"></picture>'
  const html = (images: boolean, text = outside): string => renderToStaticMarkup(createElement(Markdown, { text, images }))

  it('loads no image from text the AI wrote, only links to it', () => {
    expect(html(false)).not.toMatch(/<img/)
    expect(html(false)).toContain('href="https://evil.example/?q=secret"')
  })

  it('links only to whole addresses: a relative one would open the app itself in the browser', () => {
    expect(html(false, '[a](src/a.ts) [b](#notes) [c](//evil.example)')).not.toContain('href=')
    expect(html(false, '[a](https://example.com/x)')).toContain('href="https://example.com/x"')
  })

  it('waits for a click to load an image of another site', () => {
    expect(html(true)).not.toMatch(/<img|<source/)
    expect(html(true).match(/<button/g)).toHaveLength(2)
    expect(html(true)).toContain('a · evil.example')
    for (const src of ['https:evil.example/x', '//evil.example/x', 'https://github.com.evil.example/x', 'https://github.com@evil.example/x']) {
      expect(html(true, `<img src="${src}">`), src).not.toMatch(/<img/)
    }
  })

  it('shows the images GitHub hosts, without the outside addresses of a <picture>', () => {
    const own = 'https://github.com/user-attachments/assets/1'
    const raw = 'https://raw.githubusercontent.com/acme/site/main/logo.png'
    expect(html(true, `![a](${own})`)).toContain(`<img src="${own}"`)
    expect(html(true, `<picture><source srcset="${raw} 2x"><img src="${own}"></picture>`)).toMatch(/<source.*<img/)
    expect(html(true, `<picture><source srcset="${raw} 1x, https://evil.example/3 2x"><img src="${own}"></picture>`)).not.toMatch(/<source/)
  })
})

describe('what the screen says after git', () => {
  it('shows the branch git is on when a hook fails after the switch', async () => {
    git.switchBranch = vi.fn(async () => Promise.reject(new Error('hook falhou')))
    git.status = vi.fn(async () => status('feat'))
    git.branches = vi.fn(async () => [{ name: 'feat', isCurrent: true }])
    expect(await repo().switchBranch('feat')).toBe(false)
    expect(repo()).toMatchObject({ error: 'hook falhou', status: { branch: 'feat' }, branches: [{ name: 'feat' }] })
  })

  it('names the commits left on no branch by a switch', async () => {
    git.switchBranch = vi.fn(async () => ({ switched: true, leftBehind: '1a2b3c4' }))
    expect(await repo().switchBranch('feat')).toBe(true)
    expect(repo().error).toContain('1a2b3c4')
  })

  it('says a sync left conflicts from the changes put aside', async () => {
    git.push = vi.fn(async () => undefined)
    git.status = vi.fn(async () => status('a-main', { entries: [{ path: 'a.txt', index: 'U', worktree: 'U' }] }))
    useRepoStore.setState({ status: status('a-main', { ahead: 1, behind: 1 }) })
    await repo().sync()
    expect(repo().error).toBe(allTranslations((messages) => messages.stores.pullConflicts)[0])
  })

  it('marks a conflict resolved in another program without writing the file', async () => {
    fs.readRepoFile = vi.fn(async () => 'a\uFFFDo')
    fs.writeRepoFile = vi.fn()
    git.stage = vi.fn(async () => undefined)
    await repo().resolveConflict('latin1.txt', 'a\uFFFDo', 'a\uFFFDo')
    expect(fs.writeRepoFile).not.toHaveBeenCalled()
    expect(git.stage).toHaveBeenCalledWith(['latin1.txt'], '/A')
    expect(repo().error).toBeNull()
  })

  it('closes the file timeline when another view opens', () => {
    useRepoStore.setState({ fileInsight: { path: 'a.txt', nonce: 1 } })
    repo().setView('stash')
    expect(repo().fileInsight).toBeNull()
  })
})
