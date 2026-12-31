import { create } from 'zustand'
import { WORKFLOW_RUNS_PER_PAGE, type Workflow, type WorkflowJob, type WorkflowRun, type WorkflowRunFilter } from '../../../shared/github'
import { usePullRequestStore } from './pullRequestStore'
import { useRepoStore } from './repoStore'
import { sessionKeyOf } from './collaboratorStore'
import { getT } from '../lib/i18n'

/** A run, job or step that has not finished yet: queued, waiting or running. */
export function isActive(status: string): boolean {
  return status !== 'completed'
}

const FINE = new Set(['success', 'skipped', 'neutral'])

/**
 * The job to open first: the first that failed, else one still running, else
 * one that ended badly some other way (cancelled, timed out), else the first.
 */
export function pickJob(jobs: WorkflowJob[]): WorkflowJob | null {
  return (
    jobs.find((j) => j.conclusion === 'failure') ??
    jobs.find((j) => isActive(j.status)) ??
    jobs.find((j) => j.conclusion !== null && !FINE.has(j.conclusion)) ??
    jobs[0] ??
    null
  )
}

/** A finished job that ran at least one step has a log; a skipped one, or one cancelled before starting, has none. */
export function hasLog(job: WorkflowJob): boolean {
  return !isActive(job.status) && job.steps.length > 0
}

/** Where workflow files live; GitHub only reads them from here. */
export const WORKFLOWS_DIR = '.github/workflows'

/** A workflow as the Actions tab lists it: on GitHub, in this folder, or both. */
export interface WorkflowEntry {
  path: string
  name: string
  /** Null while the file exists only here, not yet pushed. */
  workflow: Workflow | null
  /** The file is in this folder, so it can be edited here. */
  local: boolean
}

