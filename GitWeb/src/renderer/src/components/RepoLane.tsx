import type { RepoUpdateStatus } from '../../../shared/git'

/**
 * A repository's relation to its remote, drawn in the History graph's own
 * vocabulary: a shared trunk forks into the remote's lane (top) and the local
 * branch's lane (bottom). Commits waiting on the remote sit on the top lane
 * in Attention Orange, unpushed commits on the bottom lane in Command Blue,
 * and uncommitted work is a dashed, hollow node at the tip. In sync, the two
 * lanes never split and the trunk ends on a green node.
 *
 * Decorative twin of the status chips beside it — the numbers and words live
 * there (and in this glyph's title), so the drawing is aria-hidden.
 */

/** `from` is where the trunk starts, `gap` how far each lane sits from it, `tip` where a lane with nothing on it ends. */
const SIZES = {
  row: { w: 128, h: 40, from: 4, gap: 10, fork: 30, first: 52, step: 11, r: 3.6, stroke: 2, tip: 116 },
  card: { w: 176, h: 56, from: 4, gap: 14, fork: 38, first: 68, step: 15, r: 5, stroke: 2.6, tip: 140 },
  // Comes in from outside its pane, which clips it.
  hero: { w: 400, h: 112, from: -60, gap: 34, fork: 66, first: 136, step: 34, r: 9.5, stroke: 4.5, tip: 272 }
}
type Size = (typeof SIZES)[keyof typeof SIZES]
const MAX_DOTS = 6

const NEUTRAL = 'var(--color-tertiary-text)'
const REMOTE = 'var(--color-attention-orange)'
const LOCAL = 'var(--color-command-blue)'
const OK = 'var(--color-success-green)'
const DANGER = 'var(--color-danger-red)'

type LaneModel =
  | { kind: 'checking' }
  | { kind: 'missing' }
  | { kind: 'failed' }
  | { kind: 'local'; ahead: number; dirty: number }
  | { kind: 'remote'; behind: number; ahead: number; dirty: number }

function model(check: RepoUpdateStatus | undefined, missing: boolean): LaneModel {
  if (missing) return { kind: 'missing' }
  if (!check || check.state === 'checking') return { kind: 'checking' }
  if (check.state === 'failed') return { kind: 'failed' }
  if (check.state === 'noRemote' || check.state === 'noDefaultBranch') {
    return { kind: 'local', ahead: check.ahead, dirty: check.localChanges }
  }
  const diverged = check.state === 'diverged'
  return {
    kind: 'remote',
    behind: diverged ? check.localDefaultBehind : check.behindDefault,
    ahead: diverged ? check.localDefaultAhead : check.ahead,
    dirty: check.localChanges
  }
}

function signature(m: LaneModel): string {
  return JSON.stringify(m)
}

function Dots({ count, y, color, delay, size }: { count: number; y: number; color: string; delay: number; size: Size }): JSX.Element {
  const shown = Math.min(count, MAX_DOTS)
  return (
    <>
      {Array.from({ length: shown }, (_, i) => {
        const overflow = i === MAX_DOTS - 1 && count > MAX_DOTS
        return (
          <circle
            key={i}
            cx={size.first + i * size.step}
            cy={y}
            r={overflow ? size.r * 0.55 : size.r}
            fill={color}
            opacity={overflow ? 0.6 : 1}
            className="lane-node"
            style={{ animationDelay: `${delay + i * 45}ms` }}
          />
        )
      })}
    </>
  )
}

function laneEnd(count: number, { first, step }: Size): number {
  return count === 0 ? first - 6 : first + (Math.min(count, MAX_DOTS) - 1) * step
}

function DirtyNode({ x, y, size: { r, stroke } }: { x: number; y: number; size: Size }): JSX.Element {
  return (
    <circle cx={x} cy={y} r={r * 1.1} fill="none" stroke={REMOTE} strokeWidth={stroke * 0.875} strokeDasharray={`${r * 0.55} ${r * 0.45}`} className="lane-node" style={{ animationDelay: '420ms' }} />
  )
}

interface LaneLabel {
  title: string
  detail: string
}

interface RepoLaneProps {
  check?: RepoUpdateStatus
  missing: boolean
  title?: string
  size?: keyof typeof SIZES
  /** What each lane is, written at its end. */
  labels?: { remote: LaneLabel; local: LaneLabel }
}

