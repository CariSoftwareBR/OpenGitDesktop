import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_APP_SETTINGS } from '../src/shared/settings'
import { looksLikeToolCall, parseTextualToolCall } from '../src/shared/aiChat'

const onDisk = new Set<string>()
const api = {
  github: {
    mergePullRequest: vi.fn(async () => undefined),
    listPullRequests: vi.fn(),
    getPullRequest: vi.fn(),
    getRepositoryCollaborators: vi.fn(),
    searchUsers: vi.fn(async (): Promise<{ total: number; users: { login: string; name: string | null; avatarUrl: string }[] }> => ({ total: 0, users: [] })),
    getUser: vi.fn(),
    addCollaborator: vi.fn(),
    searchRepositories: vi.fn(),
    removeCollaborator: vi.fn(async () => undefined),
    cancelRepositoryInvitation: vi.fn(async () => undefined),
    getForkSource: vi.fn(),
    forkRepository: vi.fn(),
    listIssues: vi.fn(),
    getIssue: vi.fn(),
    setIssueState: vi.fn(async () => undefined),
    getCiFailures: vi.fn(),
    getActionVersions: vi.fn(async (_host: string, action: string) => {
      if (action === 'acme/gone') throw new Error('Not Found')
      return { action, latest: 'v7.0.1', majors: ['v7', 'v6', 'v5', 'v4', 'v3', 'v2', 'v1'] }
    }),
    checkWorkflowFile: vi.fn(async (text: string) =>
      text.includes('[') ? { ok: false, line: 2, message: 'O YAML não está válido: x' } : { ok: true }
    )
  },
  git: {
    remoteUrl: vi.fn(async (_path?: string): Promise<string> => 'https://github.com/acme/site.git'),
    branches: vi.fn(async () => []),
    log: vi.fn(),
    commit: vi.fn(async () => undefined),
    status: vi.fn(async () => ({ branch: 'feature', upstream: null, ahead: 0, behind: 0, entries: [] })),
    stage: vi.fn(async () => undefined),
    graphLog: vi.fn(async () => [])
  },
  aiLog: { record: vi.fn(async () => null) },
  ai: { sendToolAwareChatRequest: vi.fn(), sendChatRequest: vi.fn(), abortChatRequest: vi.fn(async () => undefined) },
  // What is on disk, for the clone checks: the base folders exist.
  fs: { readRepoFile: vi.fn(), writeRepoFile: vi.fn(async () => undefined), pathExists: vi.fn(async (path: string) => onDisk.has(path)) },
  settings: { setAppSettings: vi.fn(async (partial: object) => ({ ...DEFAULT_APP_SETTINGS, ...partial })), get: vi.fn() }
}
// What the OS asks for, read by the theme tools through matchMedia.
const media = { dark: true, moreContrast: false }
vi.stubGlobal('window', {
  api,
  assistantApi: api,
  matchMedia: (query: string) => ({ matches: query.includes('contrast') ? media.moreContrast : media.dark })
})
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
// The inbox store (roles' names) keeps when stars were last seen.
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })
vi.mock('../src/renderer/src/lib/branchProtection', () => ({ directPushBlock: async () => null }))

const { executeToolCall, prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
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

  it('merges into the base the card showed, not the one GitHub moved it to meanwhile', async () => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'me' } } as never)
    const pr = { number: 12, title: 't', state: 'open', merged: false, mergeable: true, headRef: 'b', headSha: 'abc123', baseRef: 'a' }
    api.github.getPullRequest.mockResolvedValueOnce(pr)
    const { resolvedArgs } = await prepareToolCall({ id: 'c', name: 'merge_pull_request', arguments: { pull_request_number: '12' } })
    api.github.getPullRequest.mockResolvedValueOnce({ ...pr, baseRef: 'main' })
    await expect(executeToolCall({ id: 'c', name: 'merge_pull_request', arguments: resolvedArgs })).rejects.toThrow('main')
    expect(api.github.mergePullRequest).not.toHaveBeenCalled()
    api.github.getPullRequest.mockResolvedValueOnce(pr)
    await executeToolCall({ id: 'c', name: 'merge_pull_request', arguments: resolvedArgs })
    expect(api.github.mergePullRequest).toHaveBeenCalledOnce()
  })
})

describe('read_pull_request', () => {
  it('withholds a sensitive file the pull request renames, like the file itself', async () => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'me' } } as never)
    const file = { status: 'renamed', additions: 0, deletions: 1, patch: '@@ -1 +1 @@\n PIN=48213' }
    api.github.getPullRequest.mockResolvedValueOnce({ number: 7, title: 'x', state: 'open', headRef: 'h', baseRef: 'b' })
    Object.assign(api.github, {
      listPullRequestFiles: async () => [{ ...file, filename: 'settings.txt', previous_filename: '.env' }],
      listPullRequestComments: async () => []
    })
    const text = await executeToolCall({ id: 'c', name: 'read_pull_request', arguments: { pull_request_number: '7', include_diffs: 'true' } })
    expect(text).toContain('settings.txt')
    expect(text).not.toContain('48213')
  })
})

