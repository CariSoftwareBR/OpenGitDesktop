import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/desktop', () => ({ shell: { trashItem: vi.fn() } }))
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
  it('fills a page of issues past the pull requests taken out, and says a full page may have more', async () => {
    // Every page is 49 issues and a pull request.
    const asked = serve({ '/repos/acme/site/issues': [...Array.from({ length: 49 }, () => apiIssue(0)), { ...apiIssue(0), pull_request: {} }] })
    const list = await listIssues('github.com', 'acme', 'site', { state: 'open' })
    expect(list.issues).toHaveLength(50)
    expect(list.more).toBe(true)
    expect(asked).toHaveLength(2)
  })

  it('reads on past a first page of pull requests only', async () => {
    const asked = serve({
      '/repos/acme/site/issues?state=open&per_page=50&sort=created&direction=desc&page=1': Array.from({ length: 50 }, () => ({ ...apiIssue(0), pull_request: {} })),
      '/repos/acme/site/issues?state=open&per_page=50&sort=created&direction=desc&page=2': [apiIssue(0)]
    })
    const list = await listIssues('github.com', 'acme', 'site', { state: 'open' })
    expect(list.issues).toHaveLength(1)
    expect(list.more).toBe(false)
    expect(asked).toHaveLength(2)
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

  it('keeps the check runs when the statuses are refused, and says so', async () => {
    serve({ '/repos/acme/site/commits/main/check-runs': { total_count: 1, check_runs: [run(2, 'failure')] } })
    const report = await getCiFailures('github.com', 'acme', 'site', 'main')
    expect(report.failures.map((f) => f.name)).toEqual(['job2'])
    expect(report.checksError).toBeNull()
    expect(report.statusesError).toBeTruthy()
  })

  it('marks the failures past the first few as not detailed, and names a step that timed out', async () => {
    const actions = (id: number) => ({ ...run(id, 'timed_out'), app: { slug: 'github-actions' } })
    serve({
      '/repos/acme/site/commits/main/check-runs': { total_count: 4, check_runs: [1, 2, 3, 4].map(actions) },
      '/repos/acme/site/commits/main/status': { sha: 'abc', total_count: 0, statuses: [] },
      ...Object.fromEntries([1, 2, 3].map((id) => [`/repos/acme/site/actions/jobs/${id}`, { steps: [{ name: 'Build', conclusion: 'success' }, { name: 'Test', conclusion: 'timed_out' }] }]))
    })
    const report = await getCiFailures('github.com', 'acme', 'site', 'main')
    expect(report.failures.map((f) => f.detailsSkipped)).toEqual([false, false, false, true])
    expect(report.failures[0].failedSteps).toEqual(['Test'])
  })
})
