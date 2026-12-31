import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ArrowLeft,
  Ban,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleSlash,
  CircleX,
  Clock3,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  RefreshCw,
  RotateCcw,
  Timer,
  Workflow,
  type LucideIcon
} from 'lucide-react'
import type { GitHubUser, WorkflowJob, WorkflowRun, WorkflowStep } from '../../../shared/github'
import { WORKFLOW_RUNS_PER_PAGE } from '../../../shared/github'
import type { RemoteInfo } from '../lib/github'
import type { Messages } from '../../../shared/i18n'
import { hasLog, isActive, useActionsStore } from '../store/actionsStore'
import { sessionKeyOf } from '../store/collaboratorStore'
import { usePullRequestStore } from '../store/pullRequestStore'
import { useRepoStore } from '../store/repoStore'
import { isAiConfigured, useAiStore } from '../store/aiStore'
import { useFormatters, useLocale, useT } from '../lib/i18n'
import { elapsed, relativeTime } from '../lib/relativeTime'
import { NARROW_LAYOUT_QUERY, useMediaQuery } from '../lib/useMediaQuery'
import { isExitCodeNotice } from '../../../shared/ciLog'
import Avatar from '../components/Avatar'
import { BranchChip, LoginForm } from './PullRequestsView'
import EmptyState from '../components/EmptyState'
import SegmentThumb from '../components/SegmentThumb'
import Pagination from '../components/Pagination'
import ConfirmDialog from '../components/ConfirmDialog'
import { GitinFace } from '../components/Gitin'
import { WorkflowDetail, WorkflowEditor, WorkflowList, WorkflowsNotice } from '../components/WorkflowPanes'

type ActionsMessages = Messages['actions']

const FILTERS = ['all', 'failure', 'active'] as const
const MODES = ['runs', 'workflows'] as const
/** How often a run that is still going is read again. */
const POLL_MS = 8000
const FAILED = new Set(['failure', 'timed_out', 'startup_failure'])

type StateKey = keyof ActionsMessages['state']

/** One look per state, shared by runs, jobs and steps; tones reuse the pull request states' colors. */
const LOOK: Record<StateKey, { icon: LucideIcon; tone: string; spin?: boolean }> = {
  queued: { icon: Clock3, tone: 'is-draft' },
  running: { icon: CircleDashed, tone: 'is-warning', spin: true },
  success: { icon: CircleCheck, tone: 'is-open' },
  failure: { icon: CircleX, tone: 'is-closed' },
  cancelled: { icon: CircleSlash, tone: 'is-draft' },
  skipped: { icon: CircleMinus, tone: 'is-draft' },
  attention: { icon: CircleAlert, tone: 'is-warning' }
}

function stateOf(item: { status: string; conclusion: string | null }): StateKey {
  if (item.status === 'in_progress') return 'running'
  if (isActive(item.status)) return 'queued'
  if (item.conclusion === 'success') return 'success'
  if (FAILED.has(item.conclusion ?? '')) return 'failure'
  if (item.conclusion === 'cancelled') return 'cancelled'
  if (item.conclusion === 'action_required') return 'attention'
  return 'skipped'
}

function StateIcon({ item, size = 14 }: { item: { status: string; conclusion: string | null }; size?: number }): JSX.Element {
  const t = useT().actions
  const state = stateOf(item)
  const { icon: Icon, tone, spin } = LOOK[state]
  return (
    <span className={`run-state-icon ${tone}`} title={t.state[state]}>
      <Icon size={size} className={spin ? 'animate-spin [animation-duration:2.4s]' : undefined} aria-label={t.state[state]} />
    </span>
  )
}

function StatePill({ run }: { run: WorkflowRun }): JSX.Element {
  const t = useT().actions
  const state = stateOf(run)
  const { icon: Icon, tone, spin } = LOOK[state]
  return (
    <span className={`pr-state ${tone}`}>
      <Icon size={13} className={spin ? 'animate-spin [animation-duration:2.4s]' : undefined} aria-hidden />
      {t.state[state]}
    </span>
  )
}

