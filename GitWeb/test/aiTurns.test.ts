import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_APP_SETTINGS } from '../src/shared/settings'

const status = (branch: string, entries: object[] = []): object => ({ branch, upstream: null, ahead: 0, behind: 0, entries })
const api = {
  git: {
    status: vi.fn(),
    graphLog: vi.fn(async () => []),
    branches: vi.fn(),
    stashPush: vi.fn(),
    stashList: vi.fn(async () => []),
    createTag: vi.fn(async () => undefined),
    stage: vi.fn(async () => undefined),
    merge: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
    pull: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
    fetchDryRun: vi.fn(),
    listFiles: vi.fn(),
    isPathIgnored: vi.fn(async () => false),
    addToGitIgnore: vi.fn(async () => ({ success: true })),
    stopTracking: vi.fn(async () => ({ success: true })),
    operationInProgress: vi.fn(async () => null),
    commitRange: vi.fn(async () => null),
    conflictDiff3: vi.fn(async () => null),
    resolveConflictWithSide: vi.fn(async () => undefined)
  },
  aiLog: { record: vi.fn(async (_entry: { repoPath: string; outcome: string }) => null) },
  ai: { sendToolAwareChatRequest: vi.fn(), sendChatRequest: vi.fn(), abortChatRequest: vi.fn(async () => undefined) },
  fs: { readRepoFile: vi.fn(), writeRepoFile: vi.fn(async () => undefined) }
}
vi.stubGlobal('window', { api, assistantApi: api, matchMedia: () => ({ matches: false }) })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })

const { executeToolCall, prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
const { proposeFileFix } = await import('../src/renderer/src/lib/ai/proposeFix')
const { useAppSettingsStore } = await import('../src/renderer/src/store/appSettingsStore')
const { useRepoStore } = await import('../src/renderer/src/store/repoStore')
const { useAiStore } = await import('../src/renderer/src/store/aiStore')

const settings = (model: string): object => ({
  activeProvider: 'claude',
  samplingMode: 'none',
  reasoningEffort: 'off',
  maxDiffChars: 12000,
  providers: { claude: { model, apiBaseUrl: '' } }
})
const card = (id: string, name: string, args: object): object => ({
  call: { id, name, arguments: args },
  preview: { headline: name, fields: [], severity: 'write' },
  resolvedArgs: args,
  repoPath: 'C:/r',
  status: 'pending'
})
const stash = (id: string): object => card(id, 'stash', { message: 's' })
const tag = (id: string): object => card(id, 'create_tag', { tag_name: 't', ref: 'abc', message: 't' })
const chat = (toolCalls: object[], content = 'x'): void =>
  useAiStore.setState({ messages: [{ id: 'u', role: 'user', content: 'go' }, { id: 'm', role: 'assistant', content, toolCalls }] } as never)
const answer = (content: string, extra: object = {}): object => ({ ok: true, response: { content, toolCalls: [], truncated: false, ...extra } })
const call = (name: string, args: object): never => ({ id: '1', name, arguments: args }) as never

beforeEach(() => {
  vi.clearAllMocks()
  api.git.status.mockResolvedValue(status('feature'))
  api.ai.sendToolAwareChatRequest.mockResolvedValue(answer('ok'))
  useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS } })
  useRepoStore.setState({ currentRepoPath: 'C:/r', status: status('feature') as never, error: null })
  useAiStore.setState({ settings: settings('m'), apiKey: 'k', messages: [], isBusy: false, phase: 'idle', error: null, pendingFix: null } as never)
})

