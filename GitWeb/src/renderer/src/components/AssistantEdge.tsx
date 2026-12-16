import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import { countPendingGates, useAiStore, type ChatUiMessage } from '../store/aiStore'
import { useT } from '../lib/i18n'
import { prefersReducedMotion } from '../lib/disintegrate'
import { GitinFace, useGitinLife, useGitinMood, useGitinStatus } from './Gitin'

/** Pull distance at which letting go opens the chat. */
const OPEN_PULL = 52

const SPRING = 'cubic-bezier(0.32, 0.72, 0, 1)'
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

interface Props {
  /** The chat is open over the work (not pinned beside it). */
  open: boolean
  width: number
  label: string
  children: ReactNode
}

/**
 * Gitin on the right edge of the work area while the chat is closed, and the
 * sheet the chat opens in, which grows out of it as a circle and folds back into
 * it. Hovering does nothing; a click or a pull to the left opens it.
 */
export default function AssistantEdge({ open, width, label, children }: Props): JSX.Element {
  const t = useT().common
  const panelOpen = useAiStore((s) => s.panelOpen)
  const setPanelOpen = useAiStore((s) => s.setPanelOpen)
  const isBusy = useAiStore((s) => s.isBusy)
  const pending = useAiStore((s) => countPendingGates(s.messages))
  const lastReply = useAiStore((s) => lastReplyId(s.messages))
  const [pull, setPull] = useState(0)
  const [closing, setClosing] = useState(false)
  const [shownOpen, setShownOpen] = useState(open)
  const [seenReply, setSeenReply] = useState(lastReply)
  const sheetRef = useRef<HTMLElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const orbRef = useRef<HTMLButtonElement>(null)
  const drag = useRef<{ startX: number; moved: boolean } | null>(null)
  // A pull that fell short must not turn into a click when the pointer lets go.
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
  const ready = pull >= OPEN_PULL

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
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { startX: e.clientX, moved: false }
    // A new press starts clean, whatever an earlier one left armed.
    swallowClick.current = false
  }

  function onPointerMove(e: PointerEvent<HTMLButtonElement>): void {
    if (!drag.current) return
    const distance = Math.max(0, drag.current.startX - e.clientX)
    if (distance > 3) drag.current.moved = true
    // Past the threshold the orb gives way slowly, like a rubber band.
    setPull(distance <= 80 ? distance : 80 + (distance - 80) * 0.25)
  }

  /** `click` is false on pointercancel, which is never followed by a click to swallow. */
  function onPointerEnd(click: boolean): void {
    const moved = drag.current?.moved ?? false
    drag.current = null
    swallowClick.current = moved && click
    if (moved && ready) setPanelOpen(true)
    setPull(0)
  }

  return (
    <>
      <button
        ref={orbRef}
        type="button"
        className="edge-orb"
        data-pulling={pull > 0 || undefined}
        data-ready={ready || undefined}
        data-hidden={panelOpen || closing || undefined}
        tabIndex={panelOpen ? -1 : 0}
        // Hidden while the chat is open: out of the focus order and of screen readers.
        inert={panelOpen || closing || undefined}
        style={{ '--pull': `${pull}px` } as CSSProperties}
        aria-label={`${t.gitin.name}: ${status} · ${t.openAiChat}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => onPointerEnd(true)}
        onPointerCancel={() => onPointerEnd(false)}
        onClick={() => {
          if (swallowClick.current) swallowClick.current = false
          else setPanelOpen(true)
        }}
      >
        <GitinFace mood={mood} gaze live happy={ready} />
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
