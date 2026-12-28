import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PullRequest } from '../src/renderer/src/lib/github'
import {
  arrangePullRequests,
  litPath,
  loadPullRequestLayout,
  pullRequestTree,
  railInto,
  savePullRequestLayout
} from '../src/renderer/src/lib/pullRequestList'

function pr(number: number, headRef: string, baseRef: string, extra: Partial<PullRequest> = {}): PullRequest {
  return {
    number,
    title: `PR ${number}`,
    body: null,
    state: 'open',
    draft: false,
    merged: false,
    headRef,
    headSha: '',
    headOwner: 'cari',
    baseRef,
    mergeable: null,
    mergeableState: null,
    authorLogin: 'ana',
    htmlUrl: '',
    createdAt: '',
    ...extra
  }
}

const drawn = (prs: PullRequest[]): string[] => pullRequestTree(prs, 'Cari').map((r) => `${r.trunk}${' >'.repeat(r.depth)} #${r.pr.number}`)

describe('the tree', () => {
  it('hangs a pull request from the one whose branch it merges into', () => {
    expect(drawn([pr(19, 'clone', 'graph'), pr(18, 'graph', 'main'), pr(17, 'fix', 'main')])).toEqual(['main #18', 'main > #19', 'main #17'])
  })

  it('keeps every trunk together, the one with the newest work first', () => {
    expect(drawn([pr(9, 'a', 'release'), pr(8, 'b', 'main'), pr(7, 'c', 'release')])).toEqual(['release #9', 'release #7', 'main #8'])
  })

  it('takes neither a fork nor finished work for the branch of the same name', () => {
    expect(drawn([pr(3, 'x', 'main'), pr(2, 'main', 'dev', { headOwner: 'someone' })])).toEqual(['main #3', 'dev #2'])
    expect(drawn([pr(3, 'x', 'dev'), pr(2, 'dev', 'main', { state: 'closed', merged: true })])).toEqual(['dev #3', 'main #2'])
  })

  it('loses nothing when branches merge into each other', () => {
    const loop = [pr(3, 'c', 'a'), pr(2, 'a', 'b'), pr(1, 'b', 'a')]
    expect(drawn(loop).sort()).toEqual(['a #1', 'b #2', 'b > #3'])
  })

  it('reads the same cut in pages', () => {
    const all = arrangePullRequests([pr(4, 'd', 'c'), pr(3, 'c', 'b'), pr(2, 'b', 'main'), pr(1, 'z', 'main')], 'tree', 'cari', 'ana')
    expect(all.map((p) => p.number)).toEqual([2, 3, 4, 1])
    expect(drawn(all.slice(2))).toEqual(['c #4', 'main #1'])
  })

  it('lights the way from the chosen one down to the trunk, and only it', () => {
    const rows = pullRequestTree([pr(4, 'k', 'main'), pr(3, 'c', 'b'), pr(2, 'b', 'main'), pr(1, 'z', 'main')], 'cari')
    const lit = litPath(rows, 3)
    expect([...lit].map((p) => p.number)).toEqual([3, 2])
    expect(railInto(rows, 'main', 0, lit)).toBe('lit')
    expect(railInto(rows.slice(1), 'main', 0, lit)).toBe('lit')
    // Past #2 the trunk goes on to #1, unlit; #3 is the last of its branch.
    expect(railInto(rows.slice(2), 'main', 0, lit)).toBe('rail')
    expect(railInto(rows.slice(2), 'main', 1, lit)).toBe('lit')
    expect(railInto(rows.slice(3), 'main', 1, lit)).toBe('none')
    expect(litPath(rows, null).size).toBe(0)
  })
})

it('splits the grouped list by whose move it is', () => {
  const prs = [
    pr(5, 'e', 'main', { state: 'closed' }),
    pr(4, 'd', 'main', { draft: true }),
    pr(3, 'c', 'main', { authorLogin: 'bia' }),
    pr(2, 'b', 'main', { state: 'closed', merged: true }),
    pr(1, 'a', 'main', { authorLogin: 'Ana' })
  ]
  expect(arrangePullRequests(prs, 'grouped', 'cari', 'ana').map((p) => p.number)).toEqual([1, 3, 4, 2, 5])
})

describe('the chosen layout', () => {
  const store = new Map<string, string>()
  beforeEach(() => {
    store.clear()
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) })
  })

  it('is the tree until another is picked', () => {
    expect(loadPullRequestLayout()).toBe('tree')
    savePullRequestLayout('grouped')
    expect(loadPullRequestLayout()).toBe('grouped')
    store.set('pullRequestLayout', 'gone')
    expect(loadPullRequestLayout()).toBe('tree')
  })
})