describe('pull_repo and pull_all', () => {
  const pull = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }))
  const graphLog = vi.fn(async () => [])
  beforeEach(() => {
    Object.assign(api.git, { pull, graphLog, fetch: vi.fn(async () => undefined), remoteBranches: vi.fn(async () => []) })
    useRepoStore.setState({ recentRepos: [{ path: 'C:/b', name: 'b' }, { path: 'C:/other', name: 'other' }] as never })
  })

  it('pull only in repositories of the app, never in a folder that came inside one', async () => {
    const card = (repo_path: string): ReturnType<typeof prepareToolCall> => prepareToolCall({ id: 'c', name: 'pull_repo', arguments: { repo_path } })
    await expect(card('C:/b/vendor/evil.git')).rejects.toThrow('list_all_repos')
    expect((await card('c:\\b\\')).resolvedArgs).toEqual({ repo_path: 'C:/b' })
  })

  it('bring the new commits to the history on screen', async () => {
    api.git.status.mockResolvedValue({ branch: 'main', upstream: 'origin/main', ahead: 0, behind: 2, entries: [] } as never)
    await executeToolCall({ id: 'c', name: 'pull_repo', arguments: { repo_path: 'C:/other' } })
    expect(graphLog).not.toHaveBeenCalled()
    await executeToolCall({ id: 'c', name: 'pull_repo', arguments: { repo_path: 'C:/b' } })
    expect(graphLog).toHaveBeenCalledTimes(1)
    await executeToolCall({ id: 'c', name: 'pull_all', arguments: {} })
    expect(graphLog).toHaveBeenCalledTimes(2)
  })
})

describe('read_file', () => {
  it('starts at the first line of a private key when asked for its middle, so the key is masked', async () => {
    useAiStore.setState({ settings: { activeProvider: 'local', maxDiffChars: 6000, providers: { local: { model: 'm', apiBaseUrl: '' } } } } as never)
    const edge = (word: string): string => `-----${word} RSA PRIVATE ${'KEY'}-----`
    const file = ['a: 1', edge('BEGIN'), 'body1', 'body2', edge('END'), 'b: 2'].join('\n')
    Object.assign(api.git, { readFileForAgent: vi.fn(async () => file) })
    const read = async (start_line: string): Promise<string> => String(await executeToolCall({ id: 'c', name: 'read_file', arguments: { path: 'c.yml', start_line } }))
    expect(await read('4')).toContain(edge('BEGIN'))
    expect(await read('6')).not.toContain('body')
    // Named in code, with no key there: the lines after it can still be read on their own.
    Object.assign(api.git, { readFileForAgent: vi.fn(async () => `if (text.includes('${edge('BEGIN')}')) return\nnext()\nlast()`) })
    expect(await read('3')).not.toContain('BEGIN')
    // The backend's own rule: a type with digits, and none of the words alone.
    Object.assign(api.git, { readFileForAgent: vi.fn(async () => [edge('BEGIN').replace('RSA', 'X25519'), 'body', edge('END').replace('RSA', 'X25519')].join('\n')) })
    expect(await read('2')).toContain('BEGIN')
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

describe('set_theme', () => {
  it('changes the theme right away, without an approval card', async () => {
    const { prepareToolCall, toolSeverity } = await import('../src/renderer/src/lib/ai/tools')
    expect(toolSeverity('set_theme')).toBe('read')
    const prepared = await prepareToolCall({ id: 'c', name: 'set_theme', arguments: { theme: 'light' } })
    expect(prepared.resolvedArgs).toEqual({ theme: 'light' })
    expect(await executeToolCall({ id: 'c', name: 'set_theme', arguments: { theme: 'light' } })).toBe('Tema trocado para: Claro.')
    expect(api.settings.setAppSettings).toHaveBeenCalledWith({ colorScheme: 'light' })
    expect(useAppSettingsStore.getState().settings?.colorScheme).toBe('light')
  })

  it('tells the chosen theme and the one on screen', async () => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS, colorScheme: 'system' } })
    media.dark = true
    expect(await executeToolCall({ id: 'c', name: 'get_theme', arguments: {} })).toBe('Tema escolhido: Sistema. Na tela agora: Escuro.')
    media.moreContrast = true
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS, colorScheme: 'light' } })
    expect(await executeToolCall({ id: 'c', name: 'get_theme', arguments: {} })).toBe(
      'Tema escolhido: Claro. Na tela agora: Claro, alto contraste.'
    )
    media.moreContrast = false
  })

  it('refuses a theme that does not exist', async () => {
    await expect(executeToolCall({ id: 'c', name: 'set_theme', arguments: { theme: 'blue' } })).rejects.toThrow(/'dark', 'light' ou 'system'/)
    expect(api.settings.setAppSettings).not.toHaveBeenCalled()
  })
})

