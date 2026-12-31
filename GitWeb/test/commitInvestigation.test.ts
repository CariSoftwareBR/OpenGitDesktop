import { expect, it, vi } from 'vitest'

const sendChatRequest = vi.fn()
const git = {
  commitFiles: async () => [{ path: 'a.ts', status: 'M' }],
  commitDetails: async () => ({ body: '' }),
  commitDiff: async () => 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n'
}
const api = { ai: { sendChatRequest }, git }
vi.stubGlobal('window', { api, assistantApi: api, matchMedia: () => ({ matches: false }) })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })
const { investigateCommitWithWorkers } = await import('../src/renderer/src/lib/ai/commitInvestigation')

const finding = JSON.stringify({ findings: [{ priority: 'P1', line: 1, claim: 'c', description: 'd', example: 'a → b', fix: 'f' }] })
const investigate = (answers: (object | Error)[]): Promise<string | null> => {
  const queue = [...answers]
  sendChatRequest.mockImplementation(async () => {
    const next = queue.shift() ?? { content: 'SUMMARY' }
    if (next instanceof Error) throw next
    return next
  })
  const nothing = (): undefined => undefined
  return investigateCommitWithWorkers({
    repoPath: 'C:/b', commit: { hash: 'h', shortHash: 'h', summary: 's' }, settings: { investigationConcurrency: 1, investigationContextTokens: 32000 },
    apiKey: '', config: {}, isCancelled: () => false, onProgress: nothing, registerRequest: nothing, unregisterRequest: nothing
  } as never)
}

it.each([
  ['the check of a finding failed', [{ content: finding }, new Error('429')]],
  ['the check of a finding came back unreadable', [{ content: finding }, { content: 'Yes, it is a real bug' }]],
  ['the answer was cut', [{ content: finding.slice(0, 60), truncated: true }]],
  ['the answer was not the JSON asked for', [{ content: 'There is a serious bug on line 1' }]]
])('does not say a commit has no errors when %s', async (_name, answers) => {
  expect(await investigate(answers)).toBe('SUMMARY')
})

it('says so when every file was checked and nothing was confirmed', async () => {
  expect(await investigate([{ content: '{"findings":[]}' }])).not.toBe('SUMMARY')
  expect(await investigate([{ content: finding }, { content: '{"verdict":"reject"}' }])).not.toBe('SUMMARY')
})
