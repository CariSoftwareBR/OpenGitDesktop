import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ shell: { trashItem: vi.fn() } }))
vi.mock('../src/main/credentials', () => ({ getSecret: vi.fn(async () => 'token'), saveSecret: vi.fn(), deleteSecret: vi.fn() }))
vi.mock('../src/main/httpFetch', () => ({ httpFetch: vi.fn() }))

const { httpFetch } = await import('../src/main/httpFetch')
const { getCiFailures, getIssue, listIssues } = await import('../src/main/githubApi')

/** Answers by path and query; records each request. */
function serve(routes: Record<string, unknown>): string[] {
  const asked: string[] = []
  vi.mocked(httpFetch).mockImplementation(async (url: string | URL) => {
    const { pathname, search } = new URL(String(url), 'https://api.github.com')
    asked.push(pathname + search)
    const key = Object.keys(routes).find((k) => (k.includes('?') ? pathname + search : pathname) === k)
    if (!key) return new Response('{}', { status: 404 })
    return new Response(JSON.stringify(routes[key]), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  return asked
}

const apiIssue = (comments: number) => ({
  number: 5, title: 'x', body: '', state: 'open', state_reason: null, user: { login: 'ana' }, labels: [], assignees: [],
  comments, created_at: '2026-12-10T00:00:00Z', html_url: 'https://github.com/acme/site/issues/5'
})
const comment = (id: number) => ({ id, user: { login: 'ana' }, body: `c${id}`, created_at: '2026-12-10T00:00:00Z' })

beforeEach(() => vi.mocked(httpFetch).mockReset())

describe('getIssue', () => {
  it('reads no comments unless asked', async () => {
    const asked = serve({ '/repos/acme/site/issues/5': apiIssue(250) })
    expect((await getIssue('github.com', 'acme', 'site', 5)).comments).toEqual([])
    expect(asked).toHaveLength(1)
  })

  it('reads only the last pages for the newest comments', async () => {
    const asked = serve({
      '/repos/acme/site/issues/5': apiIssue(250),
      '/repos/acme/site/issues/5/comments?per_page=100&page=2': Array.from({ length: 100 }, (_, i) => comment(101 + i)),
      '/repos/acme/site/issues/5/comments?per_page=100&page=3': Array.from({ length: 50 }, (_, i) => comment(201 + i))
    })
    const { comments } = await getIssue('github.com', 'acme', 'site', 5, 30)
    expect(comments.map((c) => c.id)).toEqual(Array.from({ length: 30 }, (_, i) => 221 + i))
    expect(asked.some((p) => p.includes('&page=1'))).toBe(false)
  })
})

describe('listIssues', () => {
  it('says a full page may have more', async () => {
    serve({ '/repos/acme/site/issues': [...Array.from({ length: 49 }, () => apiIssue(0)), { ...apiIssue(0), pull_request: {} }] })
    const list = await listIssues('github.com', 'acme', 'site', { state: 'open' })
    expect(list.issues).toHaveLength(49)
    expect(list.more).toBe(true)
  })
})

describe('getCiFailures', () => {
  const run = (id: number, conclusion: string) => ({
    id, name: `job${id}`, status: 'completed', conclusion, head_sha: 'abc', html_url: '', started_at: '2026-12-10T00:00:00Z', app: { slug: 'other' }, output: {}
  })
  it('counts a cancelled check as failed, and says how many it did not read', async () => {
    serve({
      '/repos/acme/site/commits/main/check-runs': { total_count: 130, check_runs: [run(1, 'success'), run(2, 'cancelled')] },
      '/repos/acme/site/commits/main/status': { sha: 'abc', total_count: 0, statuses: [] }
    })
    const report = await getCiFailures('github.com', 'acme', 'site', 'main')
    expect(report.failures.map((f) => f.name)).toEqual(['job2'])
    expect(report.unread).toBe(128)
  })
})