describe('clone_repository', () => {
  const settings = { ...DEFAULT_APP_SETTINGS, lastCloneBaseFolder: 'C:\\Git', cloneOrganizeByOwner: true }
  const prepare = async (args: Record<string, string>) => {
    const { prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
    return prepareToolCall({ id: 'c', name: 'clone_repository', arguments: args })
  }
  beforeEach(() => {
    onDisk.clear()
    onDisk.add('C:\\Git').add('D:\\Work')
    useAppSettingsStore.setState({ settings })
    useRepoStore.setState({ recentRepos: [] })
  })

  it('turns "owner/name" into the clone URL and the usual base folder, with an approval card', async () => {
    const { toolSeverity } = await import('../src/renderer/src/lib/ai/tools')
    expect(toolSeverity('clone_repository')).toBe('write')
    const prepared = await prepare({ url: 'acme/site' })
    expect(prepared.resolvedArgs).toEqual({ url: 'https://github.com/acme/site.git', destination: 'C:\\Git\\acme\\site' })
    expect(prepared.preview.warning).toBeUndefined()
  })

  it('takes a page URL, a folder the user named, and keeps an SSH address as given', async () => {
    useAppSettingsStore.setState({ settings: { ...settings, cloneOrganizeByOwner: false } })
    const page = await prepare({ url: 'https://github.com/acme/site/tree/main', folder: 'D:\\Work' })
    expect(page.resolvedArgs).toEqual({ url: 'https://github.com/acme/site.git', destination: 'D:\\Work\\site' })
    const ssh = await prepare({ url: 'git@gitlab.com:team/tool.git' })
    expect(ssh.resolvedArgs).toEqual({ url: 'git@gitlab.com:team/tool.git', destination: 'C:\\Git\\tool' })
  })

  it('checks the address and the folders before the card', async () => {
    await expect(prepare({ url: 'ext::sh -c touch% /tmp/x' })).rejects.toThrow(/Não reconheci|não clona/)
    await expect(prepare({ url: 'acme/x', folder: 'repos' })).rejects.toThrow(/caminho completo/)
    await expect(prepare({ url: 'acme/x', folder: 'E:\\Gone' })).rejects.toThrow(/E:\\Gone não existe/)
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS, lastCloneBaseFolder: null, cloneBaseFolders: [] } })
    await expect(prepare({ url: 'acme/x' })).rejects.toThrow(/Pergunte ao usuário em qual pasta/)
  })

  it('does not look at a network folder the user never cloned to', async () => {
    api.fs.pathExists.mockClear()
    await expect(prepare({ url: 'acme/x', folder: '\\\\evil.example\\share' })).rejects.toThrow(/fica na rede/)
    await expect(prepare({ url: 'acme/x', folder: '//evil.example/share' })).rejects.toThrow(/fica na rede/)
    expect(api.fs.pathExists).not.toHaveBeenCalled()

    onDisk.add('\\\\nas\\repos').add('\\\\nas\\repos\\team')
    useAppSettingsStore.setState({ settings: { ...settings, cloneBaseFolders: ['\\\\nas\\repos'], cloneOrganizeByOwner: false } })
    expect((await prepare({ url: 'acme/x', folder: '\\\\nas\\repos\\team' })).resolvedArgs.destination).toBe('\\\\nas\\repos\\team\\x')
  })

  it('refuses a destination that is taken', async () => {
    useRepoStore.setState({ recentRepos: [{ path: 'C:\\Git\\acme\\site' }] as never })
    await expect(prepare({ url: 'acme/site' })).rejects.toThrow(/já é um repositório do app/)
    useRepoStore.setState({ recentRepos: [] })
    onDisk.add('C:\\Git\\acme\\site').add('C:\\Git\\acme\\site\\.git')
    await expect(prepare({ url: 'acme/site' })).rejects.toThrow(/Já existe um repositório/)
    onDisk.delete('C:\\Git\\acme\\site\\.git')
    await expect(prepare({ url: 'acme/site' })).rejects.toThrow(/já existe\. Pergunte/)
  })

  it('warns on the card when the same repository is already cloned elsewhere, on any protocol', async () => {
    useRepoStore.setState({ recentRepos: [{ path: 'D:\\old\\site' }, { path: 'D:\\other' }] as never })
    api.git.remoteUrl.mockImplementation(async (path?: string) => (path === 'D:\\old\\site' ? 'git@github.com:acme/site.git' : 'https://github.com/x/y.git'))
    const prepared = await prepare({ url: 'acme/site' })
    expect(prepared.preview.warning).toMatch(/já está clonado em .*old.site\. Este clone cria mais uma cópia/)
    api.git.remoteUrl.mockImplementation(async () => 'https://github.com/acme/site.git')
  })

  it('clones through the app and says where it went', async () => {
    const cloneRepository = vi.fn(async () => 'ok' as const)
    useRepoStore.setState({ cloneRepository })
    expect(await executeToolCall({ id: 'c', name: 'clone_repository', arguments: { url: 'https://github.com/acme/site.git', destination: 'C:\\Git\\site' } })).toMatch(
      /^Repositório clonado em .*site e aberto no app\.$/
    )
    expect(cloneRepository).toHaveBeenCalledWith('https://github.com/acme/site.git', 'C:\\Git\\site')
  })
})