function RepoLane({ check, missing, title, size: sizeName = 'row', labels }: RepoLaneProps): JSX.Element {
  const m = model(check, missing)
  const size = SIZES[sizeName]
  const { w, h, from, gap, fork, first, r, stroke, tip } = size
  const mid = h / 2
  const top = mid - gap
  const bottom = mid + gap
  const turn = first - fork - stroke * 4
  const bend = (y: number): string => `M ${fork} ${mid} C ${fork + turn * 0.64} ${mid}, ${fork + turn * 0.36} ${y}, ${fork + turn} ${y}`
  const line = { strokeWidth: stroke, fill: 'none', strokeLinecap: 'round' } as const
  const drawn = { ...line, pathLength: 220, className: 'lane-path' }
  const trunk = <path d={`M ${from} ${mid} L ${fork} ${mid}`} stroke={NEUTRAL} opacity={0.55} {...drawn} />
  // Where each lane's label goes: past its last node.
  let remoteAt: [x: number, y: number] | null = null
  let localAt: [x: number, y: number] | null = null

  let body: JSX.Element
  if (m.kind === 'checking') {
    body = (
      <>
        {trunk}
        <path d={`${bend(top)} L ${tip} ${top}`} className="lane-scan" stroke={NEUTRAL} style={{ strokeWidth: stroke }} />
        <path d={`${bend(bottom)} L ${tip} ${bottom}`} className="lane-scan" stroke={NEUTRAL} style={{ strokeWidth: stroke }} />
        <circle cx={fork} cy={mid} r={r} fill={NEUTRAL} opacity={0.6} />
      </>
    )
  } else if (m.kind === 'missing') {
    body = <path d={`M ${from} ${mid} L ${tip} ${mid}`} stroke={NEUTRAL} {...line} strokeDasharray={`${stroke} ${stroke * 2.5}`} opacity={0.6} />
  } else if (m.kind === 'failed') {
    const x = r * 0.55
    body = (
      <>
        {trunk}
        <path d={`M ${fork} ${mid} L ${tip - r * 2.2} ${mid}`} stroke={DANGER} {...line} strokeDasharray={`${stroke * 1.5} ${stroke * 2}`} />
        <circle cx={tip} cy={mid} r={r * 1.4} fill="var(--color-danger-red-soft)" stroke={DANGER} strokeWidth={stroke * 0.875} className="lane-node" style={{ animationDelay: '300ms' }} />
        <path d={`M ${tip - x} ${mid - x} L ${tip + x} ${mid + x} M ${tip + x} ${mid - x} L ${tip - x} ${mid + x}`} stroke={DANGER} strokeWidth={stroke * 0.75} strokeLinecap="round" />
      </>
    )
  } else if (m.kind === 'remote' && m.behind === 0 && m.ahead === 0) {
    // In sync: one trunk, no fork.
    const end = m.dirty > 0 ? tip - size.step * 1.2 : tip
    localAt = [tip, mid]
    body = (
      <>
        <path d={`M ${from} ${mid} L ${end} ${mid}`} stroke={NEUTRAL} opacity={0.55} {...drawn} />
        <circle cx={fork} cy={mid} r={r * 0.85} fill={NEUTRAL} opacity={0.7} />
        <circle cx={end} cy={mid} r={r * 1.3} fill={OK} className="lane-node" style={{ animationDelay: '260ms' }} />
        {m.dirty > 0 && <DirtyNode x={tip} y={mid} size={size} />}
      </>
    )
  } else {
    const behind = m.kind === 'remote' ? m.behind : 0
    const remoteEnd = m.kind === 'remote' ? laneEnd(behind, size) : tip
    const localEnd = laneEnd(m.ahead, size)
    const dirtyAt = localEnd + size.step + 1
    remoteAt = [remoteEnd, top]
    localAt = [m.dirty > 0 ? dirtyAt : localEnd, bottom]
    body = (
      <>
        {trunk}
        {m.kind === 'remote' ? (
          <path d={`${bend(top)} L ${remoteEnd} ${top}`} stroke={behind > 0 ? REMOTE : NEUTRAL} opacity={behind > 0 ? 1 : 0.55} {...drawn} />
        ) : (
          // No remote to compare with: the remote lane is a ghost.
          <path d={`M ${fork + turn} ${top} L ${tip} ${top}`} stroke={NEUTRAL} {...line} strokeWidth={stroke * 0.75} strokeDasharray={`${stroke * 0.75} ${stroke * 2}`} opacity={0.45} />
        )}
        <path d={`${bend(bottom)} L ${localEnd} ${bottom}`} stroke={m.ahead > 0 ? LOCAL : NEUTRAL} opacity={m.ahead > 0 ? 1 : 0.55} {...drawn} />
        <circle cx={fork} cy={mid} r={r} fill={NEUTRAL} />
        <Dots count={behind} y={top} color={REMOTE} delay={200} size={size} />
        <Dots count={m.ahead} y={bottom} color={LOCAL} delay={260} size={size} />
        {m.dirty > 0 && <DirtyNode x={dirtyAt} y={bottom} size={size} />}
      </>
    )
  }

  const label = (at: [number, number] | null, text: LaneLabel | undefined): JSX.Element | null =>
    at && text ? (
      <span className="lane-label" style={{ left: at[0] + r + 12, top: at[1] }}>
        <strong>{text.title}</strong>
        {text.detail}
      </span>
    ) : null

  return (
    <span className={`relative flex items-center ${labels ? '' : 'shrink-0'}`} title={title}>
      {/* Keyed on the state, so the lanes draw themselves again only when a
          fetch actually changed what they show. */}
      <svg key={signature(m)} width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="block shrink-0 overflow-visible" aria-hidden>
        {body}
      </svg>
      {label(remoteAt, labels?.remote)}
      {label(localAt, labels?.local)}
    </span>
  )
}

/** The app's mark: a branch leaving its trunk — the gesture every lane on the bench repeats. */
export function LaneMark({ size = 44 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 44 44" aria-hidden className="block">
      <path d="M 13 37 L 13 7" stroke="var(--color-command-blue)" strokeWidth={3} strokeLinecap="round" fill="none" />
      <path d="M 13 30 C 13 21, 31 23, 31 14" stroke="var(--color-attention-orange)" strokeWidth={3} strokeLinecap="round" fill="none" />
      <circle cx={13} cy={37} r={4} fill="var(--color-command-blue)" />
      <circle cx={13} cy={7} r={4} fill="var(--color-command-blue)" />
      <circle cx={31} cy={11} r={4.5} fill="var(--color-obsidian-panel)" stroke="var(--color-attention-orange)" strokeWidth={3} />
    </svg>
  )
}

export default RepoLane
