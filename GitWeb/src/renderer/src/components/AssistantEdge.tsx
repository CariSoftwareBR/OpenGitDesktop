import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import { countPendingGates, useAiStore, type ChatUiMessage } from '../store/aiStore'
import { useT } from '../lib/i18n'
import { prefersReducedMotion } from '../lib/disintegrate'
import { clampOrb, dropOrb, loadOrbPosition, ORB_HOME, saveOrbPosition, useOrbSpot, type Box, type OrbPosition } from '../lib/orbPosition'
import { GitinFace, useGitinLife, useGitinMood, useGitinStatus } from './Gitin'

/** How far the pointer must move before a press becomes a drag (and stops being a click). */
const DRAG_START = 4

const SPRING = 'cubic-bezier(0.32, 0.72, 0, 1)'
/** The glide after a drop: .edge-orb[data-gliding]'s transform transition in global.css. */
const GLIDE_MS = 560
const EXPO = 'cubic-bezier(0.16, 1, 0.3, 1)'

function lastReplyId(messages: ChatUiMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'assistant') return messages[i].id
  return null
}

/** The sheet as a circle the size of the orb (first frame) and grown to cover it all (second). */
function revealFrames(sheet: HTMLElement, orb: HTMLElement | null): [Keyframe, Keyframe] {
  const s = sheet.getBoundingClientRect()
  const o = orb?.getBoundingClientRect()
  if (!o) return [{ transform: `translateX(${s.width}px)` }, { transform: 'translateX(0px)' }]
  const cx = o.left + o.width / 2 - s.left
  const cy = o.top + o.height / 2 - s.top
  const r = Math.hypot(Math.max(cx, s.width - cx), Math.max(cy, s.height - cy))
  return [{ clipPath: `circle(${o.width / 2}px at ${cx}px ${cy}px)` }, { clipPath: `circle(${r}px at ${cx}px ${cy}px)` }]
}

type Measured = { area: Box; orb: Box }

/** The work area the orb moves in (its offset parent) and the orb's own size. */
function measure(orb: HTMLElement | null): Measured | null {
  const area = orb?.offsetParent
  if (!orb || !(area instanceof HTMLElement)) return null
  return { area: { width: area.clientWidth, height: area.clientHeight }, orb: { width: orb.offsetWidth, height: orb.offsetHeight } }
}

/** Where the orb is on screen now, mid-glide included: its transform is its distance from home. */
function shownPosition(orb: HTMLElement): OrbPosition {
  const { m41, m42 } = new DOMMatrixReadOnly(getComputedStyle(orb).transform)
  return { right: ORB_HOME.right - m41, bottom: ORB_HOME.bottom - m42 }
}

/** Puts the orb at `position` (home for null) straight on the element, as the style prop below also says. */
function place(orb: HTMLElement, position: OrbPosition | null): void {
  if (position) {
    orb.style.setProperty('--orb-right', `${position.right}px`)
    orb.style.setProperty('--orb-bottom', `${position.bottom}px`)
  } else {
    orb.style.removeProperty('--orb-right')
    orb.style.removeProperty('--orb-bottom')
  }
}

interface Props {
  /** The chat is open over the work (not pinned beside it). */
  open: boolean
  width: number
  label: string
  children: ReactNode
}

/**
 * Gitin in the work area while the chat is closed, and the sheet the chat opens
 * in, which grows out of it as a circle and folds back into it. Hovering does
 * nothing; a click opens it. Dragging moves it anywhere in the work area, and
 * it stays there; let go near its corner, it goes back home.
 */
