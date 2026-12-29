import { expect, it, vi } from 'vitest'

let running = 0
let peak = 0
const pullRequestsForCommit = vi.fn(async (_host: string, _owner: string, _repo: string, hash: string) => {
  peak = Math.max(peak, ++running)
  await new Promise((resolve) => setTimeout(resolve, 1))
  running--
  if (hash === 'h3') throw new Error('offline')
  const number = Number(hash.slice(1))
  return [{ number, title: `PR ${number}`, state: 'closed', merged: true, draft: false, authorLogin: 'ana', createdAt: '2026-01-01T00:00:00Z' }]
})
const hits = Array.from({ length: 20 }, (_, i) => ({ commit: { hash: `h${i}`, shortHash: `h${i}`, subject: 's', summary: 's', date: '2026-01-01T00:00:00Z' }, paths: [], terms: ['x'], matched: ['x'] }))
const assistantApi = {
  github: { searchPullRequests: vi.fn(async () => []), pullRequestsForCommit },
  git: {
    remoteUrl: vi.fn(async () => 'https://github.com/acme/site.git'),
    searchHistory: vi.fn(async () => ({ terms: ['x'], paths: [], pathsCut: false, hits }))
  }
}
vi.stubGlobal('window', { api: assistantApi, assistantApi })

const { executeToolCall } = await import('../src/renderer/src/lib/ai/tools')
const { useRepoStore } = await import('../src/renderer/src/store/repoStore')
const { usePullRequestStore } = await import('../src/renderer/src/store/pullRequestStore')

it('looks up the PR of each commit a few at a time, and one failure does not lose the others', async () => {
  useRepoStore.setState({ currentRepoPath: 'C:/r' })
  usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' } as never, user: { login: 'ana' } as never })
  const answer = JSON.stringify(await executeToolCall({ id: '1', name: 'search_pull_requests', arguments: { terms: 'logo' } } as never))
  expect(pullRequestsForCommit).toHaveBeenCalledTimes(20)
  expect(peak).toBe(4)
  expect(answer).toContain('#19')
  expect(answer).toContain('offline')
})
