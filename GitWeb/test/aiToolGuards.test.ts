import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_APP_SETTINGS } from '../src/shared/settings'
import { looksLikeToolCall, parseTextualToolCall } from '../src/shared/aiChat'

const api = {
  github: { mergePullRequest: vi.fn(async () => undefined), listPullRequests: vi.fn(), getPullRequest: vi.fn() },
  git: {
    remoteUrl: vi.fn(async () => 'https://github.com/acme/site.git'),
    branches: vi.fn(async () => []),
    log: vi.fn(),
    commit: vi.fn(async () => undefined),
    status: vi.fn(async () => ({ branch: 'feature', upstream: null, ahead: 0, behind: 0, entries: [] })),
    stage: vi.fn(async () => undefined),
    graphLog: vi.fn(async () => [])
  },
  aiLog: { record: vi.fn(async () => null) },
  ai: { sendToolAwareChatRequest: vi.fn(), sendChatRequest: vi.fn(), abortChatRequest: vi.fn(async () => undefined) },
  fs: { readRepoFile: vi.fn(), writeRepoFile: vi.fn(async () => undefined) }
}
vi.stubGlobal('window', { api })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
vi.mock('../src/renderer/src/lib/branchProtection', () => ({ directPushBlock: async () => null }))

const { executeToolCall } = await import('../src/renderer/src/lib/ai/tools')
const { useAppSettingsStore } = await import('../src/renderer/src/store/appSettingsStore')
const { useRepoStore } = await import('../src/renderer/src/store/repoStore')
const { useAiStore } = await import('../src/renderer/src/store/aiStore')
const { usePullRequestStore } = await import('../src/renderer/src/store/pullRequestStore')

beforeEach(() => {
  vi.clearAllMocks()
  useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS } })
  useRepoStore.setState({ currentRepoPath: 'C:/b', status: { branch: 'feature' } as never, error: null })
})

describe('approval cards', () => {
  it('refuse to run in a repository other than the one they were prepared in', async () => {
    useAiStore.setState({
      messages: [
        {
          id: 'm',
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              call: { id: 'c', name: 'merge_pull_request', arguments: { pull_request_number: '12' } },
              preview: { headline: 'merge', fields: [], severity: 'danger' },
              resolvedArgs: { pull_request_number: '12', merge_method: 'merge', head_sha: 'abc' },
              repoPath: 'C:/a',
              status: 'pending'
            }
          ]
        }
      ] as never
    })
    await useAiStore.getState().approveToolCall('m', 'c')
    const card = useAiStore.getState().messages[0].toolCalls?.[0]
    expect(card?.status).toBe('failed')
    expect(card?.result).toContain('C:/a')
    expect(api.github.mergePullRequest).not.toHaveBeenCalled()
  })

  it('stay stopped when Stop comes while an approved action runs', async () => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'me' } } as never)
    let finishMerge: () => void = () => undefined
    api.github.mergePullRequest.mockReturnValueOnce(new Promise<undefined>((resolve) => (finishMerge = () => resolve(undefined))))
    useAiStore.setState({
      settings: { activeProvider: 'claude', samplingMode: 'none', reasoningEffort: 'off', providers: { claude: { model: 'm', apiBaseUrl: '' } } },
      messages: [
        {
          id: 'm',
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              call: { id: 'c', name: 'merge_pull_request', arguments: { pull_request_number: '12' } },
              preview: { headline: 'merge', fields: [], severity: 'danger' },
              resolvedArgs: { pull_request_number: '12', merge_method: 'merge', head_sha: 'abc' },
              repoPath: 'C:/b',
              status: 'pending'
            }
          ]
        }
      ]
    } as never)
    const approving = useAiStore.getState().approveToolCall('m', 'c')
    await vi.waitFor(() => expect(api.github.mergePullRequest).toHaveBeenCalled())
    useAiStore.getState().stopGeneration()
    finishMerge()
    await approving
    // The action itself finished, but nothing new goes to the model.
    expect(useAiStore.getState().messages[0].toolCalls?.[0].status).toBe('completed')
    expect(api.ai.sendToolAwareChatRequest).not.toHaveBeenCalled()
    expect(useAiStore.getState().isBusy).toBe(false)
  })
})