export default function AssistantEdge({ open, width, label, children }: Props): JSX.Element {
  const t = useT().common
  const panelOpen = useAiStore((s) => s.panelOpen)
  const setPanelOpen = useAiStore((s) => s.setPanelOpen)
  const isBusy = useAiStore((s) => s.isBusy)
  const pending = useAiStore((s) => countPendingGates(s.messages))
  const lastReply = useAiStore((s) => lastReplyId(s.messages))
  // null: its own corner, as the stylesheet places it.
  const [position, setPosition] = useState<OrbPosition | null>(loadOrbPosition)
  const [dragging, setDragging] = useState(false)
  // Let go: it glides to where it was dropped. Otherwise (a window resize) it follows at once.
  const [gliding, setGliding] = useState(false)
  // Ends the glide on time, not on transitionend: that never comes when the transition is cut
  // short (the chat opens and hides the orb mid-glide).
  const glideTimer = useRef<number | undefined>(undefined)
  function glide(on: boolean): void {
    window.clearTimeout(glideTimer.current)
    setGliding(on)
    if (on) glideTimer.current = window.setTimeout(() => setGliding(false), GLIDE_MS)
  }
  useLayoutEffect(() => () => window.clearTimeout(glideTimer.current), [])
  const [areaWidth, setAreaWidth] = useState(0)
  const [closing, setClosing] = useState(false)
  const [shownOpen, setShownOpen] = useState(open)
  const [seenReply, setSeenReply] = useState(lastReply)
  const sheetRef = useRef<HTMLElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const orbRef = useRef<HTMLButtonElement>(null)
  // One pointer at a time. The area is measured once when it is picked up, and the orb moves on the
  // element itself while it is carried: no layout read and no render on every pointer move.
  const drag = useRef<{ pointerId: number; x: number; y: number; from: OrbPosition; last: OrbPosition; moved: boolean; measured: Measured | null } | null>(
    null
  )
  // A drag must not turn into a click when the pointer lets go.
  const swallowClick = useRef(false)

  useGitinLife()

  // Closing folds the sheet back into the orb before it goes; pinning just swaps it for the docked panel.
  if (shownOpen !== open) {
    setShownOpen(open)
    if (open) setClosing(false)
    else if (!panelOpen && !prefersReducedMotion()) setClosing(true)
  }
  // A reply counts as read once the chat has been open with it.
  if (panelOpen && seenReply !== lastReply) setSeenReply(lastReply)
  const mood = useGitinMood(!panelOpen && !isBusy && lastReply !== null && lastReply !== seenReply)
  const status = useGitinStatus(mood)

  // A smaller window (or a wider pinned chat) must not leave it outside the work area, from the first frame on.
  useLayoutEffect(() => {
    function keepInside(): void {
      const measured = measure(orbRef.current)
      if (!measured) return
      setAreaWidth(measured.area.width)
      // While carried it is where the pointer is: a new saved position would put the style prop's
      // over it mid-drag. The drop measures the area again and keeps it inside.
      if (drag.current?.moved) return
      // A resize moves it at once, even halfway through the glide after a drop (glide(false), with only stable refs and setters).
      window.clearTimeout(glideTimer.current)
      setGliding(false)
      setPosition((p) => (p ? clampOrb(p, measured.area, measured.orb) : p))
    }
    keepInside()
    const area = orbRef.current?.offsetParent
    const observer = new ResizeObserver(keepInside)
    if (area) observer.observe(area)
    return () => observer.disconnect()
  }, [])

  // With the chat pinned beside the work it is gone; under the open sheet it keeps its place.
  const gone = panelOpen && !open
  useLayoutEffect(() => {
    useOrbSpot.setState({ spot: gone ? null : (position ?? ORB_HOME) })
    return () => useOrbSpot.setState({ spot: null })
  }, [gone, position])

  useLayoutEffect(() => {
    if (!open) return
    const sheet = sheetRef.current
    if (!sheet || prefersReducedMotion()) return
    sheet.animate(revealFrames(sheet, orbRef.current), { duration: 620, easing: SPRING })
    contentRef.current?.animate([{ opacity: 0, transform: 'translateX(18px)' }, { opacity: 1, transform: 'none' }], {
      duration: 380,
      delay: 180,
      easing: EXPO,
      fill: 'backwards'
    })
  }, [open])

  useLayoutEffect(() => {
    if (!closing) return
    const sheet = sheetRef.current
    if (!sheet) {
      setClosing(false)
      return
    }
    const [shut, full] = revealFrames(sheet, orbRef.current)
    contentRef.current?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: 'ease-out', fill: 'forwards' })
    const fold = sheet.animate([full, shut], { duration: 460, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' })
    let live = true
    fold.finished.then(
      () => live && setClosing(false),
      () => undefined
    )
    return () => {
      live = false
      fold.cancel()
    }
  }, [closing])

  function onPointerDown(e: PointerEvent<HTMLButtonElement>): void {
    if (e.button !== 0 || drag.current) return
    e.currentTarget.setPointerCapture(e.pointerId)
    // From where it is seen, even halfway through a glide back home.
    const from = shownPosition(e.currentTarget)
    drag.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, from, last: from, moved: false, measured: measure(e.currentTarget) }
    // A new press starts clean, whatever an earlier one left armed.
    swallowClick.current = false
  }

  function onPointerMove(e: PointerEvent<HTMLButtonElement>): void {
    const d = drag.current
    if (!d || e.pointerId !== d.pointerId) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    if (!d.moved) {
      if (Math.hypot(dx, dy) < DRAG_START) return
      d.moved = true
      setDragging(true)
      glide(false)
    }
    const next = { right: d.from.right - dx, bottom: d.from.bottom - dy }
    d.last = d.measured ? clampOrb(next, d.measured.area, d.measured.orb) : next
    place(e.currentTarget, d.last)
  }

  /**
   * Let go (`dropped`), it stays where it is and is remembered. Cancelled by the system, or
   * the pointer lost without a release, it goes back to where it was picked up and nothing is saved.
   */
  function onPointerEnd(e: PointerEvent<HTMLButtonElement>, dropped: boolean): void {
    const d = drag.current
    if (!d || e.pointerId !== d.pointerId) return
    drag.current = null
    // pointercancel is never followed by a click to swallow.
    swallowClick.current = d.moved && dropped
    setDragging(false)
    if (!d.moved) return
    // Measured again: the window may have changed size while it was carried.
    const measured = measure(e.currentTarget) ?? d.measured
    const placed = !dropped ? position : measured ? dropOrb(d.last, measured.area, measured.orb) : d.last
    const target = placed ?? ORB_HOME
    // The element and the state say the same from here on, so the style prop below takes over cleanly.
    place(e.currentTarget, placed)
    // A glide only when it has somewhere to go: with no move, no transitionend would ever end it.
    if (target.right !== d.last.right || target.bottom !== d.last.bottom) glide(true)
    setPosition(placed)
    if (dropped) saveOrbPosition(placed)
  }

  return (
    <>
      <button
        ref={orbRef}
        type="button"
        className="edge-orb"
        data-dragging={dragging || undefined}
        data-gliding={gliding || undefined}
        // In the left half, the typing bubble goes on its right, inside the area.
        data-side={position && areaWidth > 0 && position.right > areaWidth / 2 ? 'left' : undefined}
        data-hidden={panelOpen || closing || undefined}
        tabIndex={panelOpen ? -1 : 0}
        // Hidden while the chat is open: out of the focus order and of screen readers.
        inert={panelOpen || closing || undefined}
        style={(position ? { '--orb-right': `${position.right}px`, '--orb-bottom': `${position.bottom}px` } : {}) as CSSProperties}
        aria-label={`${t.gitin.name}: ${status} · ${t.openAiChat}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => onPointerEnd(e, true)}
        onPointerCancel={(e) => onPointerEnd(e, false)}
        // After a release the drag is already over; without one (the capture taken away), it is undone.
        onLostPointerCapture={(e) => onPointerEnd(e, false)}
        onClick={() => {
          if (swallowClick.current) swallowClick.current = false
          else setPanelOpen(true)
        }}
      >
        <GitinFace mood={mood} gaze live happy={dragging} />
        {mood === 'working' && (
          <span className="gitin-typing" aria-hidden>
            <span />
            <span />
            <span />
          </span>
        )}
        {pending > 0 && <span className="edge-count">{pending}</span>}
      </button>

      {(open || closing) && (
        <aside ref={sheetRef} className="assistant-sheet" style={{ width }} aria-label={label}>
          <div ref={contentRef} className="assistant-sheet-content">
            {children}
          </div>
        </aside>
      )}
    </>
  )
}