/** GitHub's workflows plus the files here it does not know yet, by name. */
export function mergeWorkflows(remote: Workflow[], localPaths: string[]): WorkflowEntry[] {
  const local = new Set(localPaths)
  const entries: WorkflowEntry[] = remote
    .filter((w) => w.path.startsWith(`${WORKFLOWS_DIR}/`))
    .map((w) => ({ path: w.path, name: w.name, workflow: w, local: local.has(w.path) }))
  for (const path of localPaths) {
    if (!entries.some((e) => e.path === path)) entries.push({ path, name: path.slice(WORKFLOWS_DIR.length + 1), workflow: null, local: true })
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
}

interface ActionsStoreState {
  /** What the tab lists: workflow runs, or the workflows themselves. */
  mode: 'runs' | 'workflows'
  /** The repository and account the lists belong to. */
  sessionKey: string | null
  filter: WorkflowRunFilter
  /** Only the checked-out branch's runs. */
  branchOnly: boolean
  page: number
  runs: WorkflowRun[]
  total: number
  isLoading: boolean
  loadError: string | null
  selectedRunId: number | null
  /** The selected run as last listed: polling can move it off the page on screen, and it stays open. */
  selectedRun: WorkflowRun | null
  jobs: WorkflowJob[] | null
  jobsError: string | null
  selectedJobId: number | null
  /** The log of `logJobId`, once read. */
  log: string | null
  logJobId: number | null
  logLoading: boolean
  logError: string | null
  /** A re-run, cancel, manual run or enable/disable on its way to GitHub. */
  isSaving: boolean
  workflows: WorkflowEntry[] | null
  workflowsLoading: boolean
  workflowsError: string | null
  selectedWorkflowPath: string | null

  /** `quiet` refreshes without the spinner (the view's polling). */
  load: (quiet?: boolean) => Promise<void>
  setFilter: (filter: WorkflowRunFilter) => void
  setBranchOnly: (branchOnly: boolean) => void
  setPage: (page: number) => void
  selectRun: (id: number | null) => void
  refreshJobs: () => Promise<void>
  selectJob: (id: number) => void
  /** Reads the selected job's log again, after it failed. */
  retryLog: () => void
  rerun: (onlyFailed: boolean) => Promise<void>
  cancel: () => Promise<void>
  setMode: (mode: 'runs' | 'workflows') => void
  loadWorkflows: () => Promise<void>
  selectWorkflow: (path: string | null) => void
  setWorkflowEnabled: (workflow: Workflow, enabled: boolean) => Promise<void>
  /** Resolves true once GitHub accepted the run. */
  dispatchWorkflow: (workflow: Workflow, ref: string, inputs: Record<string, string>) => Promise<boolean>
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function currentRemote(): { host: string; owner: string; repo: string; key: string } | null {
  const { remote, user } = usePullRequestStore.getState()
  return remote && user ? { host: remote.host, owner: remote.owner, repo: remote.repo, key: sessionKeyOf(remote, user.login) } : null
}

const NO_SELECTION = { selectedRunId: null, selectedRun: null, jobs: null, jobsError: null, selectedJobId: null, log: null, logJobId: null, logLoading: false, logError: null }

// A slower answer must not overwrite a newer one (another filter, page, run or job).
let runsGeneration = 0
let jobsGeneration = 0
let logGeneration = 0
let workflowsGeneration = 0
/** After a manual run GitHub takes a moment to list it. */
const DISPATCH_SETTLE_MS = 4000

export const useActionsStore = create<ActionsStoreState>((set, get) => {
  async function loadLog(jobId: number): Promise<void> {
    const where = currentRemote()
    if (!where) return
    const generation = ++logGeneration
    set({ logJobId: jobId, log: null, logLoading: true, logError: null })
    try {
      const log = await window.api.github.getJobLog(where.host, where.owner, where.repo, jobId)
      if (generation === logGeneration) set({ log })
    } catch (err) {
      if (generation === logGeneration) set({ logError: describeError(err) })
    } finally {
      if (generation === logGeneration) set({ logLoading: false })
    }
  }

  /** Reads the log of the selected job once it has finished, and only once. */
  function ensureLog(): void {
    const { jobs, selectedJobId, logJobId } = get()
    const job = jobs?.find((j) => j.id === selectedJobId)
    if (job && hasLog(job) && logJobId !== job.id) void loadLog(job.id)
  }

  /** Runs one write against GitHub, reporting through the shell's GitHub banners; resolves true when it went through. */
  async function write(
    action: (where: NonNullable<ReturnType<typeof currentRemote>>) => Promise<void>,
    success: string,
    after: () => Promise<unknown>
  ): Promise<boolean> {
    const where = currentRemote()
    if (!where || get().isSaving) return false
    // Another repository opened meanwhile: only a failure is shown there, naming the one it came from.
    const left = (): boolean => currentRemote()?.key !== where.key
    set({ isSaving: true })
    usePullRequestStore.setState({ error: null, successMessage: null })
    try {
      await action(where)
    } catch (err) {
      const message = describeError(err)
      usePullRequestStore.setState({ error: left() ? `${where.owner}/${where.repo}: ${message}` : message })
      set({ isSaving: false })
      return false
    }
    if (left()) {
      set({ isSaving: false })
      return true
    }
    usePullRequestStore.setState({ successMessage: success })
    // Still saving until the refresh lands: a second click meanwhile would send the write again.
    try {
      await after()
    } finally {
      set({ isSaving: false })
    }
    return true
  }

  /** A re-run or cancel of the selected run. */
  async function writeRun(action: (where: NonNullable<ReturnType<typeof currentRemote>>, runId: number) => Promise<void>, success: string): Promise<void> {
    const runId = get().selectedRunId
    if (runId === null) return
    await write((where) => action(where, runId), success, () => Promise.all([get().load(true), get().refreshJobs()]))
  }

  return {
    sessionKey: null,
    filter: 'all',
    branchOnly: false,
    page: 1,
    runs: [],
    total: 0,
    isLoading: false,
    loadError: null,
    ...NO_SELECTION,
    isSaving: false,
    mode: 'runs',
    workflows: null,
    workflowsLoading: false,
    workflowsError: null,
    selectedWorkflowPath: null,

    load: async (quiet = false) => {
      const where = currentRemote()
      if (!where) return
      if (get().sessionKey !== where.key) {
        // Answers still on their way are about the previous repository.
        jobsGeneration++
        logGeneration++
        set({ sessionKey: where.key, runs: [], total: 0, page: 1, loadError: null, ...NO_SELECTION, workflows: null, workflowsError: null, selectedWorkflowPath: null })
      }
      const { filter, branchOnly, page } = get()
      const branch = branchOnly ? (useRepoStore.getState().status?.branch ?? null) : null
      const generation = ++runsGeneration
      if (!quiet) set({ isLoading: true })
      try {
        const result = await window.api.github.listWorkflowRuns(where.host, where.owner, where.repo, filter, branch, page)
        // Runs that finished can leave the page on screen past the last one, empty and with no pages to go back to.
        const lastPage = Math.max(1, Math.ceil(result.total / WORKFLOW_RUNS_PER_PAGE))
        if (generation === runsGeneration && result.runs.length === 0 && page > lastPage) {
          set({ page: lastPage })
          void get().load(quiet)
          return
        }
        if (generation === runsGeneration) {
          set((state) => ({
            runs: result.runs,
            total: result.total,
            loadError: null,
            selectedRun: result.runs.find((r) => r.id === state.selectedRunId) ?? state.selectedRun
          }))
          // Off the page now, the selected run is read on its own, so its state and buttons stay current.
          const { selectedRunId } = get()
          if (selectedRunId !== null && !result.runs.some((r) => r.id === selectedRunId)) {
            // A failed read keeps the last known state; the next poll tries again.
            const run = await window.api.github.getWorkflowRun(where.host, where.owner, where.repo, selectedRunId).catch(() => null)
            if (run && generation === runsGeneration && get().selectedRunId === run.id) set({ selectedRun: run })
          }
        }
      } catch (err) {
        if (generation === runsGeneration) set({ loadError: describeError(err) })
      } finally {
        if (generation === runsGeneration) set({ isLoading: false })
      }
    },

    setFilter: (filter) => {
      set({ filter, page: 1 })
      void get().load()
    },
    setBranchOnly: (branchOnly) => {
      set({ branchOnly, page: 1 })
      void get().load()
    },
    setPage: (page) => {
      set({ page })
      void get().load()
    },

    selectRun: (id) => {
      jobsGeneration++
      logGeneration++
      set({ ...NO_SELECTION, selectedRunId: id, selectedRun: get().runs.find((r) => r.id === id) ?? null })
      if (id !== null) void get().refreshJobs()
    },

    refreshJobs: async () => {
      const where = currentRemote()
      const runId = get().selectedRunId
      if (!where || runId === null) return
      const generation = ++jobsGeneration
      try {
        const jobs = await window.api.github.listWorkflowJobs(where.host, where.owner, where.repo, runId)
        if (generation !== jobsGeneration) return
        // A re-run gives the jobs new ids, so the old selection may be gone.
        const kept = jobs.some((j) => j.id === get().selectedJobId)
        set({ jobs, jobsError: null, selectedJobId: kept ? get().selectedJobId : (pickJob(jobs)?.id ?? null) })
        ensureLog()
      } catch (err) {
        if (generation === jobsGeneration) set({ jobsError: describeError(err) })
      }
    },

    selectJob: (id) => {
      if (get().selectedJobId === id) return
      logGeneration++
      set({ selectedJobId: id, log: null, logJobId: null, logLoading: false, logError: null })
      ensureLog()
    },

    retryLog: () => {
      const id = get().selectedJobId
      if (id !== null) void loadLog(id)
    },

    rerun: (onlyFailed) =>
      writeRun(
        (where, runId) => window.api.github.rerunWorkflowRun(where.host, where.owner, where.repo, runId, onlyFailed),
        onlyFailed ? getT().actions.rerunFailedStarted : getT().actions.rerunStarted
      ),

    cancel: () => writeRun((where, runId) => window.api.github.cancelWorkflowRun(where.host, where.owner, where.repo, runId), getT().actions.cancelRequested),

    setMode: (mode) => {
      set({ mode })
      if (mode === 'workflows') void get().loadWorkflows()
    },

    loadWorkflows: async () => {
      const where = currentRemote()
      const cwd = useRepoStore.getState().currentRepoPath
      if (!where) return
      const generation = ++workflowsGeneration
      const current = (): boolean => generation === workflowsGeneration && currentRemote()?.key === where.key
      set({ workflowsLoading: true })
      try {
        const [remote, files] = await Promise.all([
          window.api.github.listWorkflows(where.host, where.owner, where.repo),
          // The folder only adds files not pushed yet: without it the list still shows GitHub's.
          cwd ? window.api.git.listFiles(cwd, WORKFLOWS_DIR).catch(() => [] as string[]) : Promise.resolve([] as string[])
        ])
        const localPaths = files.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(f))
        if (current()) set({ workflows: mergeWorkflows(remote, localPaths), workflowsError: null })
      } catch (err) {
        if (current()) set({ workflowsError: describeError(err) })
      } finally {
        if (generation === workflowsGeneration) set({ workflowsLoading: false })
      }
    },

    selectWorkflow: (path) => set({ selectedWorkflowPath: path }),

    setWorkflowEnabled: async (workflow, enabled) => {
      const t = getT().actions
      await write(
        (where) => window.api.github.setWorkflowEnabled(where.host, where.owner, where.repo, workflow.id, enabled),
        enabled ? t.workflowEnabled(workflow.name) : t.workflowDisabled(workflow.name),
        () => get().loadWorkflows()
      )
    },

    dispatchWorkflow: (workflow, ref, inputs) =>
      write(
        (where) => window.api.github.dispatchWorkflow(where.host, where.owner, where.repo, workflow.id, ref, inputs),
        getT().actions.dispatched(workflow.name, ref),
        async () => {
          // A workflow is being edited: moving to the runs would throw its text away.
          if (useRepoStore.getState().leaveViewGuard) return get().load(true)
          // The list on screen belongs to the filter and page left behind: it goes, and so does any answer for it still on its way.
          runsGeneration++
          set({ mode: 'runs', filter: 'all', branchOnly: false, page: 1, runs: [], total: 0, isLoading: true, loadError: null, ...NO_SELECTION })
          await new Promise((resolve) => setTimeout(resolve, DISPATCH_SETTLE_MS))
          await get().load()
        }
      )
  }
})