describe('a chat turn', () => {
  it('waits for every approved action before going back to the model, once', async () => {
    let finish: () => void = () => undefined
    api.git.stashPush.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)))
    chat([stash('a'), tag('b')])
    const slow = useAiStore.getState().approveToolCall('m', 'a')
    await useAiStore.getState().approveToolCall('m', 'b')
    expect(api.ai.sendToolAwareChatRequest).not.toHaveBeenCalled()
    expect(useAiStore.getState().isBusy).toBe(true)
    finish()
    await slow
    expect(api.ai.sendToolAwareChatRequest).toHaveBeenCalledTimes(1)
    expect(useAiStore.getState().isBusy).toBe(false)
  })

  it('is not held by an action that was running when the user pressed Stop', async () => {
    let finish: () => void = () => undefined
    api.git.stashPush.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)))
    chat([stash('a'), tag('b')])
    const slow = useAiStore.getState().approveToolCall('m', 'a')
    useAiStore.getState().stopGeneration()
    await useAiStore.getState().approveToolCall('m', 'b')
    expect(api.ai.sendToolAwareChatRequest).toHaveBeenCalledTimes(1)
    expect(useAiStore.getState().isBusy).toBe(false)
    finish()
    await slow
    expect(useAiStore.getState().isBusy).toBe(false)
  })

  it('leaves out an answer with nothing in it', async () => {
    chat([stash('a')], '')
    await useAiStore.getState().sendMessage('esquece')
    const history = api.ai.sendToolAwareChatRequest.mock.calls[0][2].slice(1)
    expect(history.map((m: { role: string }) => m.role)).toEqual(['user', 'user'])
  })

  it('gives up native tools only when the request passes without them', async () => {
    useAiStore.setState({ settings: settings('native-ok') } as never)
    api.ai.sendToolAwareChatRequest.mockResolvedValue({ ok: false, statusCode: 400, errorMessage: 'prompt is too long' })
    await useAiStore.getState().sendMessage('enorme')
    expect(useAiStore.getState().error).toContain('prompt is too long')
    api.ai.sendToolAwareChatRequest.mockClear()
    api.ai.sendToolAwareChatRequest.mockResolvedValue(answer('oi'))
    await useAiStore.getState().sendMessage('oi')
    expect(api.ai.sendToolAwareChatRequest.mock.calls[0][3].length).toBeGreaterThan(0)
  })

  it('tells apart calls that came with the same id or none', async () => {
    api.git.branches.mockResolvedValue([{ name: 'feature' }])
    const toolCalls = [null, null].map((id) => ({ id, name: 'stash', arguments: { message: 's' } }))
    api.ai.sendToolAwareChatRequest.mockResolvedValueOnce(answer('', { toolCalls }))
    await useAiStore.getState().sendMessage('guarda')
    const ids = useAiStore.getState().messages.flatMap((m) => m.toolCalls ?? []).map((c) => c.call.id)
    expect(ids).toHaveLength(2)
    expect(ids.every(Boolean)).toBe(true)
    expect(new Set(ids).size).toBe(2)
  })

  it('keeps the text of an answer cut at the limit and runs none of its calls', async () => {
    const toolCalls = [{ id: 'a', name: 'stash', arguments: {} }]
    api.ai.sendToolAwareChatRequest.mockResolvedValueOnce(answer('metade', { toolCalls, truncated: true }))
    await useAiStore.getState().sendMessage('faz')
    const last = useAiStore.getState().messages.at(-1)
    expect(last?.content).toBe('metade')
    expect(last?.toolCalls).toBeUndefined()
    expect(useAiStore.getState().error).toContain('cortada')
  })

  it('records an action where it ran, even with the chat cleared meanwhile', async () => {
    let finish: () => void = () => undefined
    api.git.stashPush.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)))
    chat([stash('a')])
    const running = useAiStore.getState().approveToolCall('m', 'a')
    await vi.waitFor(() => expect(api.git.stashPush).toHaveBeenCalled())
    useAiStore.getState().clearChat()
    useRepoStore.setState({ currentRepoPath: 'C:/other' })
    finish()
    await running
    expect(api.aiLog.record.mock.calls[0][0]).toMatchObject({ repoPath: 'C:/r', outcome: 'completed' })
  })
})

describe('an approved merge or pull', () => {
  it('refuses to land on a branch other than the one on the card', async () => {
    api.git.branches.mockResolvedValue([{ name: 'develop' }, { name: 'other' }])
    api.git.status.mockResolvedValue(status('develop'))
    const merge = await prepareToolCall(call('merge_branch', { source_branch: 'other' }))
    const pull = await prepareToolCall(call('pull', {}))
    api.git.status.mockResolvedValue(status('main'))
    await expect(executeToolCall(call('merge_branch', merge.resolvedArgs))).rejects.toThrow(/develop.*main/)
    await expect(executeToolCall(call('pull', pull.resolvedArgs))).rejects.toThrow(/develop.*main/)
    expect(api.git.merge).not.toHaveBeenCalled()
    expect(api.git.pull).not.toHaveBeenCalled()
    api.git.status.mockResolvedValue(status('develop'))
    await executeToolCall(call('merge_branch', merge.resolvedArgs))
    await executeToolCall(call('pull', pull.resolvedArgs))
    expect(api.git.merge).toHaveBeenCalledTimes(1)
    expect(api.git.pull).toHaveBeenCalledTimes(1)
  })
})