/** Ticks once a second while something runs, so its duration counts up on screen. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [active])
  return now
}

function eventLabel(t: ActionsMessages, event: string): string {
  return t.events[event] ?? event.replace(/_/g, ' ')
}

function RunRow({ run, selected, onSelect }: { run: WorkflowRun; selected: boolean; onSelect: () => void }): JSX.Element {
  const t = useT().actions
  const locale = useLocale()
  const fmt = useFormatters()
  const running = isActive(run.status)
  const now = useNow(running)
  return (
    <button type="button" onClick={onSelect} className={`list-row w-full items-start gap-3 px-3 py-2.5 text-left ${selected ? 'is-selected' : ''}`}>
      <span className={`pr-state-dot ${LOOK[stateOf(run)].tone}`}>
        <StateIcon item={run} size={15} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex items-start gap-2">
          <span className="line-clamp-2 min-w-0 flex-1 text-body font-medium leading-snug text-primary-text">{run.title || run.workflow}</span>
          <span className="shrink-0 pt-px text-caption tabular-nums text-tertiary-text">#{run.number}</span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-caption text-tertiary-text">
          <Workflow size={12} className="shrink-0" aria-hidden />
          <span className="truncate">{run.workflow}</span>
          <span aria-hidden>·</span>
          <span className="shrink-0">{eventLabel(t, run.event)}</span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-meta text-tertiary-text">
          {run.branch && <BranchChip name={run.branch} />}
          <time dateTime={run.createdAt} className="shrink-0" title={fmt.dateTime(run.createdAt)}>
            {relativeTime(locale, run.createdAt)}
          </time>
          <span aria-hidden>·</span>
          <span className="inline-flex shrink-0 items-center gap-1 tabular-nums" title={t.duration}>
            <Timer size={11} aria-hidden />
            {elapsed(run.startedAt, running ? null : run.updatedAt, now)}
          </span>
        </span>
      </span>
    </button>
  )
}

function StepRow({ step, now }: { step: WorkflowStep; now: number }): JSX.Element {
  return (
    <li className="flex min-w-0 items-center gap-2.5 rounded-sm px-2 py-1 text-caption">
      <StateIcon item={step} size={13} />
      <span className="w-5 shrink-0 text-right tabular-nums text-tertiary-text">{step.number}</span>
      <span className={`min-w-0 flex-1 truncate ${stateOf(step) === 'failure' ? 'font-medium text-danger-red' : 'text-primary-text'}`} title={step.name}>
        {step.name}
      </span>
      {step.startedAt && (
        <span className="shrink-0 tabular-nums text-tertiary-text">{elapsed(step.startedAt, isActive(step.status) ? null : step.completedAt, now)}</span>
      )}
    </li>
  )
}

const LOG_LINE_HEIGHT = 20

/** A job's log, virtualized: it can run to thousands of lines. Errors and step headers stand out. */
function LogViewer({ log }: { log: string }): JSX.Element {
  const t = useT().actions
  const fmt = useFormatters()
  const scrollRef = useRef<HTMLDivElement>(null)
  const lines = useMemo(() => log.split('\n'), [log])
  // The error worth reading is the last real one, not the runner's "exit code" line after it.
  const errorIndex = useMemo(() => {
    let found = -1
    lines.forEach((line, i) => {
      if (line.includes('##[error]') && (found < 0 || !isExitCodeNotice(line))) found = i
    })
    return found
  }, [lines])
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => LOG_LINE_HEIGHT,
    overscan: 40
  })
  const gutter = String(lines.length).length

  useEffect(() => {
    const target = errorIndex >= 0 ? errorIndex : lines.length - 1
    requestAnimationFrame(() => virtualizer.scrollToIndex(target, { align: 'center' }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [log])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-default-border bg-midnight-base">
      <div className="flex shrink-0 items-center gap-2 border-b border-default-border px-3 py-1.5">
        <span className="text-label uppercase tracking-wide text-tertiary-text">{t.log}</span>
        <span className="text-meta tabular-nums text-tertiary-text">{t.lines(fmt.number(lines.length))}</span>
        {errorIndex >= 0 && (
          <button
            type="button"
            onClick={() => virtualizer.scrollToIndex(errorIndex, { align: 'center' })}
            className="btn-ghost ml-auto h-6 gap-1 px-2 text-meta text-danger-red"
          >
            <CircleX size={12} aria-hidden /> {t.jumpToError}
          </button>
        )}
      </div>
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region: focusable so the keyboard can scroll it */}
      <div ref={scrollRef} role="region" className="min-h-0 flex-1 overflow-auto py-1 font-mono text-[12px]" tabIndex={0} aria-label={t.log}>
        <div className="relative w-max min-w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((row) => {
            const line = lines[row.index]
            const kind = line.includes('##[error]')
              ? 'is-error'
              : line.includes('##[warning]')
                ? 'is-warning'
                : line.startsWith('▸ ')
                  ? 'is-group'
                  : ''
            return (
              <div
                key={row.key}
                className={`ci-log-line ${kind}`}
                style={{ position: 'absolute', top: 0, left: 0, right: 0, height: LOG_LINE_HEIGHT, transform: `translateY(${row.start}px)` }}
              >
                <span className="ci-log-gutter" style={{ width: `${gutter + 2}ch` }}>
                  {row.index + 1}
                </span>
                <span className="whitespace-pre pr-4">{line.replace(/##\[(error|warning|notice|debug)\]/, '')}</span>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function JobPane({ job }: { job: WorkflowJob }): JSX.Element {
  const t = useT().actions
  const log = useActionsStore((s) => (s.logJobId === job.id ? s.log : null))
  const logLoading = useActionsStore((s) => s.logJobId === job.id && s.logLoading)
  const logError = useActionsStore((s) => (s.logJobId === job.id ? s.logError : null))
  const retryLog = useActionsStore((s) => s.retryLog)
  const running = isActive(job.status)
  const now = useNow(running)

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden p-4">
      <div className="flex shrink-0 items-center gap-2">
        <StateIcon item={job} size={16} />
        <h3 className="min-w-0 flex-1 truncate text-title font-semibold text-primary-text" title={job.name}>
          {job.name}
        </h3>
        {job.startedAt && (
          <span className="inline-flex shrink-0 items-center gap-1 text-caption tabular-nums text-tertiary-text" title={t.duration}>
            <Timer size={12} aria-hidden /> {elapsed(job.startedAt, running ? null : job.completedAt, now)}
          </span>
        )}
        {job.url && (
          <a href={job.url} target="_blank" rel="noreferrer" className="btn-ghost size-7 shrink-0 px-0" title={t.openOnGithub} aria-label={t.openOnGithub}>
            <ExternalLink size={13} aria-hidden />
          </a>
        )}
      </div>

      {job.steps.length > 0 && (
        <section className="shrink-0" aria-label={t.steps}>
          <p className="mb-1 text-label uppercase tracking-wide text-tertiary-text">{t.steps}</p>
          <ol className="max-h-[24vh] overflow-y-auto rounded-md border border-default-border bg-obsidian-panel p-1">
            {job.steps.map((step) => (
              <StepRow key={step.number} step={step} now={now} />
            ))}
          </ol>
        </section>
      )}

      {running ? (
        <p className="flex items-center gap-2 text-caption text-tertiary-text">
          <CircleDashed size={13} className="animate-spin [animation-duration:2.4s]" aria-hidden /> {t.logWaiting}
        </p>
      ) : !hasLog(job) ? (
        <p className="text-caption text-tertiary-text">{t.noLog}</p>
      ) : logLoading ? (
        <p className="flex items-center gap-2 text-caption text-tertiary-text">
          <Loader2 size={13} className="animate-spin" aria-hidden /> {t.logLoading}
        </p>
      ) : logError ? (
        <div className="flex items-start gap-3 rounded-md bg-danger-red-soft px-3 py-2 text-caption text-danger-red">
          <p className="min-w-0 flex-1">
            {t.logFailed}: {logError}
          </p>
          <button type="button" onClick={retryLog} className="btn-ghost h-7 shrink-0 px-2 text-caption">
            {t.retry}
          </button>
        </div>
      ) : log === '' ? (
        <p className="text-caption text-tertiary-text">{t.logEmpty}</p>
      ) : log !== null ? (
        <LogViewer log={log} />
      ) : null}
    </div>
  )
}

function RunDetail({ run, narrow }: { run: WorkflowRun; narrow: boolean }): JSX.Element {
  const t = useT().actions
  const locale = useLocale()
  const fmt = useFormatters()
  const jobs = useActionsStore((s) => s.jobs)
  const jobsError = useActionsStore((s) => s.jobsError)
  const selectedJobId = useActionsStore((s) => s.selectedJobId)
  const selectJob = useActionsStore((s) => s.selectJob)
  const selectRun = useActionsStore((s) => s.selectRun)
  const isSaving = useActionsStore((s) => s.isSaving)
  const rerun = useActionsStore((s) => s.rerun)
  const cancel = useActionsStore((s) => s.cancel)
  const aiSettings = useAiStore((s) => s.settings)
  const aiKey = useAiStore((s) => s.apiKey)
  const aiBusy = useAiStore((s) => s.isBusy)
  const sendMessage = useAiStore((s) => s.sendMessage)
  const setPanelOpen = useAiStore((s) => s.setPanelOpen)
  const [confirmCancel, setConfirmCancel] = useState(false)

  const running = isActive(run.status)
  const failed = stateOf(run) === 'failure'
  const now = useNow(running)
  const job = jobs?.find((j) => j.id === selectedJobId) ?? null

  function askGitin(): void {
    setPanelOpen(true)
    void sendMessage(t.askGitinPrompt(run.workflow, run.number, run.sha.slice(0, 7)))
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {narrow && (
        <button
          type="button"
          onClick={() => selectRun(null)}
          className="flex h-10 shrink-0 items-center gap-2 border-b border-default-border px-3 text-body text-secondary-text hover:bg-hover-overlay hover:text-primary-text"
        >
          <ArrowLeft size={16} aria-hidden /> {t.backToList}
        </button>
      )}

      <header className="flex shrink-0 flex-col gap-3 border-b border-default-border px-5 py-4">
        <div className="flex min-w-0 items-start gap-3">
          <StatePill run={run} />
          <h2 className="min-w-0 flex-1 text-headline font-semibold leading-tight text-primary-text [overflow-wrap:anywhere]">
            {run.title || run.workflow}
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-caption text-secondary-text">
          <span className="inline-flex items-center gap-1.5">
            <Workflow size={13} className="text-tertiary-text" aria-hidden />
            {run.workflow} <span className="tabular-nums text-tertiary-text">#{run.number}</span>
            {run.attempt > 1 && <span className="text-tertiary-text">· {t.attempt(run.attempt)}</span>}
          </span>
          {run.branch && <BranchChip name={run.branch} />}
          <span className="inline-flex items-center gap-1 font-mono text-[12px] text-tertiary-text" title={run.sha}>
            <GitCommitHorizontal size={13} aria-hidden /> {run.sha.slice(0, 7)}
          </span>
          <span className="text-tertiary-text">{eventLabel(t, run.event)}</span>
          {run.actor && (
            <span className="inline-flex items-center gap-1.5" title={t.startedBy(run.actor)}>
              <Avatar login={run.actor} size={16} /> {run.actor}
            </span>
          )}
          <time dateTime={run.startedAt} className="text-tertiary-text" title={fmt.dateTime(run.startedAt)}>
            {relativeTime(locale, run.startedAt)}
          </time>
          <span className="inline-flex items-center gap-1 tabular-nums text-tertiary-text" title={t.duration}>
            <Timer size={12} aria-hidden /> {elapsed(run.startedAt, running ? null : run.updatedAt, now)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {failed && (
            <button type="button" onClick={() => void rerun(true)} disabled={isSaving} className="btn-primary h-8 px-3 text-caption">
              <RotateCcw size={13} aria-hidden /> {t.rerunFailed}
            </button>
          )}
          {!running && (
            <button type="button" onClick={() => void rerun(false)} disabled={isSaving} className={`${failed ? 'btn-secondary' : 'btn-primary'} h-8 px-3 text-caption`}>
              <RotateCcw size={13} aria-hidden /> {t.rerunAll}
            </button>
          )}
          {running && (
            <button type="button" onClick={() => setConfirmCancel(true)} disabled={isSaving} className="btn-secondary h-8 px-3 text-caption">
              <Ban size={13} aria-hidden /> {t.cancel}
            </button>
          )}
          {failed && isAiConfigured(aiSettings, aiKey) && (
            <button type="button" onClick={askGitin} disabled={aiBusy} className="btn-ghost h-8 gap-2 px-3 text-caption">
              <GitinFace size={20} /> {t.askGitin}
            </button>
          )}
          <a href={run.url} target="_blank" rel="noreferrer" className="btn-ghost ml-auto inline-flex h-8 items-center gap-1.5 px-3 text-caption">
            <ExternalLink size={13} aria-hidden /> {t.openOnGithub}
          </a>
        </div>
      </header>

      <div className={`flex min-h-0 flex-1 overflow-hidden ${narrow ? 'flex-col' : ''}`}>
        {jobs?.length === 0 && !jobsError ? (
          <EmptyState icon={Workflow} title={t.noJobs} className="flex-1 justify-center" />
        ) : (
        <nav
          aria-label={t.jobs}
          className={`shrink-0 overflow-y-auto p-2 ${narrow ? 'max-h-40 border-b border-default-border' : 'w-64 border-r border-default-border'}`}
        >
          <p className="px-2 pb-1 pt-1 text-label uppercase tracking-wide text-tertiary-text">{t.jobs}</p>
          {jobsError ? (
            <p className="px-2 text-caption text-danger-red">
              {t.jobsFailed}: {jobsError}
            </p>
          ) : jobs === null ? (
            <p className="flex items-center gap-2 px-2 text-caption text-tertiary-text">
              <Loader2 size={13} className="animate-spin" aria-hidden />
            </p>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {jobs.map((j) => (
                <li key={j.id}>
                  <button
                    type="button"
                    onClick={() => selectJob(j.id)}
                    className={`list-row w-full gap-2 text-left text-caption ${j.id === selectedJobId ? 'is-selected' : ''}`}
                  >
                    <StateIcon item={j} size={13} />
                    <span className="min-w-0 flex-1 truncate text-primary-text" title={j.name}>
                      {j.name}
                    </span>
                    {j.startedAt && (
                      <span className="shrink-0 tabular-nums text-tertiary-text">{elapsed(j.startedAt, isActive(j.status) ? null : j.completedAt, now)}</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </nav>
        )}
        {job && <JobPane key={job.id} job={job} />}
      </div>

      <ConfirmDialog
        open={confirmCancel}
        title={t.cancelDialogTitle}
        message={t.cancelDialogMessage(run.workflow, run.number)}
        confirmLabel={t.cancelConfirm}
        cancelLabel={t.keepRunning}
        danger
        onConfirm={() => {
          setConfirmCancel(false)
          void cancel()
        }}
        onCancel={() => setConfirmCancel(false)}
      />
    </div>
  )
}

function ActionsPanel({ remote, user }: { remote: RemoteInfo; user: GitHubUser }): JSX.Element {
  const t = useT().actions
  const sessionKey = useActionsStore((s) => s.sessionKey)
  const storedRuns = useActionsStore((s) => s.runs)
  const total = useActionsStore((s) => s.total)
  const filter = useActionsStore((s) => s.filter)
  const branchOnly = useActionsStore((s) => s.branchOnly)
  const page = useActionsStore((s) => s.page)
  const isLoading = useActionsStore((s) => s.isLoading)
  const loadError = useActionsStore((s) => s.loadError)
  const selectedRunId = useActionsStore((s) => s.selectedRunId)
  const storedSelectedRun = useActionsStore((s) => s.selectedRun)
  const jobs = useActionsStore((s) => s.jobs)
  const load = useActionsStore((s) => s.load)
  const refreshJobs = useActionsStore((s) => s.refreshJobs)
  const setFilter = useActionsStore((s) => s.setFilter)
  const setBranchOnly = useActionsStore((s) => s.setBranchOnly)
  const setPage = useActionsStore((s) => s.setPage)
  const selectRun = useActionsStore((s) => s.selectRun)
  const mode = useActionsStore((s) => s.mode)
  const setMode = useActionsStore((s) => s.setMode)
  const workflows = useActionsStore((s) => s.workflows)
  const selectedWorkflowPath = useActionsStore((s) => s.selectedWorkflowPath)
  const selectWorkflow = useActionsStore((s) => s.selectWorkflow)
  const loadWorkflows = useActionsStore((s) => s.loadWorkflows)
  const branch = useRepoStore((s) => s.status?.branch ?? null)
  const narrow = useMediaQuery(NARROW_LAYOUT_QUERY)
  /** The workflow file open in the editor; `path: null` is a new one. */
  const [editing, setEditing] = useState<{ path: string | null } | null>(null)
  const dirtyRef = useRef(false)
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null)
  const setDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty
  }, [])

  /** Runs `action` now, or after confirming that the editor's unsaved changes can go. */
  function leaveEditor(action: () => void): void {
    if (editing && dirtyRef.current) {
      setPendingLeave(() => action)
      return
    }
    dirtyRef.current = false
    action()
  }

  // Another tab unmounts this view, and the editor's text with it: the same confirmation first.
  useEffect(() => {
    if (!editing) return
    useRepoStore.setState({
      leaveViewGuard: (leave) => {
        if (!dirtyRef.current) return false
        // Still unsaved until this view is really gone: leaving can fail.
        setPendingLeave(() => () => {
          dirtyRef.current = true
          leave()
        })
        return true
      }
    })
    return () => {
      // Nothing left to lose here: a guard put back later must not hold a view that is gone.
      dirtyRef.current = false
      useRepoStore.setState({ leaveViewGuard: null })
    }
  }, [editing])

  // A workflow list from before the mode was opened in this session is refreshed on mount.
  useEffect(() => {
    if (mode === 'workflows') void loadWorkflows()
  }, [mode, loadWorkflows])

  useEffect(() => {
    void load()
  }, [load])

  // Between mounting and the first load the store still holds the previous repository or account.
  const current = sessionKey === sessionKeyOf(remote, user.login)
  const runs = current ? storedRuns : []
  const selectedRun = current ? (runs.find((r) => r.id === selectedRunId) ?? storedSelectedRun) : null
  const selectedWorkflow = current ? (workflows?.find((w) => w.path === selectedWorkflowPath) ?? null) : null
  const pageCount = Math.max(1, Math.ceil(total / WORKFLOW_RUNS_PER_PAGE))

  // Runs and jobs still going are read again until they finish.
  // Only on the runs list, and one round at a time: a slow answer does not stack requests behind it.
  // The selected run counts too when it is off the page, so it is read again until it ends.
  const somethingRuns =
    mode === 'runs' &&
    (runs.some((r) => isActive(r.status)) || (selectedRun !== null && isActive(selectedRun.status)) || (jobs ?? []).some((j) => isActive(j.status)))
  const polling = useRef(false)
  useEffect(() => {
    if (!somethingRuns) return
    const id = setInterval(() => {
      if (polling.current) return
      polling.current = true
      void Promise.all([load(true), refreshJobs()]).finally(() => {
        polling.current = false
      })
    }, POLL_MS)
    return () => clearInterval(id)
  }, [somethingRuns, load, refreshJobs])

  const newWorkflow = (): void => leaveEditor(() => setEditing({ path: null }))

  // One notice at a time: in the pane when nothing is open there, in the list otherwise.
  const noticeInPane = !narrow && !selectedRun
  const runsNotice =
    runs.length > 0 ? null : loadError ? (
      <EmptyState icon={CircleX} tone="danger" title={t.loadFailedTitle} hint={loadError}>
        <button type="button" onClick={() => void load()} className="btn-secondary mt-3">
          {t.retry}
        </button>
      </EmptyState>
    ) : isLoading || !current ? (
      <p className="flex items-center justify-center gap-2 text-caption text-tertiary-text">
        <Loader2 size={14} className="animate-spin" aria-hidden /> {t.loading}
      </p>
    ) : (
      <EmptyState icon={filter === 'failure' ? CircleCheck : Workflow} tone={filter === 'failure' ? 'success' : 'neutral'} title={t.emptyTitle[filter]} hint={t.emptyHint} />
    )

  const listPane = (
    <div className={`flex h-full flex-col overflow-hidden ${narrow ? 'w-full' : 'w-[380px] shrink-0'}`}>
      <div className="flex shrink-0 flex-col gap-3 px-4 pb-3 pt-4">
        <div className="flex h-8 items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-headline font-semibold text-primary-text">
            {t.title}
            {mode === 'runs' && total > 0 && <span className="count-badge">{total}</span>}
          </h2>
          {mode === 'runs' && (
            <button type="button" onClick={() => void load()} disabled={isLoading} className="btn-ghost size-8 px-0" aria-label={t.refreshAria} title={t.refresh}>
              <RefreshCw size={14} className={isLoading ? 'animate-spin' : undefined} aria-hidden />
            </button>
          )}
        </div>
        <div className="clone-segmented w-full" role="radiogroup" aria-label={t.modeAria}>
          <SegmentThumb activeKey={mode} />
          {MODES.map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={mode === value}
              onClick={() => leaveEditor(() => {
                setEditing(null)
                setMode(value)
              })}
              className="clone-segment flex-1 justify-center gap-1.5"
            >
              {value === 'runs' ? <Workflow size={13} aria-hidden /> : <FileCode2 size={13} aria-hidden />}
              {t.modes[value]}
            </button>
          ))}
        </div>
        {mode === 'runs' && (
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="flex items-center gap-1" role="radiogroup" aria-label={t.filterAria}>
              {FILTERS.map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={filter === value}
                  onClick={() => setFilter(value)}
                  className={`run-chip ${filter === value ? 'is-on' : ''}`}
                >
                  {t.filter[value]}
                </button>
              ))}
            </div>
            {branch && (
              <button
                type="button"
                aria-pressed={branchOnly}
                onClick={() => setBranchOnly(!branchOnly)}
                title={t.branchOnlyTitle}
                className={`run-chip ml-auto min-w-0 ${branchOnly ? 'is-on' : ''}`}
              >
                <GitBranch size={12} className="shrink-0" aria-hidden />
                <span className="truncate font-mono">{t.branchOnly(branch)}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {mode === 'workflows' ? (
        <WorkflowList
          onSelect={(path) => leaveEditor(() => {
            setEditing(null)
            selectWorkflow(path)
          })}
          onNew={newWorkflow}
          showNotice={narrow || !!editing}
        />
      ) : (
      <>
      <div className="relative min-h-0 flex-1 overflow-y-auto p-2">
        <SegmentThumb activeKey={`${selectedRunId}`} vertical />
        {loadError && runs.length > 0 && <p className="mx-1 mb-2 rounded-md bg-danger-red-soft px-3 py-2 text-caption text-danger-red">{loadError}</p>}
        {runs.length > 0 ? (
          <ul className="flex flex-col gap-0.5">
            {runs.map((run) => (
              <li key={run.id}>
                <RunRow run={run} selected={run.id === selectedRunId} onSelect={() => selectRun(run.id)} />
              </li>
            ))}
          </ul>
        ) : (
          !noticeInPane && <div className="py-10">{runsNotice}</div>
        )}
      </div>
      <Pagination page={page} pageCount={pageCount} onChange={setPage} />
      </>
      )}
    </div>
  )

  const backToList = narrow && (
    <button
      type="button"
      onClick={() => leaveEditor(() => {
        setEditing(null)
        selectWorkflow(null)
      })}
      className="flex h-10 shrink-0 items-center gap-2 border-b border-default-border px-3 text-body text-secondary-text hover:bg-hover-overlay hover:text-primary-text"
    >
      <ArrowLeft size={16} aria-hidden /> {t.backToList}
    </button>
  )

  const showsDetail = mode === 'runs' ? !!selectedRun : !!(editing || selectedWorkflow)
  const detailPane =
    mode === 'workflows' ? (
      editing ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {backToList}
          <WorkflowEditor key={editing.path ?? 'new'} path={editing.path} onClose={() => leaveEditor(() => setEditing(null))} onDirtyChange={setDirty} />
        </div>
      ) : selectedWorkflow ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {backToList}
          <WorkflowDetail key={selectedWorkflow.path} entry={selectedWorkflow} onEdit={() => setEditing({ path: selectedWorkflow.path })} />
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 items-center justify-center p-6">
          {workflows?.length ? (
            <EmptyState icon={FileCode2} title={t.pickWorkflowTitle} hint={t.pickWorkflowHint} />
          ) : (
            <WorkflowsNotice onNew={newWorkflow} />
          )}
        </div>
      )
    ) : selectedRun ? (
      <RunDetail key={selectedRun.id} run={selectedRun} narrow={narrow} />
    ) : (
      <div className="flex min-w-0 flex-1 items-center justify-center p-6">
        {runsNotice ?? <EmptyState icon={Workflow} title={t.pickTitle} hint={t.pickHint} />}
      </div>
    )

  return (
    <div className="flex h-full flex-col">
      <h1 className="sr-only">{t.title}</h1>
      {/* The same slots in both layouts: crossing the width must not remount a pane and lose what was typed. */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!(narrow && showsDetail) && listPane}
        {(!narrow || showsDetail) && <div className="work-pane flex">{detailPane}</div>}
      </div>
      <ConfirmDialog
        open={pendingLeave !== null}
        title={t.discardTitle}
        message={t.discardMessage}
        confirmLabel={t.discardConfirm}
        cancelLabel={t.keepEditing}
        danger
        onConfirm={() => {
          const action = pendingLeave
          setPendingLeave(null)
          dirtyRef.current = false
          action?.()
        }}
        onCancel={() => setPendingLeave(null)}
      />
    </div>
  )
}

function ActionsView(): JSX.Element {
  const remote = usePullRequestStore((s) => s.remote)
  const user = usePullRequestStore((s) => s.user)
  const t = useT().actions

  if (!remote) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-secondary-text">
        <h1 className="sr-only">{t.title}</h1>
        <Workflow size={32} aria-hidden />
        <p>{t.noRemote}</p>
      </div>
    )
  }

  if (!user) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <h1 className="sr-only">{t.title}</h1>
        <LoginForm hint={t.loginHint} />
      </div>
    )
  }

  return <ActionsPanel key={sessionKeyOf(remote, user.login)} remote={remote} user={user} />
}

export default ActionsView
