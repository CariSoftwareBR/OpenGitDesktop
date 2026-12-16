import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkflowJob } from '../src/shared/github'

vi.mock('../src/main/credentials', () => ({ getSecret: vi.fn(async () => 'token'), saveSecret: vi.fn(), deleteSecret: vi.fn() }))
vi.mock('../src/main/httpFetch', () => ({ httpFetch: vi.fn() }))

const { httpFetch } = await import('../src/main/httpFetch')
const { listWorkflowRuns, rerunWorkflowRun, cancelWorkflowRun, listWorkflows, getWorkflowDispatch, dispatchWorkflow, setWorkflowEnabled, getActionVersions } = await import(
  '../src/main/githubApi'
)
const { workflowFileName } = await import('../src/renderer/src/lib/workflowTemplates')
const { elapsed } = await import('../src/renderer/src/lib/relativeTime')

function apiRun(id: number, created: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: 'CI',
    display_title: `run ${id}`,
    run_number: id,
    run_attempt: 1,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    head_branch: 'main',
    head_sha: 'abc',
    actor: { login: 'dev' },
    created_at: created,
    run_started_at: created,
    updated_at: created,
    html_url: `https://github.com/o/r/actions/runs/${id}`,
    ...extra
  }
}

const calls: { url: URL; method: string }[] = []

beforeEach(() => {
  calls.length = 0
  vi.mocked(httpFetch).mockReset()
  vi.mocked(httpFetch).mockImplementation(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({ url, method: init?.method ?? 'GET' })
    const status = url.searchParams.get('status')
    if (url.pathname.endsWith('/actions/workflows')) {
      return Response.json({
        workflows: [
          { id: 2, name: 'release', path: '.github/workflows/release.yml', state: 'disabled_manually', html_url: 'u2' },
          { id: 1, name: 'Build', path: '.github/workflows/build.yml', state: 'active', html_url: 'u1' }
        ]
      })
    }
    if (url.pathname === '/repos/actions/checkout/releases/latest') return Response.json({ tag_name: 'v7.0.1' })
    if (url.pathname === '/repos/acme/no-releases/releases/latest') return Response.json({ message: 'Not Found' }, { status: 404 })
    if (url.pathname === '/repos/acme/busy/releases/latest') return Response.json({ message: 'Server Error' }, { status: 502 })
    if (url.pathname.endsWith('/git/matching-refs/tags/v')) {
      return Response.json(['v4', 'v4.2.0', 'v10', 'v7', 'v7.0.1', 'v5', 'very-old'].map((tag) => ({ ref: `refs/tags/${tag}` })))
    }
    if (url.pathname.includes('/contents/')) {
      const yaml = 'on:\n  workflow_dispatch:\n    inputs:\n      level:\n        required: true\njobs: {}\n'
      return Response.json({ encoding: 'base64', content: Buffer.from(yaml).toString('base64') })
    }
    const body = url.pathname.endsWith('/actions/runs')
      ? status === 'in_progress'
        ? { total_count: 1, workflow_runs: [apiRun(2, '2026-12-16T10:00:00Z', { status: 'in_progress', conclusion: null })] }
        : status === 'queued'
          ? { total_count: 1, workflow_runs: [apiRun(3, '2026-12-16T11:00:00Z', { status: 'queued', conclusion: null, run_started_at: undefined })] }
          : status === 'waiting' || status === 'pending'
            ? { total_count: 0, workflow_runs: [] }
            : { total_count: 40, workflow_runs: [apiRun(1, '2026-12-16T09:00:00Z')] }
      : {}
    return new Response(JSON.stringify(body), { status: url.pathname.endsWith('/actions/runs') ? 200 : 201, headers: { 'content-type': 'application/json' } })
  })
})