describe('add_collaborator', () => {
  const people = { ownerLogin: 'acme', canView: true, canAdminister: true, collaborators: [{ login: 'ana', avatarUrl: '', role: 'admin', direct: true }], invitations: [], invitationsError: null }
  const prepare = async (args: Record<string, string>) => {
    const { prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
    return prepareToolCall({ id: 'c', name: 'add_collaborator', arguments: args })
  }
  beforeEach(() => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'me' }, error: null, successMessage: null } as never)
    api.github.getRepositoryCollaborators.mockResolvedValue({ ...people, ownerKind: 'org' })
    // The exact account, not the best few of a search.
    api.github.getUser.mockImplementation(async (_host: string, login: string) =>
      login.toLowerCase() === 'pauloc' ? { login: 'PauloC', name: 'Paulo C', avatarUrl: '' } : null
    )
  })

  it('shows the exact account and its role on a danger card', async () => {
    const { toolSeverity } = await import('../src/renderer/src/lib/ai/tools')
    expect(toolSeverity('add_collaborator')).toBe('danger')
    const prepared = await prepare({ username: '@pauloc', role: 'maintain' })
    expect(prepared.resolvedArgs).toEqual({ username: 'PauloC', role: 'maintain', remote: 'github.com/acme/site' })
    expect(prepared.preview.fields.map((f) => f.value)).toEqual(['acme/site', '@PauloC (Paulo C)', 'Manutenção'])
  })

  it('leaves the role out on a personal repository', async () => {
    api.github.getRepositoryCollaborators.mockResolvedValue({ ...people, ownerKind: 'user' })
    const prepared = await prepare({ username: 'pauloc', role: 'admin' })
    expect(prepared.resolvedArgs).toEqual({ username: 'PauloC', role: '', remote: 'github.com/acme/site' })
    expect(prepared.preview.fields).toHaveLength(2)
  })

  it('refuses before the card what GitHub would refuse after it', async () => {
    await expect(prepare({ username: 'ghost' })).rejects.toThrow(/Não achei a conta @ghost/)
    await expect(prepare({ username: 'ana' })).rejects.toThrow(/já tem acesso direto/)
    await expect(prepare({ username: 'pauloc', role: 'owner' })).rejects.toThrow(/Use role/)
    api.github.getRepositoryCollaborators.mockResolvedValue({ ...people, ownerKind: 'org', canAdminister: false })
    await expect(prepare({ username: 'pauloc' })).rejects.toThrow(/Só administradores/)
  })

  it('invites through the Colaboradores screen and reports what GitHub did', async () => {
    api.github.addCollaborator.mockResolvedValue({
      kind: 'invited',
      invitation: { id: 1, login: 'PauloC', avatarUrl: null, role: 'write', createdAt: '', expired: false }
    })
    const result = await executeToolCall({ id: 'c', name: 'add_collaborator', arguments: { username: 'PauloC', role: '', remote: 'github.com/acme/site' } })
    expect(api.github.addCollaborator).toHaveBeenCalledWith('github.com', 'acme', 'site', 'PauloC', undefined)
    expect(result).toMatch(/PauloC/)
  })

  it('reads the list again before inviting, so someone added meanwhile is not demoted', async () => {
    api.github.addCollaborator.mockClear()
    // Between the card and the approval, PauloC became an admin.
    api.github.getRepositoryCollaborators.mockResolvedValue({
      ...people,
      ownerKind: 'org',
      collaborators: [...people.collaborators, { login: 'PauloC', avatarUrl: '', role: 'admin', direct: true }]
    })
    await expect(executeToolCall({ id: 'c', name: 'add_collaborator', arguments: { username: 'PauloC', role: '', remote: 'github.com/acme/site' } })).rejects.toThrow(/já tem acesso direto/)
    expect(api.github.addCollaborator).not.toHaveBeenCalled()
  })

  it('refuses rather than trust an old list it could not refresh', async () => {
    await prepare({ username: 'pauloc' })
    api.github.getRepositoryCollaborators.mockRejectedValue(new Error('rede fora'))
    await expect(prepare({ username: 'pauloc' })).rejects.toThrow(/lista atual de colaboradores.*rede fora/)
  })

  it('does not invite into a repository opened after the card was approved', async () => {
    api.github.addCollaborator.mockClear()
    // The user opens another repository while the list is being read.
    api.github.getRepositoryCollaborators.mockImplementation(async () => {
      usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'outro' } } as never)
      return { ...people, ownerKind: 'org' }
    })
    await expect(
      executeToolCall({ id: 'c', name: 'add_collaborator', arguments: { username: 'PauloC', role: '', remote: 'github.com/acme/site' } })
    ).rejects.toThrow(/não é mais github.com\/acme\/site/)
    await expect(
      executeToolCall({ id: 'c', name: 'add_collaborator', arguments: { username: 'PauloC', role: '', remote: 'github.com/acme/site' } })
    ).rejects.toThrow(/não é mais/)
    expect(api.github.addCollaborator).not.toHaveBeenCalled()
  })

  it('lets two reads of the list in one turn both succeed', async () => {
    const { useCollaboratorStore } = await import('../src/renderer/src/store/collaboratorStore')
    let first = true
    api.github.getRepositoryCollaborators.mockImplementation(async () => {
      // The first read answers after the second one.
      if (first) {
        first = false
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return { ...people, ownerKind: 'org' }
    })
    const { load } = useCollaboratorStore.getState()
    await expect(Promise.all([load(), load()])).resolves.toEqual([true, true])
  })

  it('warns on the card when the pending invitations could not be read', async () => {
    api.github.getRepositoryCollaborators.mockResolvedValue({ ...people, ownerKind: 'org', invitationsError: 'Forbidden' })
    const prepared = await prepare({ username: 'pauloc' })
    expect(prepared.preview.warning).toMatch(/convites pendentes/)
  })
})

