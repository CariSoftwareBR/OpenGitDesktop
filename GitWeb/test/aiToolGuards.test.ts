import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_APP_SETTINGS } from '../src/shared/settings'
import { parseTextualToolCall } from '../src/shared/aiChat'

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
  aiLog: { record: vi.fn(async () => null) }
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

describe('commit', () => {
  it('stages only the files the card listed', async () => {
    const stagePaths = vi.spyOn(useRepoStore.getState(), 'stagePaths').mockResolvedValue(undefined)
    useRepoStore.setState({ stagePaths })
    api.git.log.mockResolvedValueOnce([{ hash: 'old' }]).mockResolvedValueOnce([{ hash: 'new' }])
    await executeToolCall({
      id: 'c',
      name: 'commit',
      arguments: { summary: 'msg', description: '', auto_stage: 'true', paths: JSON.stringify(['a.ts']) }
    })
    expect(stagePaths).toHaveBeenCalledWith(['a.ts'])
  })

  it('is not failed by an error banner left from an earlier action', async () => {
    // Staging does not clear the banner: before the fix the old error read as a staging failure.
    const stagePaths = vi.fn(async () => undefined)
    useRepoStore.setState({ stagePaths, error: 'old pull failure' })
    api.git.log.mockResolvedValueOnce([{ hash: 'old' }]).mockResolvedValueOnce([{ hash: 'new' }])
    const result = await executeToolCall({
      id: 'c',
      name: 'commit',
      arguments: { summary: 'msg', description: '', auto_stage: 'true', paths: JSON.stringify(['a.ts']) }
    })
    expect(JSON.stringify(result)).not.toContain('old pull failure')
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
})

describe('commit during a merge with nothing left to stage', () => {
  it('offers to conclude the merge with the message git prepared', async () => {
    const { prepareToolCall } = await import('../src/renderer/src/lib/ai/tools')
    const merging = { branch: 'feature', upstream: null, ahead: 0, behind: 0, entries: [], mergeInProgress: true, operation: 'merge' }
    api.git.status.mockResolvedValueOnce(merging)
    Object.assign(api.git, { operationInProgress: vi.fn(async () => 'merge') })
    const { preview, resolvedArgs } = await prepareToolCall({ id: 'c', name: 'commit', arguments: {} })
    expect(preview.headline).toBe('Concluir o merge')
    expect(resolvedArgs.summary).toBe('')
  })
})
