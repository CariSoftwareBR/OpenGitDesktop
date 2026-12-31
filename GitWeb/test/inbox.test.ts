import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getMessages } from '../src/shared/i18n'
import type { GitHubNotification, ReceivedInvitation, RepositoryStar } from '../src/shared/github'

const github = {
  getReceivedInvitations: vi.fn(),
  acceptInvitation: vi.fn(),
  declineInvitation: vi.fn(),
  getNotifications: vi.fn(),
  getNotificationMessage: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  getRecentStars: vi.fn()
}
const app = { showNotification: vi.fn(async () => undefined) }
vi.stubGlobal('window', { api: { github, app } })
const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value)
})
// The store picks its language from the OS, and the assertions below are in pt-BR.
vi.stubGlobal('navigator', { languages: ['pt-BR'] })

const { messageKey, pendingMessageCount, useInboxStore } = await import('../src/renderer/src/store/inboxStore')
const { buildTimeline, linePath } = await import('../src/renderer/src/lib/messageTimeline')

const t = getMessages('pt-BR').inbox
const store = (): ReturnType<typeof useInboxStore.getState> => useInboxStore.getState()

// The store remembers what it announced for the whole run, so each test gets its own ids.
let nextId = 1
function invitation(repoFullName = 'ana/financeiro'): ReceivedInvitation {
  return {
    id: nextId++,
    repoFullName,
    htmlUrl: `https://github.com/${repoFullName}/invitations`,
    isPrivate: true,
    inviterLogin: 'ana',
    inviterAvatarUrl: null,
    role: 'write',
    createdAt: '2026-11-06T19:32:23Z'
  }
}

function notification(id: string, change: Partial<GitHubNotification> = {}): GitHubNotification {
  return {
    id,
    kind: 'PullRequest',
    reason: 'review_requested',
    title: 'Corrige o frete',
    repoFullName: 'ana/financeiro',
    htmlUrl: 'https://github.com/ana/financeiro/pull/1',
    updatedAt: '2026-11-06T19:00:00Z',
    ...change
  }
}

function star(login: string, starredAt: string, repoFullName = 'me/app'): RepositoryStar {
  return { repoFullName, login, avatarUrl: '', profileUrl: `https://github.com/${login}`, starredAt }
}

const daysAgo = (days: number): string => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()

beforeEach(() => {
  vi.clearAllMocks()
  github.getNotifications.mockResolvedValue([])
  github.getRecentStars.mockResolvedValue([])
  useInboxStore.setState({
    invitations: [],
    notifications: [],
    stars: [],
    starsSeenAt: Date.now() - 1000,
    signedIn: null,
    isLoading: false,
    answeringId: null,
    checkedAt: null,
    error: null,
    notice: null
  })
})