describe('GitHub-wide searches', () => {
  const found = (users: { login: string; name: string | null; avatarUrl: string }[]) => ({ total: users.length, users })

  it('lists repositories with stars and links, sorted as asked', async () => {
    api.github.searchRepositories.mockResolvedValue({
      total: 42,
      items: [
        { fullName: 'acme/nfe', stars: 900, forks: 300, language: 'C#', updatedAt: '2026-12-01T00:00:00Z', archived: false, fork: false, description: 'NF-e', htmlUrl: 'https://github.com/acme/nfe' }
      ]
    })
    const result = await executeToolCall({ id: 'c', name: 'search_github_repositories', arguments: { query: 'nfe language:C#', sort: 'stars', limit: '5' } })
    expect(api.github.searchRepositories).toHaveBeenCalledWith('github.com', 'nfe language:C#', 'stars', 5)
    expect(result).toContain('acme/nfe — 900 estrelas, 300 forks, C#, atualizado em 2026-12-01')
    expect(result).toContain('https://github.com/acme/nfe')
  })

  it('finds people by a pasted profile address', async () => {
    usePullRequestStore.setState({ remote: null, user: null } as never)
    api.github.searchUsers.mockResolvedValue(found([{ login: 'octocat', name: 'The Octocat', avatarUrl: '' }]))
    const result = await executeToolCall({ id: 'c', name: 'find_github_user', arguments: { query: 'https://github.com/octocat' } })
    expect(api.github.searchUsers).toHaveBeenCalledWith('github.com', 'octocat')
    expect(result).toContain('@octocat (The Octocat)')
  })

  it('says when the search found more people than it shows', async () => {
    usePullRequestStore.setState({ remote: null, user: null } as never)
    api.github.searchUsers.mockResolvedValue({ total: 120, users: [{ login: 'ana', name: null, avatarUrl: '' }] })
    const result = String(await executeToolCall({ id: 'c', name: 'find_github_user', arguments: { query: 'ana' } }))
    expect(result).toMatch(/^Pessoas no GitHub \(1 de 120 encontradas;/)
  })

  it('says what access each person already has to the open repository', async () => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'paulo' }, error: null } as never)
    api.github.getRepositoryCollaborators.mockResolvedValue({
      ownerLogin: 'acme',
      ownerKind: 'org',
      canView: true,
      canAdminister: true,
      collaborators: [
        { login: 'paulo', avatarUrl: '', role: 'admin', direct: true },
        { login: 'ana', avatarUrl: '', role: 'read', direct: false }
      ],
      invitations: [{ id: 1, login: 'bia', avatarUrl: null, role: 'write', createdAt: '', expired: false }],
      invitationsError: null
    })
    api.github.searchUsers.mockResolvedValue(found(['Paulo', 'ana', 'bia', 'caio'].map((login) => ({ login, name: null, avatarUrl: '' }))))
    const result = String(await executeToolCall({ id: 'c', name: 'find_github_user', arguments: { query: 'paulo' } }))
    expect(result).toContain('acme/site')
    expect(result).toMatch(/@Paulo — é a conta conectada.* — já é colaboradora, papel Administrador$/m)
    expect(result).toMatch(/@ana .* — já é colaboradora, papel Leitura \(vem da organização/)
    expect(result).toMatch(/@bia .* — já tem convite pendente, papel Escrita$/m)
    expect(result).toMatch(/@caio .* — sem acesso a este repositório$/m)
  })

  it('does not say "no access" when the pending invitations could not be read', async () => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'paulo' }, error: null } as never)
    api.github.getRepositoryCollaborators.mockResolvedValue({
      ownerLogin: 'acme', ownerKind: 'org', canView: true, canAdminister: true, collaborators: [], invitations: [], invitationsError: 'Forbidden'
    })
    api.github.searchUsers.mockResolvedValue(found([{ login: 'caio', name: null, avatarUrl: '' }]))
    const result = String(await executeToolCall({ id: 'c', name: 'find_github_user', arguments: { query: 'caio' } }))
    expect(result).toMatch(/@caio .* — sem acesso direto; não deu para ler os convites pendentes/)
  })

  it('does not say "no access" to someone who cannot see the invitations', async () => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'paulo' }, error: null } as never)
    api.github.getRepositoryCollaborators.mockResolvedValue({
      ownerLogin: 'acme', ownerKind: 'org', canView: true, canAdminister: false, collaborators: [], invitations: [], invitationsError: null
    })
    api.github.searchUsers.mockResolvedValue(found([{ login: 'caio', name: null, avatarUrl: '' }]))
    const result = String(await executeToolCall({ id: 'c', name: 'find_github_user', arguments: { query: 'caio' } }))
    expect(result).toMatch(/@caio .* — sem acesso direto; não deu para ler os convites pendentes/)
  })

  it('marks the signed-in account only for a repository on github.com, where the search runs', async () => {
    usePullRequestStore.setState({ remote: { host: 'ghe.acme.com', owner: 'acme', repo: 'site' }, user: { login: 'paulo' }, error: null } as never)
    api.github.searchUsers.mockResolvedValue(found([{ login: 'paulo', name: null, avatarUrl: '' }]))
    const result = String(await executeToolCall({ id: 'c', name: 'find_github_user', arguments: { query: 'paulo' } }))
    expect(result).not.toContain('conta conectada')
  })
})

