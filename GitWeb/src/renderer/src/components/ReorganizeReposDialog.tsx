import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Check, FolderOpen, FolderSync, LoaderCircle, TriangleAlert } from 'lucide-react'
import { useAppSettingsStore } from '../store/appSettingsStore'
import { useRepoStore } from '../store/repoStore'
import { rememberCloneBaseFolder } from '../lib/cloneDestination'
import { prefersReducedMotion } from '../lib/disintegrate'
import { useFocusTrap } from '../lib/useFocusTrap'
import { useT } from '../lib/i18n'
import type { ReorganizePlan, ReorganizeResult, RepoMove, RepoMoveProgress } from '../../../shared/repoOrganize'
import { sleep } from '../../../shared/sleep'

/** How long a folder shows as "moving" at least: renames take milliseconds, and a run must still read as a sequence. */
const STEP_MS = { min: 60, max: 160, total: 1800 }

type MoveState = 'idle' | 'queued' | RepoMoveProgress['state']

/** Paths in the lists read better from the chosen folder down. */
function fromRoot(path: string, root: string): string {
  return path.toLowerCase().startsWith(root.toLowerCase()) ? path.slice(root.length).replace(/^[\\/]+/, '') : path
}

function PathRow({ path, note }: { path: string; note: string }): JSX.Element {
  return (
    <li className="flex min-w-0 flex-col gap-0.5 px-3 py-2">
      <span className="truncate font-mono text-caption text-secondary-text" title={path}>
        {path}
      </span>
      <p className="text-caption text-tertiary-text">{note}</p>
    </li>
  )
}

/** One repository's trip: the old folder, a short lane, the new folder. The lane carries the state. */
function MoveRow({
  move,
  root,
  state,
  note,
  rowRef
}: {
  move: RepoMove
  root: string
  state: MoveState
  note?: string
  rowRef: (el: HTMLLIElement | null) => void
}): JSX.Element {
  const from = fromRoot(move.from, root)
  const to = fromRoot(move.to, root)
  return (
    <li ref={rowRef} className="move-row" data-state={state}>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_3.5rem_minmax(0,1fr)] items-center gap-3 font-mono text-caption">
        <span className="move-from truncate" title={from}>
          {from}
        </span>
        <span className="move-lane" aria-hidden>
          <span className="move-lane-track" />
          <span className="move-lane-fill" />
          <span className="move-lane-node is-start" />
          <span className="move-lane-node is-end" />
        </span>
        <span className="move-to truncate" title={to}>
          {to}
        </span>
      </div>
      {/* Orange for a folder that stayed, amber for one that moved but didn't check out. */}
      {note && <p className="move-note mt-1 text-caption">{note}</p>}
    </li>
  )
}

/**
 * Settings → Clone: moves the repositories already on disk to
 * <folder>/<account>/<repository>. Nothing moves until the preview is confirmed;
 * then the same list follows each folder as it goes.
 */