describe('listWorkflowRuns', () => {
  it('maps a page of runs and narrows it by branch', async () => {
    const page = await listWorkflowRuns('github.com', 'o', 'r', 'all', 'feature/x', 2)
    expect(page.total).toBe(40)
    expect(page.runs).toEqual([
      expect.objectContaining({ id: 1, workflow: 'CI', title: 'run 1', number: 1, attempt: 1, branch: 'main', actor: 'dev', status: 'completed', conclusion: 'success' })
    ])
    const query = calls[0].url.searchParams
    expect(query.get('branch')).toBe('feature/x')
    expect(query.get('page')).toBe('2')
    expect(query.has('status')).toBe(false)
  })

  it('lists queued and running runs together, newest first', async () => {
    const page = await listWorkflowRuns('github.com', 'o', 'r', 'active', null, 1)
    expect(calls.map((c) => c.url.searchParams.get('status')).sort()).toEqual(['in_progress', 'pending', 'queued', 'waiting'])
    expect(page.total).toBe(2)
    expect(page.runs.map((r) => r.id)).toEqual([3, 2])
    // A run that has not started yet counts from when it was created.
    expect(page.runs[0].startedAt).toBe('2026-12-16T11:00:00Z')
  })

  it('cuts the page of runs still going itself, so pages neither repeat nor skip', async () => {
    const many = (status: string, from: number) =>
      Array.from({ length: 25 }, (_, i) => apiRun(from + i, `2026-12-16T${String(10 + Math.floor((from + i) / 60)).padStart(2, '0')}:${String((from + i) % 60).padStart(2, '0')}:00Z`, { status, conclusion: null }))
    vi.mocked(httpFetch).mockImplementation(async (input: string | URL) => {
      const status = new URL(String(input)).searchParams.get('status')
      const runs = status === 'in_progress' ? many('in_progress', 0) : status === 'queued' ? many('queued', 25) : []
      return Response.json({ total_count: runs.length, workflow_runs: runs })
    })
    const first = await listWorkflowRuns('github.com', 'o', 'r', 'active', null, 1)
    const second = await listWorkflowRuns('github.com', 'o', 'r', 'active', null, 2)
    const third = await listWorkflowRuns('github.com', 'o', 'r', 'active', null, 3)
    expect([first.total, second.total, third.total]).toEqual([50, 50, 50])
    const ids = [...first.runs, ...second.runs, ...third.runs].map((r) => r.id)
    expect(ids).toHaveLength(50)
    expect(new Set(ids).size).toBe(50)
  })

  it('reads past the first 100 of a status, and counts the runs GitHub has, not those read', async () => {
    const run = (id: number) => apiRun(id, `2026-12-16T00:00:00.${String(1000 - id).padStart(3, '0')}Z`, { status: 'queued', conclusion: null })
    vi.mocked(httpFetch).mockImplementation(async (input: string | URL) => {
      const url = new URL(String(input))
      const status = url.searchParams.get('status')
      const page = Number(url.searchParams.get('page'))
      // 150 queued: ids 1..150, newest first.
      const runs = status === 'queued' ? Array.from({ length: 150 }, (_, i) => run(i + 1)).slice((page - 1) * 100, page * 100) : []
      return Response.json({ total_count: status === 'queued' ? 150 : 0, workflow_runs: runs })
    })
    const sixth = await listWorkflowRuns('github.com', 'o', 'r', 'active', null, 6)
    expect(sixth.total).toBe(150)
    expect(sixth.runs.map((r) => r.id)).toEqual(Array.from({ length: 20 }, (_, i) => 101 + i))
  })

  it('lists as failed every conclusion the tab shows as failed', async () => {
    vi.mocked(httpFetch).mockImplementation(async (input: string | URL) => {
      const status = new URL(String(input)).searchParams.get('status')
      calls.push({ url: new URL(String(input)), method: 'GET' })
      const runs =
        status === 'failure'
          ? [apiRun(1, '2026-12-16T09:00:00Z', { conclusion: 'failure' })]
          : status === 'timed_out'
            ? [apiRun(2, '2026-12-16T10:00:00Z', { conclusion: 'timed_out' })]
            : [apiRun(3, '2026-12-16T11:00:00Z', { conclusion: 'startup_failure' })]
      return Response.json({ total_count: 1, workflow_runs: runs })
    })
    const page = await listWorkflowRuns('github.com', 'o', 'r', 'failure', null, 1)
    expect(calls.map((c) => c.url.searchParams.get('status')).sort()).toEqual(['failure', 'startup_failure', 'timed_out'])
    expect(page.runs.map((r) => r.id)).toEqual([3, 2, 1])
    expect(page.total).toBe(3)
  })
})

describe('re-run and cancel', () => {
  it('posts to the endpoint for the chosen action', async () => {
    await rerunWorkflowRun('github.com', 'o', 'r', 7, true)
    await rerunWorkflowRun('github.com', 'o', 'r', 7, false)
    await cancelWorkflowRun('github.com', 'o', 'r', 7)
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'POST /repos/o/r/actions/runs/7/rerun-failed-jobs',
      'POST /repos/o/r/actions/runs/7/rerun',
      'POST /repos/o/r/actions/runs/7/cancel'
    ])
  })
})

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

describe('action versions', () => {
  it('reads the latest release and the major tags, newest first', async () => {
    expect(await getActionVersions('github.com', 'actions/checkout')).toEqual({ action: 'actions/checkout', latest: 'v7.0.1', majors: ['v10', 'v7', 'v5', 'v4'] })
  })

  it('still lists the tags of an action without releases', async () => {
    expect(await getActionVersions('github.com', 'acme/no-releases')).toEqual({ action: 'acme/no-releases', latest: null, majors: ['v10', 'v7', 'v5', 'v4'] })
  })

  it('does not take a failed lookup for "no releases"', async () => {
    await expect(getActionVersions('github.com', 'acme/busy')).rejects.toThrow()
  })

  it('takes the repository out of what a step uses', async () => {
    const { actionRepository } = await import('../src/shared/github')
    expect(actionRepository('actions/checkout@v7')).toBe('actions/checkout')
    expect(actionRepository(' github/codeql-action/init@v3 ')).toBe('github/codeql-action')
    expect(actionRepository('./local-action')).toBeNull()
    expect(actionRepository('docker://alpine')).toBeNull()
  })
})

describe('workflows', () => {
  it('lists them by name and reads a manual run\'s fields from the file on the branch', async () => {
    expect((await listWorkflows('github.com', 'o', 'r')).map((w) => `${w.name}:${w.state}`)).toEqual(['Build:active', 'release:disabled_manually'])
    const form = await getWorkflowDispatch('github.com', 'o', 'r', '.github/workflows/build.yml', 'feature/x')
    expect(form).toEqual({ dispatchable: true, inputs: [expect.objectContaining({ name: 'level', required: true })] })
    const read = calls.find((c) => c.url.pathname.includes('/contents/'))!
    expect(read.url.pathname).toBe('/repos/o/r/contents/.github/workflows/build.yml')
    expect(read.url.searchParams.get('ref')).toBe('feature/x')
  })

  it('runs, enables and disables through their endpoints', async () => {
    await dispatchWorkflow('github.com', 'o', 'r', 1, 'main', { level: 'debug' })
    await setWorkflowEnabled('github.com', 'o', 'r', 1, false)
    await setWorkflowEnabled('github.com', 'o', 'r', 1, true)
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'POST /repos/o/r/actions/workflows/1/dispatches',
      'PUT /repos/o/r/actions/workflows/1/disable',
      'PUT /repos/o/r/actions/workflows/1/enable'
    ])
    const sent = vi.mocked(httpFetch).mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(sent.body))).toEqual({ ref: 'main', inputs: { level: 'debug' } })
  })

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
