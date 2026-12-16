import { describe, expect, it, vi } from 'vitest'
import type { WorkflowRun } from '../src/shared/github'

const github = { listWorkflowRuns: vi.fn(), getWorkflowRun: vi.fn(), listWorkflowJobs: vi.fn(async () => []), dispatchWorkflow: vi.fn(async () => undefined) }
vi.stubGlobal('window', { api: { github } })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })

const { usePullRequestStore } = await import('../src/renderer/src/store/pullRequestStore')
const { useActionsStore } = await import('../src/renderer/src/store/actionsStore')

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
