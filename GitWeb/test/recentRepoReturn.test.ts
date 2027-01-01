import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RecentRepository, RepoUpdateStatus } from '../src/shared/git'

const list = vi.fn()
const repoUpdateStatus = vi.fn<(path: string, options?: { fetch?: boolean }) => Promise<RepoUpdateStatus>>()
const reposNeedingFetch = vi.fn<(paths: string[]) => Promise<string[]>>()
vi.stubGlobal('window', {
  api: { recentRepos: { list }, git: { repoUpdateStatus, reposNeedingFetch }, settings: { setLastRepositoryPath: async () => undefined } }
})

const { useRepoStore } = await import('../src/renderer/src/store/repoStore')

const repo = (path: string): RecentRepository => ({ path, name: path, groupId: null, missing: false })
const answer = (extra: Partial<RepoUpdateStatus> = {}): RepoUpdateStatus => ({
  state: 'upToDate', message: '', branch: 'main', defaultBranch: 'main', behindDefault: 0, aheadOfDefault: 0, hasLocalDefault: true,
  localDefaultBehind: 0, localDefaultAhead: 0, ahead: 0, behind: 0, localChanges: 0, canFastForward: false, ...extra
})
const store = useRepoStore.getState
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

describe('coming back to the start screen', () => {
  beforeEach(async () => {
    await settle()
    vi.clearAllMocks()
    list.mockResolvedValue({ repos: [repo('/a'), repo('/b')], groups: [] })
    repoUpdateStatus.mockImplementation(async () => answer())
    reposNeedingFetch.mockResolvedValue([])
    useRepoStore.setState({ currentRepoPath: null, recentRepos: [], repoGroups: [], recentRepoChecks: {} })
  })

  it('shows every repository as being checked the first time', async () => {
    await store().loadRecentRepos()
    expect(Object.values(store().recentRepoChecks).map((c) => c.state)).toEqual(['checking', 'checking'])
    await settle()
    expect(Object.values(store().recentRepoChecks).map((c) => c.state)).toEqual(['upToDate', 'upToDate'])
    // Once each: the quiet pass is for coming back.
    expect(repoUpdateStatus).toHaveBeenCalledTimes(2)
  })

  it('keeps what is known and changes only the repository that changed', async () => {
    await store().loadRecentRepos()
    await settle()
    const before = store().recentRepoChecks
    const seen: (typeof before)[] = []
    const stop = useRepoStore.subscribe((s) => void seen.push(s.recentRepoChecks))
    reposNeedingFetch.mockResolvedValue(['/b'])
    repoUpdateStatus.mockImplementation(async (path, options) => (path === '/b' && options?.fetch ? answer({ state: 'behind', behindDefault: 2 }) : answer()))

    await store().loadRecentRepos()
    await settle()
    stop()

    expect(seen.some((checks) => Object.values(checks).some((c) => c.state === 'checking' || c.refreshing))).toBe(false)
    expect(store().recentRepoChecks['/a']).toBe(before['/a'])
    expect(store().recentRepoChecks['/b'].behindDefault).toBe(2)
  })

  it('checks only the repository that was not in the list yet', async () => {
    await store().loadRecentRepos()
    await settle()
    const before = store().recentRepoChecks
    list.mockResolvedValue({ repos: [repo('/new'), repo('/a'), repo('/b')], groups: [] })
    await store().loadRecentRepos()
    expect(store().recentRepoChecks['/new'].state).toBe('checking')
    expect(store().recentRepoChecks['/a']).toBe(before['/a'])
    await settle()
    expect(store().recentRepoChecks['/new'].state).toBe('upToDate')
  })

  it('does not start over a scan that is still running, and updates the repository left meanwhile', async () => {
    let finish: (check: RepoUpdateStatus) => void = () => undefined
    const slow = new Promise<RepoUpdateStatus>((resolve) => (finish = resolve))
    reposNeedingFetch.mockResolvedValue(['/b'])
    repoUpdateStatus.mockImplementation((path, options) => (path === '/b' && options?.fetch ? slow : Promise.resolve(answer())))
    await store().loadRecentRepos()
    await settle()
    expect(store().recentRepoChecks['/b'].refreshing).toBe(true)

    repoUpdateStatus.mockClear()
    repoUpdateStatus.mockImplementation(async () => answer({ localChanges: 3 }))
    useRepoStore.setState({ currentRepoPath: '/a' })
    store().closeRepository()
    await store().loadRecentRepos()
    await settle()
    expect(repoUpdateStatus.mock.calls).toEqual([['/a', { fetch: false }]])
    expect(store().recentRepoChecks['/a'].localChanges).toBe(3)

    finish(answer({ behindDefault: 1 }))
    await settle()
    expect(store().recentRepoChecks['/b'].behindDefault).toBe(1)
  })

  it('does not bring back a repository removed while it was being measured', async () => {
    await store().loadRecentRepos()
    await settle()
    repoUpdateStatus.mockImplementation(async () => answer({ localChanges: 1 }))
    useRepoStore.setState({ currentRepoPath: '/a' })
    store().closeRepository()
    useRepoStore.setState({ recentRepoChecks: {} })
    await settle()
    expect(store().recentRepoChecks).toEqual({})
  })
})
