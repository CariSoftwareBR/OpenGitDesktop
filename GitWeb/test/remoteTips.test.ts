import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/desktop', () => ({ shell: { trashItem: vi.fn() } }))
vi.mock('../src/main/credentials', () => ({ getSecret: vi.fn(async () => 'token'), saveSecret: vi.fn(), deleteSecret: vi.fn() }))
vi.mock('../src/main/httpFetch', () => ({ httpFetch: vi.fn() }))

const { httpFetch } = await import('../src/main/httpFetch')
const { getRemoteBranchTips } = await import('../src/main/githubApi')
const { parseRefListing, tipsMatch } = await import('../src/main/remoteTips')

beforeEach(() => {
  vi.mocked(httpFetch).mockReset()
})

describe('parseRefListing', () => {
  const row = (name: string, id: string, upstream = '', head = ' '): string => [name, id, upstream, head].join('\0')

  it('reads the origin refs and the upstream of the checked-out branch', () => {
    const stdout = [
      row('refs/heads/feature', 'f1', 'refs/remotes/origin/feature', '*'),
      row('refs/heads/main', 'm1', 'refs/remotes/origin/main'),
      row('refs/remotes/origin/HEAD', 'm2'),
      row('refs/remotes/origin/feature', 'f0'),
      row('refs/remotes/origin/main', 'm2')
    ].join('\r\n')
    const listing = parseRefListing(stdout)
    expect(listing.upstream).toBe('feature')
    expect(listing.foreignUpstream).toBe(false)
    expect([...listing.tracking]).toEqual([
      ['feature', 'f0'],
      ['main', 'm2']
    ])
  })

  it('flags an upstream on another remote, which only a fetch can check', () => {
    const listing = parseRefListing(row('refs/heads/main', 'm1', 'refs/remotes/upstream/main', '*'))
    expect(listing).toMatchObject({ upstream: null, foreignUpstream: true })
  })

  it('has no upstream for a branch that was never pushed', () => {
    expect(parseRefListing(row('refs/heads/wip', 'w1', '', '*')).upstream).toBeNull()
  })
})

describe('tipsMatch', () => {
  const tracking = new Map([
    ['main', 'm2'],
    ['feature', 'f0']
  ])

  it('is true only when every branch points where the server says', () => {
    expect(tipsMatch(['main', 'feature'], tracking, { main: 'm2', feature: 'f0' })).toBe(true)
    expect(tipsMatch(['main', 'feature'], tracking, { main: 'm3', feature: 'f0' })).toBe(false)
  })

  it('wants a fetch for a branch deleted on the server, so the stale ref is pruned', () => {
    expect(tipsMatch(['feature'], tracking, { feature: null })).toBe(false)
  })

  it('treats a branch missing on both sides as in sync', () => {
    expect(tipsMatch(['gone'], tracking, { gone: null })).toBe(true)
  })
})

describe('getRemoteBranchTips', () => {
  it('asks for every repository in one request, with the names as variables', async () => {
    vi.mocked(httpFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { r0: { b0: { target: { oid: 'm2' } }, b1: null }, r1: null },
          errors: [{ message: 'Could not resolve to a Repository with the name x/private.' }]
        }),
        { status: 200 }
      )
    )
    const tips = await getRemoteBranchTips('github.com', [
      { owner: 'o', repo: 'r', branches: ['main', 'feature'] },
      { owner: 'x', repo: 'private', branches: ['main'] }
    ])
    expect(tips).toEqual([{ main: 'm2', feature: null }, null])
    expect(httpFetch).toHaveBeenCalledTimes(1)
    const [url, init] = vi.mocked(httpFetch).mock.calls[0]
    expect(String(url)).toBe('https://api.github.com/graphql')
    const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string> }
    expect(body.variables).toEqual({ o0: 'o', n0: 'r', b0_0: 'refs/heads/main', b0_1: 'refs/heads/feature', o1: 'x', n1: 'private', b1_0: 'refs/heads/main' })
    expect(body.query).not.toContain('feature')
  })

  it('splits them into requests of 10, sent five at a time', async () => {
    vi.mocked(httpFetch).mockImplementation(async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: Record<string, string> }
      const count = Object.keys(variables).filter((k) => k.startsWith('o')).length
      const data = Object.fromEntries(Array.from({ length: count }, (_, i) => [`r${i}`, { b0: { target: { oid: `id${i}` } } }]))
      return new Response(JSON.stringify({ data }), { status: 200 })
    })
    const repos = Array.from({ length: 45 }, (_, i) => ({ owner: 'o', repo: `r${i}`, branches: ['main'] }))
    const tips = await getRemoteBranchTips('github.com', repos)
    expect(httpFetch).toHaveBeenCalledTimes(5)
    expect(tips).toHaveLength(45)
    expect(tips?.[0]).toEqual({ main: 'id0' })
    expect(tips?.[44]).toEqual({ main: 'id4' })
  })
})