describe('collaborator access changes', () => {
  const people = {
    ownerLogin: 'acme',
    ownerKind: 'org',
    canView: true,
    canAdminister: true,
    collaborators: [
      { login: 'me', avatarUrl: '', role: 'admin', direct: true },
      { login: 'ana', avatarUrl: '', role: 'read', direct: true },
      { login: 'team-member', avatarUrl: '', role: 'write', direct: false }
    ],
    invitations: [{ id: 7, login: 'bia', avatarUrl: null, role: 'write', createdAt: '', expired: false }],
    invitationsError: null
  }
  const prepare = async (name: string, args: Record<string, string>) => {
    const { prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
    return prepareToolCall({ id: 'c', name, arguments: args })
  }
  beforeEach(() => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'me' }, error: null, successMessage: null } as never)
    api.github.getRepositoryCollaborators.mockResolvedValue(people)
  })

  it('shows the role change on a danger card and refuses what the screen refuses', async () => {
    const prepared = await prepare('change_collaborator_role', { username: '@Ana', role: 'maintain' })
    expect(prepared.preview.severity).toBe('danger')
    expect(prepared.preview.fields.map((f) => f.value)).toEqual(['acme/site', '@ana', 'Leitura → Manutenção'])
    expect(prepared.resolvedArgs).toEqual({ username: 'ana', role: 'maintain', remote: 'github.com/acme/site' })
    await expect(prepare('change_collaborator_role', { username: 'ana', role: 'read' })).rejects.toThrow(/já tem o papel Leitura/)
    await expect(prepare('change_collaborator_role', { username: 'me', role: 'read' })).rejects.toThrow(/própria conta do usuário/)
    await expect(prepare('change_collaborator_role', { username: 'team-member', role: 'read' })).rejects.toThrow(/vem da organização ou de um time/)
    await expect(prepare('change_collaborator_role', { username: 'caio', role: 'read' })).rejects.toThrow(/não é colaborador/)
    api.github.getRepositoryCollaborators.mockResolvedValue({ ...people, ownerKind: 'user' })
    await expect(prepare('change_collaborator_role', { username: 'ana', role: 'write' })).rejects.toThrow(/repositório pessoal/)
  })

  it('removes a collaborator, or cancels the invitation of someone only invited', async () => {
    const removal = await prepare('remove_collaborator', { username: 'ana' })
    expect(removal.resolvedArgs).toEqual({ username: 'ana', invitation_id: '', remote: 'github.com/acme/site' })
    const cancel = await prepare('remove_collaborator', { username: 'bia' })
    expect(cancel.resolvedArgs).toEqual({ username: 'bia', invitation_id: '7', remote: 'github.com/acme/site' })
    await expect(prepare('remove_collaborator', { username: 'caio' })).rejects.toThrow(/nem convite pendente/)

    const result = await executeToolCall({ id: 'c', name: 'remove_collaborator', arguments: cancel.resolvedArgs })
    expect(api.github.cancelRepositoryInvitation).toHaveBeenCalledWith('github.com', 'acme', 'site', 7)
    expect(result).toMatch(/bia/)
  })

  it('changes nothing when another repository was opened after the card', async () => {
    const prepared = await prepare('remove_collaborator', { username: 'ana' })
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'outro' } } as never)
    await expect(executeToolCall({ id: 'c', name: 'remove_collaborator', arguments: prepared.resolvedArgs })).rejects.toThrow(/não é mais github.com\/acme\/site/)
    expect(api.github.removeCollaborator).not.toHaveBeenCalled()
  })

  it("does not give the invite form's error as the reason a removal did not start", async () => {
    const { useCollaboratorStore } = await import('../src/renderer/src/store/collaboratorStore')
    const prepared = await prepare('remove_collaborator', { username: 'ana' })
    useCollaboratorStore.setState({ isSaving: true, fieldError: '@ana já tem acesso direto' })
    try {
      await expect(executeToolCall({ id: 'c', name: 'remove_collaborator', arguments: prepared.resolvedArgs })).rejects.toThrow(/outra mudança de acesso/)
    } finally {
      useCollaboratorStore.setState({ isSaving: false, fieldError: null })
    }
  })
})

describe('fork_repository', () => {
  const source = {
    owner: 'zeus',
    name: 'DFe.NET',
    fullName: 'zeus/DFe.NET',
    cloneUrl: 'https://github.com/zeus/DFe.NET.git',
    defaultBranch: 'develop',
    stars: 919,
    canPush: false,
    archived: false,
    ownedByViewer: false,
    viewerLogin: 'me',
    existingFork: null
  }
  const prepare = async (args: Record<string, string>) => {
    const { prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
    return prepareToolCall({ id: 'c', name: 'fork_repository', arguments: args })
  }
  beforeEach(() => {
    onDisk.clear()
    onDisk.add('C:\\Git')
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS, lastCloneBaseFolder: 'C:\\Git', cloneOrganizeByOwner: true } })
    useRepoStore.setState({ recentRepos: [] })
    api.git.remoteUrl.mockResolvedValue('')
  })

  it('forks into the account and clones the fork with the original as upstream', async () => {
    api.github.getForkSource.mockResolvedValue(source)
    const prepared = await prepare({ repo: 'https://github.com/zeus/DFe.NET' })
    expect(prepared.preview.severity).toBe('danger')
    expect(prepared.resolvedArgs).toMatchObject({ owner: 'zeus', name: 'DFe.NET', fork_name: 'me/DFe.NET', reuse_clone_url: '', destination: 'C:\\Git\\me\\DFe.NET' })

    api.github.forkRepository.mockResolvedValue({
      fullName: 'me/DFe.NET',
      cloneUrl: 'https://github.com/me/DFe.NET.git',
      upstreamCloneUrl: source.cloneUrl,
      upstreamDefaultBranch: 'develop'
    })
    const cloneRepository = vi.fn(async () => 'ok' as const)
    useRepoStore.setState({ cloneRepository } as never)
    const result = await executeToolCall({ id: 'c', name: 'fork_repository', arguments: prepared.resolvedArgs })
    expect(api.github.forkRepository).toHaveBeenCalledWith('github.com', 'zeus', 'DFe.NET', { organization: undefined, defaultBranchOnly: true })
    expect(cloneRepository).toHaveBeenCalledWith('https://github.com/me/DFe.NET.git', 'C:\\Git\\me\\DFe.NET', {
      upstreamUrl: source.cloneUrl,
      upstreamBranch: 'develop'
    })
    expect(result).toMatch(/me\/DFe.NET clonado/)
  })

  it('clones a fork the account already has, and never forks its own repository', async () => {
    const existingFork = { owner: 'me', name: 'DFe.NET', fullName: 'me/DFe.NET', cloneUrl: 'https://github.com/me/DFe.NET.git', htmlUrl: '' }
    api.github.getForkSource.mockResolvedValue({ ...source, existingFork })
    const prepared = await prepare({ repo: 'zeus/DFe.NET' })
    expect(prepared.resolvedArgs.reuse_clone_url).toBe(existingFork.cloneUrl)
    api.github.getForkSource.mockResolvedValue({ ...source, ownedByViewer: true })
    await expect(prepare({ repo: 'zeus/DFe.NET' })).rejects.toThrow(/clone_repository/)
    await expect(prepare({ repo: 'gitlab.com/a/b' })).rejects.toThrow(/não é um repositório do github.com/)
  })
})