export default function ReorganizeReposDialog({ open, onClose }: { open: boolean; onClose: () => void }): JSX.Element | null {
  const t = useT().settings.reorganize
  const common = useT().common
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const chooseRef = useRef<HTMLButtonElement>(null)
  const rowRefs = useRef(new Map<string, HTMLLIElement>())
  const settings = useAppSettingsStore((s) => s.settings)
  const updateSettings = useAppSettingsStore((s) => s.updateSettings)
  const reorganizeRepositories = useRepoStore((s) => s.reorganizeRepositories)

  const [root, setRoot] = useState<string | null>(null)
  const [plan, setPlan] = useState<ReorganizePlan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [moving, setMoving] = useState(false)
  const [states, setStates] = useState<Record<string, RepoMoveProgress['state']>>({})
  const [current, setCurrent] = useState<string | null>(null)
  const [result, setResult] = useState<ReorganizeResult | null>(null)

  useEffect(() => {
    if (!open) return
    // oxlint-disable-next-line react/set-state-in-effect -- starts from the last clone folder each time the dialog opens
    setRoot(settings?.lastCloneBaseFolder ?? null)
    setResult(null)
    setStates({})
    // oxlint-disable-next-line react/exhaustive-deps, react/exhaustive-effect-dependencies -- open is the trigger: confirm() saves the folder to settings after a move, and that must not wipe the result on screen
  }, [open])

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- drops the previous preview while the new one loads over IPC
    setPlan(null)
    setError(null)
    if (!open || !root) return
    let stale = false
    window.api.repoOrganize
      .plan(root)
      .then((next) => {
        if (!stale) setPlan(next)
      })
      .catch((err: unknown) => {
        if (!stale) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      stale = true
    }
  }, [open, root])

  // Keeps the folder on the move in view on a long list.
  useEffect(() => {
    if (current) rowRefs.current.get(current)?.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }, [current])

  function close(): void {
    // Renames can't be called back halfway through.
    if (!moving) onClose()
  }

  useFocusTrap(panelRef, open, { onEscape: close, initialFocusRef: chooseRef })

  if (!open) return null

  async function choose(): Promise<void> {
    const picked = await window.api.dialogs.openDirectory()
    if (picked) setRoot(picked)
  }

  async function confirm(): Promise<void> {
    if (!plan) return
    setMoving(true)
    setError(null)
    setStates({})

    // Progress is played back at a readable pace: the main process is never held up,
    // only the list, and a folder still shows as moving for as long as its rename really takes.
    const step = Math.min(STEP_MS.max, Math.max(STEP_MS.min, STEP_MS.total / Math.max(1, plan.moves.length)))
    // The floor makes a long list outrun the total: once the renames are done and
    // the total has passed, what is left shows at once instead of keeping the dialog shut.
    const startedAt = performance.now()
    const pending: RepoMoveProgress[] = []
    let finished = false
    const signal: { wake: (() => void) | null } = { wake: null }
    const unsubscribe = window.api.repoOrganize.onProgress((progress) => {
      pending.push(progress)
      signal.wake?.()
    })
    const playback = (async (): Promise<void> => {
      for (;;) {
        const next = pending.shift()
        if (next) {
          setStates((prev) => ({ ...prev, [next.from]: next.state }))
          if (next.state === 'moving') {
            setCurrent(next.from)
            if (!finished || performance.now() - startedAt < STEP_MS.total) await sleep(step)
          }
          continue
        }
        if (finished) return
        await new Promise<void>((done) => (signal.wake = done))
        signal.wake = null
      }
    })()

    try {
      const outcome = await reorganizeRepositories(plan.root, plan.moves)
      finished = true
      signal.wake?.()
      await playback
      setResult(outcome)
      // New clones go to the folder that was just organized.
      if (outcome.moved.length > 0) await updateSettings(rememberCloneBaseFolder(plan.root, settings?.cloneBaseFolders ?? []))
    } catch (err) {
      finished = true
      signal.wake?.()
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      unsubscribe()
      setCurrent(null)
      setMoving(false)
    }
  }

  const base = plan?.root ?? ''
  const scanning = Boolean(root) && !plan && !error
  const canMove = Boolean(plan && plan.moves.length > 0) && !moving && !result
  const started = moving || Boolean(result)
  const total = plan?.moves.length ?? 0
  const count = (wanted: MoveState): number => Object.values(states).filter((state) => state === wanted).length
  const [movedCount, suspectCount, failedCount] = [count('moved'), count('suspect'), count('failed')]
  const processed = movedCount + suspectCount + failedCount
  // The meter's segments, side by side: checked out, moved with a problem, stayed.
  const segments = [
    { className: '', share: movedCount },
    { className: 'is-suspect', share: suspectCount },
    { className: 'is-failed', share: failedCount }
  ].map((segment, index, all) => ({
    ...segment,
    from: all.slice(0, index).reduce((sum, previous) => sum + previous.share, 0)
  }))
  const troubled = Boolean(result && (result.failed.length > 0 || result.suspect.length > 0))
  // Every failure and every problem found is one of the confirmed moves, so it shows on that move's row.
  const failures = new Map((result?.failed ?? []).map((failure) => [failure.from, failure]))
  const suspects = new Map((result?.suspect ?? []).map((suspect) => [suspect.from, suspect]))

  function rowState(move: RepoMove): MoveState {
    return states[move.from] ?? (started ? 'queued' : 'idle')
  }

  function rowNote(from: string): string | undefined {
    const suspect = suspects.get(from)
    if (suspect) {
      const problem = t.checkProblem[suspect.problem]
      return t.suspectNote(suspect.detail ? `${problem}: ${suspect.detail}` : problem)
    }
    const failure = failures.get(from)
    if (!failure) return undefined
    if (failure.reason === 'ownerFolderIsRepo' && failure.detail) return t.waitingForRepo(fromRoot(failure.detail, base))
    return failure.detail ? `${t.failure[failure.reason]}: ${failure.detail}` : t.failure[failure.reason]
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-modal-scrim p-4"
      role="presentation"
      onClick={(e) => {
        e.stopPropagation()
        if (e.target === e.currentTarget) close()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[calc(100vh-2rem)] w-full min-w-0 max-w-2xl flex-col rounded-lg border border-default-border bg-obsidian-panel p-5 shadow-floating"
      >
        <div className="flex shrink-0 items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-md border border-command-blue/30 bg-command-blue-soft text-command-blue">
            <FolderSync size={18} aria-hidden />
          </span>
          <div className="min-w-0">
            <h2 id={titleId} className="text-title font-semibold text-primary-text">
              {t.title}
            </h2>
            <p className="mt-1 text-body text-secondary-text">{t.lead}</p>
          </div>
        </div>

        <p className="mt-4 shrink-0 text-caption text-secondary-text">{t.folder}</p>
        <div className="mt-1.5 flex min-w-0 shrink-0 items-center gap-2">
          <span
            className={`min-w-0 flex-1 truncate rounded-md border border-default-border bg-midnight-base px-2.5 py-1.5 font-mono text-caption ${
              root ? 'text-primary-text' : 'text-tertiary-text'
            }`}
            title={root ?? undefined}
          >
            {root ?? t.noFolder}
          </span>
          <button ref={chooseRef} type="button" onClick={() => void choose()} disabled={started} className="btn-secondary shrink-0">
            <FolderOpen size={14} aria-hidden /> {t.chooseFolder}
          </button>
        </div>

        {plan && !plan.rootIsRepository && (
          // Above the scrolling list, so the count stays in view while the list follows the folder in transit.
          <div className="mt-4 shrink-0">
            {started ? (
              <div className="move-meter" data-phase={result ? 'done' : 'moving'} data-tone={troubled ? 'attention' : undefined}>
                <div className="flex min-w-0 items-center gap-2 text-body">
                  {result ? (
                    <span className="move-meter-mark" data-tone={troubled ? 'attention' : 'success'}>
                      {troubled ? <TriangleAlert size={12} strokeWidth={2.5} aria-hidden /> : <Check size={12} strokeWidth={3} aria-hidden />}
                    </span>
                  ) : (
                    <LoaderCircle size={14} className="shrink-0 animate-spin text-command-blue" aria-hidden />
                  )}
                  {/* The folder in transit stays on one line; the final summary wraps rather than lose its last part. */}
                  <span
                    className={`min-w-0 flex-1 font-medium text-primary-text ${result ? 'text-pretty' : 'truncate'}`}
                    role={result ? 'status' : undefined}
                  >
                    {result
                      ? [
                          t.movedSummary(result.moved.length),
                          result.suspect.length > 0 && t.suspectHeading(result.suspect.length),
                          result.failed.length > 0 && t.failedHeading(result.failed.length)
                        ]
                          .filter(Boolean)
                          .join(' · ')
                      : current
                        ? (states[current] === 'checking' ? t.checkingName : t.movingName)(fromRoot(current, base))
                        : t.moving}
                  </span>
                  <span className="shrink-0 text-caption tabular-nums text-secondary-text">{t.progress(processed, total)}</span>
                </div>
                <div
                  className="move-meter-track"
                  role="progressbar"
                  aria-label={t.moving}
                  aria-valuemin={0}
                  aria-valuemax={total}
                  aria-valuenow={processed}
                >
                  {segments.map((segment) => (
                    <span
                      key={segment.className}
                      className={`move-meter-fill ${segment.className}`}
                      style={{ '--p': total ? segment.share / total : 0, '--from': total ? segment.from / total : 0 } as CSSProperties}
                    />
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-body text-primary-text" role="status">
                {t.summary(plan.moves.length, plan.alreadyOrganized)}
              </p>
            )}
          </div>
        )}

        <div className="mt-4 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          {scanning && (
            <p className="flex items-center gap-2 text-caption text-secondary-text" role="status">
              <LoaderCircle size={14} className="animate-spin" aria-hidden /> {t.scanning}
            </p>
          )}
          {plan?.rootIsRepository && <p className="text-caption text-attention-orange">{t.rootIsRepository}</p>}
          {plan && !plan.rootIsRepository && (
            <>
              {plan.moves.length > 0 && (
                // In running order, which is by destination too, so the progress runs down the list.
                // It scrolls inside its own frame: the rows never slide up against the meter.
                <ul
                  className="min-h-28 divide-y divide-default-border overflow-y-auto rounded-md border border-default-border"
                  aria-busy={moving}
                >
                  {plan.moves.map((move) => (
                    <MoveRow
                      key={move.from}
                      move={move}
                      root={base}
                      state={rowState(move)}
                      note={rowNote(move.from)}
                      rowRef={(el) => {
                        if (el) rowRefs.current.set(move.from, el)
                        else rowRefs.current.delete(move.from)
                      }}
                    />
                  ))}
                </ul>
              )}

              {result?.recentError && <p className="text-caption text-attention-orange">{t.recentError(result.recentError)}</p>}

              {!started && plan.skipped.length > 0 && (
                <>
                  <p className="text-caption font-medium text-secondary-text">{t.skippedHeading(plan.skipped.length)}</p>
                  <ul className="divide-y divide-default-border rounded-md border border-default-border">
                    {plan.skipped.map((skip) => (
                      <PathRow key={skip.path} path={fromRoot(skip.path, base)} note={t.reason[skip.reason]} />
                    ))}
                  </ul>
                </>
              )}
              {!started && plan.moves.length > 0 && <p className="text-caption text-secondary-text">{t.safetyNote}</p>}
            </>
          )}
        </div>

        {error && <p className="mt-3 shrink-0 text-caption text-danger-red">{error}</p>}

        {/* Cancel always last, on the far right. */}
        <div className="mt-5 flex shrink-0 justify-end gap-2 border-t border-default-border pt-4">
          {result ? (
            <button type="button" onClick={close} className="btn-primary">
              {common.close}
            </button>
          ) : (
            <>
              <button type="button" disabled={!canMove} onClick={() => void confirm()} className="btn-primary">
                {moving ? (
                  <>
                    <LoaderCircle size={14} className="animate-spin" aria-hidden /> {t.moving}
                  </>
                ) : (
                  t.move(plan?.moves.length ?? 0)
                )}
              </button>
              <button type="button" disabled={moving} onClick={close} className="btn-secondary">
                {common.cancel}
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
