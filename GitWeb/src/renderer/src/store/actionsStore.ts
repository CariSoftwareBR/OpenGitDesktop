import { create } from 'zustand'
import type { WorkflowJob, WorkflowRun, WorkflowRunFilter } from '../../../shared/github'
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

interface ActionsStoreState {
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
  jobs: WorkflowJob[] | null
  jobsError: string | null
  selectedJobId: number | null
  /** The log of `logJobId`, once read. */
  log: string | null
  logJobId: number | null
  logLoading: boolean
  logError: string | null
  /** A re-run or cancel on its way to GitHub. */
  isSaving: boolean

  /** `quiet` refreshes without the spinner (the view's polling). */
  load: (quiet?: boolean) => Promise<void>
  setFilter: (filter: WorkflowRunFilter) => void
  setBranchOnly: (branchOnly: boolean) => void
  setPage: (page: number) => void
  selectRun: (id: number | null) => void
  refreshJobs: () => Promise<void>
  selectJob: (id: number) => void
  rerun: (onlyFailed: boolean) => Promise<void>
  cancel: () => Promise<void>
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function currentRemote(): { host: string; owner: string; repo: string; key: string } | null {
  const { remote, user } = usePullRequestStore.getState()
  return remote && user ? { host: remote.host, owner: remote.owner, repo: remote.repo, key: sessionKeyOf(remote, user.login) } : null
}

const NO_SELECTION = { selectedRunId: null, jobs: null, jobsError: null, selectedJobId: null, log: null, logJobId: null, logLoading: false, logError: null }

// A slower answer must not overwrite a newer one (another filter, page, run or job).
let runsGeneration = 0
let jobsGeneration = 0
let logGeneration = 0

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

  /** Runs a re-run or cancel on the selected run, reporting through the shell's GitHub banners. */
  async function write(action: (where: NonNullable<ReturnType<typeof currentRemote>>, runId: number) => Promise<void>, success: string): Promise<void> {
    const where = currentRemote()
    const runId = get().selectedRunId
    if (!where || runId === null || get().isSaving) return
    set({ isSaving: true })
    usePullRequestStore.setState({ error: null, successMessage: null })
    try {
      await action(where, runId)
      usePullRequestStore.setState({ successMessage: success })
      await Promise.all([get().load(true), get().refreshJobs()])
    } catch (err) {
      usePullRequestStore.setState({ error: describeError(err) })
    } finally {
      set({ isSaving: false })
    }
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

    load: async (quiet = false) => {
      const where = currentRemote()
      if (!where) return
      if (get().sessionKey !== where.key) {
        set({ sessionKey: where.key, runs: [], total: 0, page: 1, loadError: null, ...NO_SELECTION })
      }
      const { filter, branchOnly, page } = get()
      const branch = branchOnly ? (useRepoStore.getState().status?.branch ?? null) : null
      const generation = ++runsGeneration
      if (!quiet) set({ isLoading: true })
      try {
        const result = await window.api.github.listWorkflowRuns(where.host, where.owner, where.repo, filter, branch, page)
        if (generation === runsGeneration) set({ runs: result.runs, total: result.total, loadError: null })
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
      set({ ...NO_SELECTION, selectedRunId: id })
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

    rerun: (onlyFailed) =>
      write(
        (where, runId) => window.api.github.rerunWorkflowRun(where.host, where.owner, where.repo, runId, onlyFailed),
        onlyFailed ? getT().actions.rerunFailedStarted : getT().actions.rerunStarted
      ),

    cancel: () => write((where, runId) => window.api.github.cancelWorkflowRun(where.host, where.owner, where.repo, runId), getT().actions.cancelRequested)
  }
})