describe('resolve_conflict', () => {
  const conflicted = (path: string): object => status('feature', [{ index: 'U', worktree: 'U', path }])
  const text = '<<<<<<< HEAD\nPASS=one\n=======\nPASS=two\n>>>>>>> dev\n'

  it('never writes over a file resolved by hand while the card waited', async () => {
    api.git.status.mockResolvedValue(conflicted('a.ts'))
    api.fs.readRepoFile.mockResolvedValue('resolved by hand')
    const args = { path: 'a.ts', resolved_content: 'proposal', original_content: text }
    await expect(executeToolCall(call('resolve_conflict', args))).rejects.toThrow()
    api.git.status.mockResolvedValue(status('feature'))
    await expect(executeToolCall(call('resolve_conflict', args))).rejects.toThrow(/a\.ts/)
    await expect(executeToolCall(call('resolve_conflict', { path: 'a.ts', keep: 'ours' }))).rejects.toThrow(/a\.ts/)
    expect(api.fs.writeRepoFile).not.toHaveBeenCalled()
    expect(api.git.resolveConflictWithSide).not.toHaveBeenCalled()
  })

  it('writes the proposal while the file is still what it was made from', async () => {
    api.git.status.mockResolvedValue(conflicted('a.ts'))
    api.fs.readRepoFile.mockResolvedValue(text)
    await executeToolCall(call('resolve_conflict', { path: 'a.ts', resolved_content: 'proposal', original_content: text }))
    expect(api.fs.writeRepoFile).toHaveBeenCalledWith('C:/r', 'a.ts', 'proposal')
  })

  it('never sends a file that holds secrets to the provider', async () => {
    api.git.status.mockResolvedValue(conflicted('.env'))
    api.fs.readRepoFile.mockResolvedValue(text)
    await expect(prepareToolCall(call('resolve_conflict', { path: '.env' }))).rejects.toThrow('.env')
    expect(api.ai.sendChatRequest).not.toHaveBeenCalled()
  })
})

describe('lookups', () => {
  it('report a failed fetch as a failure, not as incoming commits', async () => {
    api.git.fetchDryRun.mockResolvedValue({ exitCode: 128, stdout: '', stderr: 'fatal: Could not resolve host' })
    await expect(executeToolCall(call('check_incoming_commits', {}))).rejects.toThrow('Could not resolve host')
    useRepoStore.setState({ recentRepos: [{ name: 'r', path: 'C:/r' }] } as never)
    const output = (await executeToolCall(call('check_all_repos', {}))) as { visual: { repos: object[] } }
    expect(output.visual.repos[0]).toMatchObject({ incoming: false, error: 'fatal: Could not resolve host' })
  })
})

describe('ignore_files', () => {
  it('stops tracking a file with a comma in its name', async () => {
    await executeToolCall(call('ignore_files', { patterns: 'data', untrack: 'data/x,config.json' }))
    expect((api.git.stopTracking.mock.calls as unknown[][])[0]).toContainEqual(['data/x,config.json'])
  })
})

describe('a proposed fix', () => {
  const finding = { id: 'f', path: 'package.json', priority: 'P1', claim: 'c', description: 'd', fix: 'x' } as never

  it('is refused in a repository other than the one investigated', async () => {
    useAiStore.setState({ messages: [{ id: 'i', role: 'assistant', content: '', investigation: { repoPath: 'C:/a', findings: [finding], steps: [] } }] } as never)
    await useAiStore.getState().proposeFix(finding)
    expect(useAiStore.getState().error).toContain('C:/a')
    expect(api.fs.readRepoFile).not.toHaveBeenCalled()
  })

  it('never takes half a file as the whole one', async () => {
    api.ai.sendChatRequest.mockResolvedValue({ content: '{"content":"half"}', toolCalls: [], truncated: true })
    const input = { finding, fileContent: 'whole', language: 'pt-BR', config: {}, apiKey: 'k', requestId: 'r' } as never
    await expect(proposeFileFix(input)).rejects.toThrow('cortada')
  })
})
