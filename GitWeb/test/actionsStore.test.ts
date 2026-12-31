import { describe, expect, it, vi } from 'vitest'
import type { WorkflowRun } from '../src/shared/github'

const github = { listWorkflowRuns: vi.fn(), getWorkflowRun: vi.fn(), listWorkflowJobs: vi.fn(async () => []), dispatchWorkflow: vi.fn(async () => undefined) }
vi.stubGlobal('window', { api: { github } })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })

const { usePullRequestStore } = await import('../src/renderer/src/store/pullRequestStore')
const { useActionsStore } = await import('../src/renderer/src/store/actionsStore')
const { useRepoStore } = await import('../src/renderer/src/store/repoStore')

const run = (id: number, status: string): WorkflowRun =>
  ({ id, workflow: 'CI', title: `run ${id}`, number: id, attempt: 1, branch: 'main', actor: 'dev', status, conclusion: null, createdAt: '', startedAt: '', updatedAt: '', url: '' }) as unknown as WorkflowRun

describe('the selected run', () => {
  it('is read on its own once polling moves it off the page, so its state stays current', async () => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'o', repo: 'r' }, user: { login: 'me' } } as never)
    github.listWorkflowRuns.mockResolvedValueOnce({ total: 1, runs: [run(7, 'in_progress')] })
    await useActionsStore.getState().load()
    useActionsStore.getState().selectRun(7)
    // New runs pushed it to page 2, and it has finished meanwhile.
    github.listWorkflowRuns.mockResolvedValueOnce({ total: 21, runs: [run(8, 'queued')] })
    github.getWorkflowRun.mockResolvedValueOnce({ ...run(7, 'completed'), conclusion: 'success' })
    await useActionsStore.getState().load(true)
    expect(github.getWorkflowRun).toHaveBeenCalledWith('github.com', 'o', 'r', 7)
    expect(useActionsStore.getState().selectedRun).toMatchObject({ id: 7, status: 'completed' })
  })

  it('keeps the last known state when that read fails', async () => {
    github.listWorkflowRuns.mockResolvedValueOnce({ total: 21, runs: [run(9, 'queued')] })
    github.getWorkflowRun.mockRejectedValueOnce(new Error('rede'))
    await useActionsStore.getState().load(true)
    expect(useActionsStore.getState().selectedRun).toMatchObject({ id: 7, status: 'completed' })
  })
})

describe('the page on screen', () => {
  it('moves back to the last page when the runs on it are gone', async () => {
    useActionsStore.setState({ page: 2, filter: 'active' })
    github.listWorkflowRuns.mockClear()
    github.listWorkflowRuns.mockResolvedValueOnce({ total: 15, runs: [] }).mockResolvedValueOnce({ total: 15, runs: [run(1, 'queued')] })
    await useActionsStore.getState().load(true)
    await vi.waitFor(() => expect(useActionsStore.getState().runs).toHaveLength(1))
    expect(useActionsStore.getState().page).toBe(1)
    expect(github.listWorkflowRuns.mock.calls.map((c) => c[5])).toEqual([2, 1])
  })

  it('does not show the old filter\'s runs under "all" while a manual run settles', async () => {
    vi.useFakeTimers()
    try {
      useActionsStore.setState({ filter: 'failure', runs: [run(5, 'completed')], total: 1 })
      github.listWorkflowRuns.mockResolvedValue({ total: 1, runs: [run(6, 'queued')] })
      const dispatched = useActionsStore.getState().dispatchWorkflow({ id: 1, name: 'CI' } as never, 'main', {})
      await vi.waitFor(() => expect(useActionsStore.getState().filter).toBe('all'))
      expect(useActionsStore.getState().runs).toEqual([])
      await vi.runAllTimersAsync()
      await dispatched
      expect(useActionsStore.getState().runs.map((r) => r.id)).toEqual([6])
    } finally {
      vi.useRealTimers()
    }
  })
})

it('stays on the workflow being edited when a manual run lands', async () => {
  github.listWorkflowRuns.mockResolvedValue({ total: 0, runs: [] })
  useActionsStore.setState({ mode: 'workflows' })
  useRepoStore.setState({ leaveViewGuard: () => true })
  await useActionsStore.getState().dispatchWorkflow({ id: 1, name: 'CI' } as never, 'main', {})
  expect(useActionsStore.getState().mode).toBe('workflows')
  useRepoStore.setState({ leaveViewGuard: null })
})

describe('an answer that arrives after another repository was opened', () => {
  const open = (repo: string): Promise<void> => {
    usePullRequestStore.setState({ remote: { host: 'github.com', owner: 'o', repo }, user: { login: 'me' }, error: null, successMessage: null } as never)
    return useActionsStore.getState().load()
  }

  it('shows neither its jobs nor its success there, only a failure with its name', async () => {
    github.listWorkflowRuns.mockResolvedValue({ total: 1, runs: [run(1, 'queued')] })
    await open('a')
    let jobs: (value: never[]) => void = () => undefined
    github.listWorkflowJobs.mockReturnValueOnce(new Promise((resolve) => (jobs = resolve)))
    useActionsStore.getState().selectRun(1)
    await open('b')
    jobs([{ id: 5, name: 'job of a', status: 'queued' }] as never)
    await Promise.resolve()
    expect(useActionsStore.getState().jobs).toBeNull()

    for (const fails of [false, true]) {
      await open('a')
      let settle: () => void = () => undefined
      github.dispatchWorkflow.mockReturnValueOnce(new Promise((resolve, reject) => (settle = () => (fails ? reject(new Error('refused')) : resolve(undefined)))))
      const dispatched = useActionsStore.getState().dispatchWorkflow({ id: 1, name: 'CI' } as never, 'main', {})
      await open('b')
      useActionsStore.setState({ mode: 'workflows', isSaving: true })
      settle()
      expect(await dispatched).toBe(!fails)
      expect(useActionsStore.getState()).toMatchObject({ mode: 'workflows', isSaving: false })
      expect(usePullRequestStore.getState()).toMatchObject({ successMessage: null, error: fails ? 'o/a: refused' : null })
    }
  })
})