describe('issues', () => {
  const issue = {
    number: 5,
    title: 'Login falha',
    body: 'Passos…',
    state: 'open',
    stateReason: null,
    authorLogin: 'ana',
    labels: ['bug'],
    assignees: ['me'],
    comments: 2,
    createdAt: '2026-12-10T00:00:00Z',
    htmlUrl: 'https://github.com/acme/site/issues/5'
  }
  beforeEach(() => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'me' } } as never)
  })

  it('lists issues with labels, assignees and comments, searching by any of the terms', async () => {
    api.github.listIssues.mockResolvedValue({ issues: [issue], more: false })
    const result = await executeToolCall({ id: 'c', name: 'list_issues', arguments: { terms: 'login, auth', labels: 'bug' } })
    expect(api.github.listIssues).toHaveBeenCalledWith('github.com', 'acme', 'site', {
      state: 'open',
      terms: ['login', 'auth'],
      labels: 'bug',
      assignee: undefined,
      author: undefined
    })
    expect(result).toContain('#5 [open] Login falha — @ana, 2026-12-10 [bug] → @me (2 comentário(s))')
    expect(result).not.toContain('primeira página')
  })

  it('says when the list is only the first page', async () => {
    api.github.listIssues.mockResolvedValue({ issues: [issue], more: true })
    const result = await executeToolCall({ id: 'c', name: 'list_issues', arguments: {} })
    expect(result).toContain('só a primeira página')
  })

  it('reads only the newest comments, and counts the rest', async () => {
    api.github.getIssue.mockResolvedValue({
      issue: { ...issue, comments: 45 },
      comments: Array.from({ length: 30 }, (_, i) => ({ id: i, authorLogin: 'ana', body: `c${i + 15}`, createdAt: '2026-12-11T00:00:00Z' }))
    })
    const result = String(await executeToolCall({ id: 'c', name: 'read_issue', arguments: { issue_number: '5' } }))
    expect(api.github.getIssue).toHaveBeenLastCalledWith('github.com', 'acme', 'site', 5, 30)
    expect(result).toContain('(45)')
    expect(result).toMatch(/15/)
  })

  it('prepares a card from the issue alone, without its comments', async () => {
    const { prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
    api.github.getIssue.mockResolvedValue({ issue, comments: [] })
    await prepareToolCall({ id: 'c', name: 'comment_issue', arguments: { issue_number: '5', body: 'oi' } })
    expect(api.github.getIssue).toHaveBeenLastCalledWith('github.com', 'acme', 'site', 5)
  })

  it('closes as not planned, and refuses an issue already in that state', async () => {
    const { prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
    api.github.getIssue.mockResolvedValue({ issue, comments: [] })
    const prepared = await prepareToolCall({ id: 'c', name: 'set_issue_state', arguments: { issue_number: '5', state: 'closed', reason: 'not_planned' } })
    expect(prepared.preview.fields.at(-1)?.value).toBe('Não vai ser feita')
    await executeToolCall({ id: 'c', name: 'set_issue_state', arguments: prepared.resolvedArgs })
    expect(api.github.setIssueState).toHaveBeenCalledWith('github.com', 'acme', 'site', 5, 'closed', 'not_planned')
    await expect(prepareToolCall({ id: 'c', name: 'set_issue_state', arguments: { issue_number: '5', state: 'open' } })).rejects.toThrow(/já está aberta/)
  })
})

describe('read_ci_failure', () => {
  it("reads the PR head's failures: steps, annotations and the log around the error", async () => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'me' } } as never)
    api.github.getPullRequest.mockResolvedValue({ number: 9, headRef: 'feature', headSha: 'abc1234def' })
    api.github.getCiFailures.mockResolvedValue({
      sha: 'abc1234def',
      unread: 0,
      pending: ['lint'],
      failures: [
        {
          name: 'test',
          url: 'https://github.com/acme/site/actions/runs/1/job/2',
          summary: null,
          failedSteps: ['Run tests'],
          annotations: ['src/a.ts:3 expected 2 to be 3'],
          annotationsLeftOut: 4,
          logExcerpt: '##[error]AssertionError',
          logError: null,
          detailsSkipped: false
        },
        { name: 'build', url: null, summary: null, failedSteps: [], annotations: [], annotationsLeftOut: 0, logExcerpt: null, logError: null, detailsSkipped: true }
      ],
      checksError: null,
      statusesError: null
    })
    const result = String(await executeToolCall({ id: 'c', name: 'read_ci_failure', arguments: { pull_request_number: '9' } }))
    expect(api.github.getCiFailures).toHaveBeenCalledWith('github.com', 'acme', 'site', 'abc1234def')
    expect(result).toContain('Checks de PR #9 (feature), commit abc1234')
    expect(result).toContain('Passos que falharam: Run tests')
    expect(result).toContain('- src/a.ts:3 expected 2 to be 3')
    expect(result).toContain('até mais 4 anotações não mostradas')
    expect(result).toContain('```\n##[error]AssertionError\n```')
    expect(result).toContain('Ainda rodando: lint')
    expect(result).not.toContain('não foram lidos')
    expect(result).toMatch(/## build\nPassos, anotações e log não foram baixados/)
    expect(result).not.toContain('não deu detalhes')
  })

  it('does not say nothing failed about checks it did not read, and refuses a bad PR number', async () => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'acme', repo: 'site' }, user: { login: 'me' } } as never)
    api.github.getCiFailures.mockResolvedValue({ sha: 'abc1234def', pending: [], failures: [], unread: 120, checksError: null, statusesError: null })
    const result = String(await executeToolCall({ id: 'c', name: 'read_ci_failure', arguments: { ref: 'main' } }))
    expect(result).toContain('mais 120 checks que não foram lidos')
    expect(result).toContain('Nenhum dos checks lidos falhou')
    expect(result).not.toContain('Nenhum check falhou')
    api.github.getCiFailures.mockResolvedValue({ sha: 'abc1234def', pending: [], failures: [], unread: 0, checksError: null, statusesError: 'Forbidden' })
    const partial = String(await executeToolCall({ id: 'c', name: 'read_ci_failure', arguments: { ref: 'main' } }))
    expect(partial).toContain('Nenhum dos checks lidos falhou')
    expect(partial).toContain('Não deu para ler os statuses desse commit, só os check runs: Forbidden')
    await expect(executeToolCall({ id: 'c', name: 'read_ci_failure', arguments: { pull_request_number: '7.5' } })).rejects.toThrow(/pull_request_number/)
  })
})