describe('inbox store', () => {
  it('announces an invitation once per run, however many checks see it', async () => {
    const one = invitation()
    github.getReceivedInvitations.mockResolvedValue([one])
    await store().refresh()
    await store().refresh()
    expect(app.showNotification).toHaveBeenCalledTimes(1)
    expect(app.showNotification).toHaveBeenCalledWith(t.notificationInviteTitle, t.notificationInviteBody('ana', 'ana/financeiro'))
    expect(store().invitations).toEqual([one])
    expect(store().signedIn).toBe(true)
  })

  it('announces several new invitations in a single notification', async () => {
    github.getReceivedInvitations.mockResolvedValue([invitation('a/one'), invitation('b/two')])
    await store().refresh()
    expect(app.showNotification).toHaveBeenCalledTimes(1)
    expect(app.showNotification).toHaveBeenCalledWith(t.notificationManyTitle(2), 'a/one, b/two')
    expect(pendingMessageCount(store())).toBe(2)
  })

  it('stays quiet and empties every list when signed out', async () => {
    useInboxStore.setState({ invitations: [invitation()], notifications: [notification('gone')], stars: [star('ana', daysAgo(0))], signedIn: true })
    github.getReceivedInvitations.mockResolvedValue(null)
    github.getNotifications.mockResolvedValue(null)
    github.getRecentStars.mockResolvedValue(null)
    await store().refresh()
    expect(store().invitations).toEqual([])
    expect(store().notifications).toEqual([])
    expect(store().stars).toEqual([])
    expect(store().signedIn).toBe(false)
    expect(app.showNotification).not.toHaveBeenCalled()
  })

  it('keeps the list when a check fails', async () => {
    const one = invitation()
    useInboxStore.setState({ invitations: [one], signedIn: true })
    github.getReceivedInvitations.mockRejectedValue(new Error('offline'))
    await store().refresh()
    expect(store().invitations).toEqual([one])
    expect(store().error).toBe('offline')
    expect(store().isLoading).toBe(false)
  })

  it('still delivers the rest when one source fails', async () => {
    const one = invitation()
    github.getReceivedInvitations.mockResolvedValue([one])
    github.getRecentStars.mockRejectedValue(new Error('stars unavailable'))
    useInboxStore.setState({ checkedAt: 1 })
    await store().refresh()
    expect(store().invitations).toEqual([one])
    expect(store().error).toBe('stars unavailable')
    expect(store().checkedAt).toBeGreaterThan(1)
    expect(app.showNotification).toHaveBeenCalledTimes(1)
  })

  it('does not move the clock when every source fails', async () => {
    useInboxStore.setState({ checkedAt: 1 })
    github.getReceivedInvitations.mockRejectedValue(new Error('offline'))
    github.getNotifications.mockRejectedValue(new Error('offline'))
    github.getRecentStars.mockRejectedValue(new Error('offline'))
    await store().refresh()
    expect(store().checkedAt).toBe(1)
    expect(store().error).toBe('offline')
  })

  it('announces new activity on a notification it already announced', async () => {
    github.getReceivedInvitations.mockResolvedValue([])
    github.getNotifications.mockResolvedValue([notification('thread-1')])
    await store().refresh()
    await store().refresh()
    expect(app.showNotification).toHaveBeenCalledTimes(1)
    github.getNotifications.mockResolvedValue([notification('thread-1', { updatedAt: '2026-11-06T20:00:00Z' })])
    await store().refresh()
    expect(app.showNotification).toHaveBeenCalledTimes(2)
  })

  it('counts and announces only stars newer than the last visit', async () => {
    useInboxStore.setState({ starsSeenAt: Date.parse(daysAgo(2)) })
    github.getReceivedInvitations.mockResolvedValue([])
    github.getRecentStars.mockResolvedValue([star('fresh', daysAgo(1)), star('stale', daysAgo(3))])
    await store().refresh()
    expect(pendingMessageCount(store())).toBe(1)
    expect(app.showNotification).toHaveBeenCalledTimes(1)
    expect(app.showNotification).toHaveBeenCalledWith(t.notificationStarTitle, t.notificationStarBody('fresh', 'me/app'))
  })

  it('remembers across runs that the stars were seen', () => {
    useInboxStore.setState({ stars: [star('ana', daysAgo(1))], starsSeenAt: Date.parse(daysAgo(2)) })
    expect(pendingMessageCount(store())).toBe(1)
    store().markStarsSeen()
    expect(pendingMessageCount(store())).toBe(0)
    expect(Number(storage.get('inbox.starsSeenAt'))).toBe(store().starsSeenAt)
  })

  it('removes a notification marked as read, and restores it if GitHub refuses', async () => {
    const one = notification('r1')
    useInboxStore.setState({ notifications: [one] })
    github.markNotificationRead.mockResolvedValueOnce(undefined)
    await store().markRead('r1')
    expect(store().notifications).toEqual([])

    useInboxStore.setState({ notifications: [one] })
    github.markNotificationRead.mockRejectedValueOnce(new Error('denied'))
    await store().markRead('r1')
    expect(store().notifications).toEqual([one])
    expect(store().error).toBe('denied')
  })

  it('brings back only its own item when a refused mark fails after another one succeeded', async () => {
    const older = notification('r1')
    const newer = notification('r2', { updatedAt: '2026-11-06T20:00:00Z' })
    useInboxStore.setState({ notifications: [newer, older] })
    let refuse: (err: Error) => void = () => undefined
    github.markNotificationRead.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject))).mockResolvedValueOnce(undefined)
    const failing = store().markRead('r1')
    await store().markRead('r2')
    refuse(new Error('denied'))
    await failing
    // r2 was read on GitHub: the rollback of r1 must not bring it back too.
    expect(store().notifications).toEqual([older])
    expect(store().error).toBe('denied')
  })

  it('marks everything read only up to the newest item on screen', async () => {
    useInboxStore.setState({ notifications: [notification('a', { updatedAt: '2026-11-06T20:00:00Z' }), notification('b')] })
    github.markAllNotificationsRead.mockResolvedValue(undefined)
    await store().markAllRead()
    expect(github.markAllNotificationsRead).toHaveBeenCalledWith('github.com', '2026-11-06T20:00:00Z')
    expect(store().notifications).toEqual([])
  })

  it('removes an answered invitation and confirms it', async () => {
    const one = invitation()
    useInboxStore.setState({ invitations: [one], signedIn: true })
    github.acceptInvitation.mockResolvedValue(undefined)
    await store().accept(one)
    expect(github.acceptInvitation).toHaveBeenCalledWith('github.com', one.id)
    expect(store().invitations).toEqual([])
    expect(store().notice).toBe(t.accepted('ana/financeiro'))
  })

  it('keeps the invitation when answering fails', async () => {
    const one = invitation()
    useInboxStore.setState({ invitations: [one], signedIn: true })
    github.declineInvitation.mockRejectedValue(new Error('denied'))
    await store().decline(one)
    expect(store().invitations).toEqual([one])
    expect(store().error).toBe('denied')
    expect(store().answeringId).toBeNull()
  })

  it('does not let a check that started earlier bring back an answered invitation', async () => {
    const one = invitation()
    useInboxStore.setState({ invitations: [one], signedIn: true })
    let finishCheck: (value: ReceivedInvitation[]) => void = () => undefined
    github.getReceivedInvitations.mockReturnValue(new Promise((resolve) => (finishCheck = resolve)))
    const check = store().refresh()
    github.acceptInvitation.mockResolvedValue(undefined)
    await store().accept(one)
    finishCheck([one])
    await check
    expect(store().invitations).toEqual([])
  })
})