describe('proposed fixes', () => {
  const settings = { activeProvider: 'claude', samplingMode: 'none', reasoningEffort: 'off', providers: { claude: { model: 'm', apiBaseUrl: '' } } }
  const finding = { id: 'f1', path: 'src/a.ts', claim: 'bug' }

  it('are dropped when another repository opens while they are computed', async () => {
    useRepoStore.setState({ currentRepoPath: 'C:/a' })
    useAiStore.setState({ settings, apiKey: 'k', pendingFix: null, error: null } as never)
    let finishRead: (content: string) => void = () => undefined
    api.fs.readRepoFile.mockReturnValueOnce(new Promise<string>((resolve) => (finishRead = resolve)))
    api.ai.sendChatRequest.mockResolvedValueOnce({ content: JSON.stringify({ content: 'fixed\n' }), toolCalls: [] })

    const proposing = useAiStore.getState().proposeFix(finding as never)
    await vi.waitFor(() => expect(api.fs.readRepoFile).toHaveBeenCalled())
    useRepoStore.setState({ currentRepoPath: 'C:/b' })
    finishRead('old')
    await proposing

    expect(useAiStore.getState().pendingFix).toBeNull()
    expect(useAiStore.getState().isBusy).toBe(false)
  })

  it('are never written into a repository other than the one they were computed in', async () => {
    useRepoStore.setState({ currentRepoPath: 'C:/b' })
    useAiStore.setState({
      pendingFix: { finding, repoPath: 'C:/a', path: 'src/a.ts', diff: '', newContent: 'fixed', baseContent: 'old', status: 'ready' },
      error: null
    } as never)

    await useAiStore.getState().applyPendingFix()

    expect(api.fs.readRepoFile).not.toHaveBeenCalled()
    expect(api.fs.writeRepoFile).not.toHaveBeenCalled()
    expect(useAiStore.getState().pendingFix).toBeNull()
    expect(useAiStore.getState().error).toContain('C:/a')
  })
})

describe('merge_pull_request', () => {
  it('sends the head the card showed, so a later push makes GitHub refuse', async () => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'me' } } as never)
    await executeToolCall({
      id: 'c',
      name: 'merge_pull_request',
      arguments: { pull_request_number: '12', merge_method: 'squash', head_sha: 'abc123' }
    })
    expect(api.github.mergePullRequest).toHaveBeenCalledWith('github.com', 'acme', 'site', 12, 'squash', undefined, undefined, 'abc123')
  })
})

const approvedArgs = {
  summary: 'msg',
  description: '',
  paths: JSON.stringify(['a.ts']),
  expected_branch: 'feature',
  expected_head: 'old',
  expected_tree: 't1'
}

describe('commit', () => {
  it('hands main the exact commit the card showed and stages nothing itself', async () => {
    const stagePaths = vi.fn(async () => undefined)
    useRepoStore.setState({ stagePaths })
    api.git.log.mockResolvedValueOnce([{ hash: 'old' }]).mockResolvedValueOnce([{ hash: 'new' }])
    await executeToolCall({ id: 'c', name: 'commit', arguments: approvedArgs })
    expect(api.git.commit).toHaveBeenCalledWith('msg', '', 'C:/b', { branch: 'feature', head: 'old', tree: 't1', paths: ['a.ts'] })
    expect(stagePaths).not.toHaveBeenCalled()
  })

  it('says the commit is already on the remote when commit-and-push sent it', async () => {
    const levelWithRemote = { branch: 'feature', upstream: 'origin/feature', ahead: 0, behind: 0, entries: [] }
    // Every status read after the commit (the store's refresh, then the tool's) sees it level.
    api.git.status.mockResolvedValue(levelWithRemote as never)
    api.git.log.mockResolvedValueOnce([{ hash: 'old' }]).mockResolvedValueOnce([{ hash: 'new' }])
    try {
      const result = await executeToolCall({ id: 'c', name: 'commit', arguments: approvedArgs })
      expect(result).toBe('Commit criado: "msg".\nJá enviado para origin/feature (push feito junto com o commit).')
    } finally {
      api.git.status.mockReset()
    }
  })

  it('does not claim a push when the commit is still ahead of the remote', async () => {
    const ahead = { branch: 'feature', upstream: 'origin/feature', ahead: 1, behind: 0, entries: [] }
    api.git.status.mockResolvedValue(ahead as never)
    api.git.log.mockResolvedValueOnce([{ hash: 'old' }]).mockResolvedValueOnce([{ hash: 'new' }])
    try {
      const result = await executeToolCall({ id: 'c', name: 'commit', arguments: approvedArgs })
      expect(result).toBe('Commit criado: "msg".')
    } finally {
      api.git.status.mockReset()
    }
  })

  it('is not failed by an error banner left from an earlier action', async () => {
    useRepoStore.setState({ error: 'old pull failure' })
    api.git.log.mockResolvedValueOnce([{ hash: 'old' }]).mockResolvedValueOnce([{ hash: 'new' }])
    const result = await executeToolCall({ id: 'c', name: 'commit', arguments: approvedArgs })
    expect(JSON.stringify(result)).not.toContain('old pull failure')
  })

  it('checks the protected-branch rule against the branch the card was built on', async () => {
    // Card built on main, rule added while it waited; the store's lagging copy says feature.
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS, aiProtectedBranches: ['main'] } })
    await expect(executeToolCall({ id: 'c', name: 'commit', arguments: { ...approvedArgs, expected_branch: 'main' } })).rejects.toThrow(/main/)
    expect(api.git.commit).not.toHaveBeenCalled()
  })
})

