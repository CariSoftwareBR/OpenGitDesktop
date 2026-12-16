import { describe, expect, it, vi } from 'vitest'
import type { WorkflowRun } from '../src/shared/github'

const github = { listWorkflowRuns: vi.fn(), getWorkflowRun: vi.fn(), listWorkflowJobs: vi.fn(async () => []) }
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