describe('workflow draft tools', () => {
  it('refuse while no workflow editor is open', async () => {
    const { prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
    const { useWorkflowDraftStore } = await import('../src/renderer/src/store/workflowDraftStore')
    useWorkflowDraftStore.getState().close()
    await expect(prepareToolCall({ id: 'c', name: 'read_workflow_draft', arguments: {} })).rejects.toThrow(/editor de workflow não está aberto/)
    await expect(executeToolCall({ id: 'c', name: 'edit_workflow_draft', arguments: { content: 'name: x' } })).rejects.toThrow(
      /editor de workflow não está aberto/
    )
  })

  it('read the open text with numbered lines and change it in place, without an approval card', async () => {
    const { prepareToolCall, toolSeverity } = await import('../src/renderer/src/lib/ai/tools')
    const { useWorkflowDraftStore } = await import('../src/renderer/src/store/workflowDraftStore')
    const store = useWorkflowDraftStore.getState()
    store.open({ path: '.github/workflows/ci.yml', text: 'name: CI\non: push\n', dirty: false })

    expect(toolSeverity('edit_workflow_draft')).toBe('read')
    const read = await executeToolCall({ id: 'c', name: 'read_workflow_draft', arguments: {} })
    expect(read).toContain('Workflow no editor: .github/workflows/ci.yml (igual ao que está salvo)')
    expect(read).toContain('Validação: o arquivo está válido.')
    expect(read).toContain('1 | name: CI\n2 | on: push')

    await expect(prepareToolCall({ id: 'c', name: 'edit_workflow_draft', arguments: { content: '  ' } })).rejects.toThrow(/YAML completo/)
    const changed = await executeToolCall({ id: 'c', name: 'edit_workflow_draft', arguments: { content: 'name: CI\r\non: [push' } })
    expect(changed).toContain('inválido na linha 2')
    expect(useWorkflowDraftStore.getState().draft).toEqual({ path: '.github/workflows/ci.yml', text: 'name: CI\non: [push\n', dirty: true })

    // A second change still undoes back to the user's own text.
    await executeToolCall({ id: 'c', name: 'edit_workflow_draft', arguments: { content: 'name: CI 2\n' } })
    useWorkflowDraftStore.getState().undoGitin()
    expect(useWorkflowDraftStore.getState().draft?.text).toBe('name: CI\non: push\n')
    expect(useWorkflowDraftStore.getState().beforeGitin).toBeNull()

    // The user's undo (or typing) is text Gitin has not seen: its next change is refused, not laid over it.
    await expect(executeToolCall({ id: 'c', name: 'edit_workflow_draft', arguments: { content: 'name: CI 3\n' } })).rejects.toThrow(/read_workflow_draft/)
    expect(useWorkflowDraftStore.getState().draft?.text).toBe('name: CI\non: push\n')
    store.close()
  })

  it("ends Gitin's undo once the user types", async () => {
    const { useWorkflowDraftStore } = await import('../src/renderer/src/store/workflowDraftStore')
    const store = useWorkflowDraftStore.getState()
    store.open({ path: '', text: 'a\n', dirty: true })
    store.markSeenByGitin()
    store.setByGitin('b\n')
    store.update({ dirty: true })
    expect(useWorkflowDraftStore.getState().beforeGitin).toBe('a\n')
    store.update({ text: 'c\n' })
    expect(useWorkflowDraftStore.getState().beforeGitin).toBeNull()
    store.close()
  })
})

describe('check_action_versions', () => {
  it('looks every action up on github.com, once each, and says which could not be read', async () => {
    const result = await executeToolCall({
      id: 'c',
      name: 'check_action_versions',
      arguments: { actions: 'actions/checkout@v4, actions/checkout, acme/gone, ./local' }
    })
    expect(result).toBe(
      'actions/checkout: release mais recente v7.0.1; versões principais: v7, v6, v5, v4, v3, v2\nacme/gone: não deu para consultar (Not Found)'
    )
    expect(api.github.getActionVersions).toHaveBeenCalledWith('github.com', 'actions/checkout')
  })

  it('refuses when no action is named', async () => {
    await expect(executeToolCall({ id: 'c', name: 'check_action_versions', arguments: { actions: './local' } })).rejects.toThrow(/dono\/repositório/)
  })
})