describe('parseTextualToolCall', () => {
  it('leaves a json block that only happens to have a "name" alone', () => {
    const text = 'Seu package.json:\n```json\n{ "name": "my-app", "version": "1.0.0" }\n```'
    const { call, textWithoutCall } = parseTextualToolCall(text)
    expect(call).toBeNull()
    expect(textWithoutCall).toBe(text)
  })

  it('still reads a json block that names a real tool', () => {
    const { call } = parseTextualToolCall('```json\n{ "tool": "list_branches", "args": {} }\n```')
    expect(call?.name).toBe('list_branches')
  })

  it('repairs trailing commas and keeps raw line breaks inside strings', () => {
    expect(parseTextualToolCall('<tool_call>{"tool":"list_branches","args":{},}</tool_call>').call?.name).toBe('list_branches')
    const { call } = parseTextualToolCall('<tool_call>{"tool":"create_pull_request","args":{"body":"line1\nline2\tend",},}</tool_call>')
    expect(call?.arguments).toEqual({ body: 'line1\nline2\tend' })
    // A line break the model put inside a key still names it.
    expect(parseTextualToolCall('<tool_call>{"\ntool":"list_branches","args":{"\npath":"a.ts"}}</tool_call>').call).toMatchObject({
      name: 'list_branches',
      arguments: { path: 'a.ts' }
    })
  })

  it('reports nested arguments that do not parse as a malformed call, not as no arguments', () => {
    const text = '<tool_call>{"name":"read_file","arguments":"{\\"path\\": oops}"}</tool_call>'
    expect(parseTextualToolCall(text).call).toBeNull()
    expect(looksLikeToolCall(text)).toBe(true)
    expect(parseTextualToolCall('<tool_call>{"name":"list_branches","arguments":""}</tool_call>').call?.arguments).toEqual({})
  })
})

describe('commit during a merge with nothing left to stage', () => {
  it('offers to conclude the merge with the message git prepared', async () => {
    const { prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
    const merging = { branch: 'feature', upstream: null, ahead: 0, behind: 0, entries: [], mergeInProgress: true, operation: 'merge' }
    api.git.status.mockResolvedValueOnce(merging).mockResolvedValueOnce(merging)
    Object.assign(api.git, {
      operationInProgress: vi.fn(async () => 'merge'),
      commitTarget: vi.fn(async () => ({ branch: 'feature', head: 'h1', tree: 't1', paths: [] }))
    })
    const { preview, resolvedArgs } = await prepareToolCall({ id: 'c', name: 'commit', arguments: {} })
    expect(preview.headline).toBe('Concluir o merge')
    expect(resolvedArgs.summary).toBe('')
    // The card remembers the exact commit, for main to compare at approval.
    expect(resolvedArgs).toMatchObject({ paths: '[]', expected_branch: 'feature', expected_head: 'h1', expected_tree: 't1' })
  })

  it('refuses to build the card when the files changed while it was being read', async () => {
    const { prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
    const merging = { branch: 'feature', upstream: null, ahead: 0, behind: 0, entries: [], mergeInProgress: true, operation: 'merge' }
    const changed = { ...merging, entries: [{ path: '.env', index: 'A', worktree: ' ' }] }
    api.git.status.mockResolvedValueOnce(merging).mockResolvedValueOnce(changed as never)
    Object.assign(api.git, {
      operationInProgress: vi.fn(async () => 'merge'),
      commitTarget: vi.fn(async () => ({ branch: 'feature', head: 'h1', tree: 't1', paths: [] }))
    })
    await expect(prepareToolCall({ id: 'c', name: 'commit', arguments: {} })).rejects.toThrow(/mudou desde que o cartão foi montado/)
  })
})