describe('buildTimeline', () => {
  const now = new Date(2026, 10, 6, 15, 0)
  const at = (day: number, hour = 9): string => new Date(2026, 10, day, hour).toISOString()

  it('merges notifications and stars newest first, under the day they happened', () => {
    const groups = buildTimeline(
      [notification('today', { updatedAt: at(6, 8) }), notification('old', { updatedAt: new Date(2026, 9, 20).toISOString() })],
      [star('ana', at(6, 10)), star('bia', at(5)), star('caio', at(3))],
      now
    )
    expect(groups.map((group) => [group.bucket, group.items.map((item) => item.key)])).toEqual([
      ['today', ['star:me/app:ana', 'notification:today']],
      ['yesterday', ['star:me/app:bia']],
      ['week', ['star:me/app:caio']],
      ['earlier', ['notification:old']]
    ])
  })

  it('leaves out days with nothing in them', () => {
    expect(buildTimeline([], [], now)).toEqual([])
  })
})

describe('linePath', () => {
  it('runs straight between messages and curves into and out of a day', () => {
    expect(linePath([{ x: 10, y: 0 }, { x: 22, y: 40 }, { x: 22, y: 90 }])).toBe('M10 0C10 20 22 20 22 40V90')
  })

  it('draws nothing when there is nothing to join', () => {
    expect(linePath([])).toBe('')
  })
})

describe('loadMessage', () => {
  it('keeps what a notification says until there is new activity on it', async () => {
    const message = { author: 'ana', avatarUrl: null, text: 'Olha isto', htmlUrl: null }
    github.getNotificationMessage.mockResolvedValue(message)
    const read = notification('thread-9')
    await store().loadMessage(read)
    expect(github.getNotificationMessage).toHaveBeenCalledWith('github.com', 'thread-9')
    expect(store().messages[messageKey(read)]).toEqual(message)
    expect(store().messages[messageKey({ ...read, updatedAt: '2026-11-07T08:00:00Z' })]).toBeUndefined()
  })

  it('leaves the error to whoever opened it', async () => {
    github.getNotificationMessage.mockRejectedValue(new Error('offline'))
    await expect(store().loadMessage(notification('thread-10'))).rejects.toThrow('offline')
    expect(store().error).toBeNull()
  })
})

describe('answers that did not happen', () => {
  it('says so when another invitation is still being answered', async () => {
    let finish: () => void = () => undefined
    github.acceptInvitation.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)))
    github.declineInvitation.mockClear()
    const [first, second] = [invitation(), invitation('ana/outro')]
    useInboxStore.setState({ invitations: [first, second], answeringId: null })

    const accepting = store().accept(first)
    expect(await store().decline(second)).toBe(false)
    expect(github.declineInvitation).not.toHaveBeenCalled()
    finish()
    expect(await accepting).toBe(true)
    expect(store().invitations).toEqual([second])
  })

  it('does not report an earlier error when there is nothing to mark', async () => {
    useInboxStore.setState({ notifications: [], error: 'old' })
    await store().markAllRead()
    expect(store().error).toBeNull()
  })
})
