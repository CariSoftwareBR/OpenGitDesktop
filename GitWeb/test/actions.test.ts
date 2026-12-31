import { describe, expect, it, vi } from 'vitest'
import type { WorkflowJob } from '../src/shared/github'

const { workflowFileName } = await import('../src/renderer/src/lib/workflowTemplates')
const { elapsed, relativeTime } = await import('../src/renderer/src/lib/relativeTime')

describe('pickJob', () => {
  const job = (id: number, status: string, conclusion: string | null): WorkflowJob => ({
    id,
    name: `job ${id}`,
    status,
    conclusion,
    startedAt: null,
    completedAt: null,
    url: null,
    steps: []
  })

  it('reads a log only from a finished job that ran a step', async () => {
    const { hasLog } = await import('../src/renderer/src/store/actionsStore')
    const step = { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success', startedAt: null, completedAt: null }
    expect(hasLog({ ...job(1, 'completed', 'failure'), steps: [step] })).toBe(true)
    expect(hasLog(job(2, 'completed', 'cancelled'))).toBe(false)
    expect(hasLog({ ...job(3, 'in_progress', null), steps: [step] })).toBe(false)
  })

  it('opens the failed job first, then one still running, then the first', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
    const { pickJob } = await import('../src/renderer/src/store/actionsStore')
    expect(pickJob([job(1, 'completed', 'success'), job(2, 'completed', 'failure')])?.id).toBe(2)
    expect(pickJob([job(1, 'completed', 'success'), job(2, 'in_progress', null)])?.id).toBe(2)
    expect(pickJob([job(1, 'completed', 'success'), job(2, 'completed', 'skipped')])?.id).toBe(1)
    expect(pickJob([job(1, 'completed', 'success'), job(2, 'completed', 'cancelled')])?.id).toBe(2)
    expect(pickJob([])).toBeNull()
  })
})

describe('elapsed', () => {
  it('reads seconds, minutes and hours', () => {
    expect(elapsed('2026-12-16T10:00:00Z', '2026-12-16T10:00:45Z')).toBe('45s')
    expect(elapsed('2026-12-16T10:00:00Z', '2026-12-16T10:03:12Z')).toBe('3m 12s')
    expect(elapsed('2026-12-16T10:00:00Z', '2026-12-16T11:04:59Z')).toBe('1h 4m')
    expect(elapsed('2026-12-16T10:00:00Z', null, Date.parse('2026-12-16T10:00:09Z'))).toBe('9s')
  })
})

describe('relativeTime', () => {
  it('counts elapsed time, without the calendar words it could contradict', () => {
    const now = new Date(2026, 11, 31, 12).getTime()
    const at = (...when: [number, number, number, number]): string => relativeTime('pt-BR', new Date(...when).toISOString(), now)
    expect(at(2026, 11, 1, 12)).toBe('há 1 mês')
    expect(at(2026, 11, 29, 23)).toMatch(/^há \d dias?$/)
    expect(at(2025, 11, 20, 12)).toBe('há 1 ano')
    expect(at(2026, 11, 31, 12)).toBe('este minuto')
  })
})

describe('action versions', () => {
  it('takes the repository out of what a step uses', async () => {
    const { actionRepository } = await import('../src/shared/github')
    expect(actionRepository('actions/checkout@v7')).toBe('actions/checkout')
    expect(actionRepository(' github/codeql-action/init@v3 ')).toBe('github/codeql-action')
    expect(actionRepository('./local-action')).toBeNull()
    expect(actionRepository('docker://alpine')).toBeNull()
  })
})

describe('workflows', () => {
  it('adds the files here that GitHub does not know yet', async () => {
    const { mergeWorkflows } = await import('../src/renderer/src/store/actionsStore')
    const remote = [
      { id: 1, name: 'Build', path: '.github/workflows/build.yml', state: 'active', url: '' },
      // Dynamic workflows (Dependabot, CodeQL default setup) live outside the folder and can't be edited.
      { id: 3, name: 'Dependabot', path: 'dynamic/dependabot/dependabot-updates', state: 'active', url: '' }
    ]
    const merged = mergeWorkflows(remote, ['.github/workflows/build.yml', '.github/workflows/deploy.yml'])
    expect(merged.map((e) => `${e.name}:${e.workflow ? 'github' : 'local'}:${e.local}`)).toEqual(['Build:github:true', 'deploy.yml:local:true'])
  })

  it('turns what was typed into a workflow file name', () => {
    expect(workflowFileName('Publicar versão')).toBe('publicar-versao.yml')
    expect(workflowFileName('build.yaml')).toBe('build.yml')
    expect(workflowFileName('  ../ ')).toBe('')
  })
})
