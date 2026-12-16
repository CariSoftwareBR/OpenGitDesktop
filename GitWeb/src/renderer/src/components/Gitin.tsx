import { useEffect, useRef, type CSSProperties } from 'react'
import { create } from 'zustand'
import { countPendingGates, useAiStore } from '../store/aiStore'
import { useRepoStore } from '../store/repoStore'
import { useAppSettingsStore } from '../store/appSettingsStore'
import { DEFAULT_APP_SETTINGS, type GitinLook } from '../../../shared/settings'
import { useT } from '../lib/i18n'
import { prefersReducedMotion } from '../lib/disintegrate'
import { gitinReaction, type GitinReaction } from '../lib/gitinReactions'

/**
 * Gitin (said "guitin") is the assistant's face: a dark glass orb with two lit
 * eyes. Friendly, warm and welcoming, it shows what the assistant is really doing:
 * - sleeping: nobody touched mouse or keyboard for a minute;
 * - idle: awake, eyes on the pointer (or the field being typed in), glancing around now and then;
 * - thinking: waiting on the model;
 * - working: running a tool;
 * - idea: a reply arrived while the chat was closed and was not read yet;
 * - pending: an approval is waiting on the user;
 * - error: the last turn failed.
 * Awake, it has a life of its own: now and then a gesture (a wink, a yawn, a
 * curious tilt, a hop, a hummed tune…), all with its eyes and body, and it reacts to you — leans in while
 * you type, nods glad when a reply lands, giggles when poked, melts at praise,
 * gets shy at a complaint, proud when a change works, grumpy when it fails,
 * down when you turn it down.
 * It talks only in its chat messages: no status text, no bubbles over the work.
 */
export type GitinMood = 'sleeping' | 'idle' | 'thinking' | 'working' | 'idea' | 'pending' | 'error'

const SLEEP_AFTER = 60_000
/** How long Gitin cheers after a commit or a push. */
const CHEER_MS = 1800
/** The confetti it throws when it cheers: where each piece lands (px), its colour, its delay (ms). */
const CONFETTI = Array.from({ length: 12 }, (_, i) => {
  const angle = (i / 12) * Math.PI * 2 + (i % 2 ? 0.18 : -0.12)
  const reach = 34 + (i % 3) * 7
  return {
    dx: Math.round(Math.cos(angle) * reach),
    dy: Math.round(Math.sin(angle) * reach - 10),
    color: ['#ffd166', '#06d6a0', '#4cc9f0', '#f78fb3', '#c3a6ff', '#ff9f43'][i % 6],
    // Thrown as it takes off, a few at a time.
    delay: 320 + (i % 4) * 30
  }
})
/** How far the eyes travel when looking around, in px at the base size. */
const LOOK_X = 4
const LOOK_Y = 3
/** The face is drawn at this size and zoomed to the size asked for. */
const BASE_SIZE = 52

/** Gitin's own gestures (CSS: .gitin[data-quirk]), each with how long it lasts in ms. */
const QUIRKS = {
  wink: 900,
  yawn: 1900,
  curious: 1700,
  scan: 2200,
  hop: 1000,
  roll: 1100,
  stretch: 1500,
  surprise: 1500,
  hum: 2600,
  nod: 900,
  pleased: 1100,
  giggle: 1300,
  proud: 1900,
  pout: 1900,
  sad: 1700,
  love: 1900,
  sorry: 2200
} as const satisfies Record<string, number> & Record<GitinReaction, number>
type Quirk = keyof typeof QUIRKS
/** What it does on its own, by mood; any other mood keeps to its own animation. */
const IDLE_QUIRKS: Partial<Record<GitinMood, Quirk[]>> = {
  idle: ['wink', 'yawn', 'curious', 'scan', 'hop', 'roll', 'stretch', 'surprise', 'hum', 'nod'],
  thinking: ['curious', 'scan']
}
/** Seconds between two gestures of its own: somewhere in this range, so it never feels scheduled. */
const QUIRK_EVERY: [number, number] = [7, 16]
/** The same while it waits for you to go on writing: livelier. */
const QUIRK_EVERY_WAITING: [number, number] = [2.5, 5]
/** The face at rest between two gestures, in ms. */
const QUIRK_REST = 260
/** Typing stopped this long (ms): it looks at you and starts playing. */
const TYPING_PAUSE = 2500
/** How far (px) a point must be for the eyes to reach the edge on that axis. */
const LOOK_REACH = 220

let measure: CanvasRenderingContext2D | null = null
/** Where the caret is on screen, near enough to look at: lines and wrapping measured with the field's font. */
function caretPoint(field: HTMLTextAreaElement | HTMLInputElement): { x: number; y: number } {
  const r = field.getBoundingClientRect()
  const cs = getComputedStyle(field)
  measure ??= document.createElement('canvas').getContext('2d')
  const padLeft = parseFloat(cs.paddingLeft) || 0
  const padTop = parseFloat(cs.paddingTop) || 0
  const inner = Math.max(1, field.clientWidth - padLeft - (parseFloat(cs.paddingRight) || 0))
  const lineHeight = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 14) * 1.4
  if (!measure) return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  measure.font = cs.font
  const lines = field.value.slice(0, field.selectionStart ?? field.value.length).split('\n')
  let row = 0
  for (const line of lines.slice(0, -1)) row += Math.max(1, Math.ceil(measure.measureText(line).width / inner))
  const width = measure.measureText(lines.at(-1) ?? '').width
  row += Math.floor(width / inner)
  return {
    x: Math.min(r.right, r.left + padLeft + (width % inner) - field.scrollLeft),
    y: Math.min(r.bottom, Math.max(r.top, r.top + padTop + (row + 0.5) * lineHeight - field.scrollTop))
  }
}

interface GitinLife {
  asleep: boolean
  /** Just woke up: the eyes spring open. */
  waking: boolean
  /** A commit or a push just landed. */
  cheering: boolean
}

export const useGitin = create<GitinLife>(() => ({ asleep: false, waking: false, cheering: false }))

/**
 * Gitin's life outside any one face: dozing off when nothing happens, waking up
 * glad, cheering a commit or a push on the branch being worked on. Mount once.
 */
export function useGitinLife(): void {
  // The branch being worked on and how many commits it has to push: one more is
  // a commit just made, back to none is a push just done.
  const branchKey = useRepoStore((s) => (s.currentRepoPath && s.status?.branch ? `${s.currentRepoPath}\n${s.status.branch}` : null))
  const ahead = useRepoStore((s) => s.status?.ahead ?? 0)
  const lastAhead = useRef({ branchKey, ahead })

  useEffect(() => {
    let last = Date.now()
    let wakeTimer = 0
    function wake(): void {
      last = Date.now()
      if (!useGitin.getState().asleep) return
      useGitin.setState({ asleep: false, waking: true })
      window.clearTimeout(wakeTimer)
      wakeTimer = window.setTimeout(() => useGitin.setState({ waking: false }), 900)
    }
    const tick = window.setInterval(() => {
      if (!useGitin.getState().asleep && Date.now() - last > SLEEP_AFTER) useGitin.setState({ asleep: true })
    }, 2500)
    window.addEventListener('pointermove', wake, { passive: true })
    window.addEventListener('pointerdown', wake, { passive: true })
    window.addEventListener('keydown', wake, { passive: true })
    return () => {
      window.clearInterval(tick)
      window.clearTimeout(wakeTimer)
      window.removeEventListener('pointermove', wake)
      window.removeEventListener('pointerdown', wake)
      window.removeEventListener('keydown', wake)
    }
  }, [])

  useEffect(() => {
    const before = lastAhead.current
    lastAhead.current = { branchKey, ahead }
    if (!branchKey || before.branchKey !== branchKey) return
    const committed = ahead === before.ahead + 1
    const pushed = before.ahead > 0 && ahead === 0
    if (!committed && !pushed) return
    useGitin.setState({ cheering: true })
    const done = window.setTimeout(() => useGitin.setState({ cheering: false }), CHEER_MS)
    return () => {
      window.clearTimeout(done)
      useGitin.setState({ cheering: false })
    }
  }, [branchKey, ahead])
}

export function useGitinMood(unread = false): GitinMood {
  const pending = useAiStore((s) => countPendingGates(s.messages))
  const failed = useAiStore((s) => s.error !== null)
  const phase = useAiStore((s) => s.phase)
  const isBusy = useAiStore((s) => s.isBusy)
  const asleep = useGitin((s) => s.asleep)
  if (pending > 0) return 'pending'
  if (failed) return 'error'
  if (phase === 'executing') return 'working'
  if (isBusy) return 'thinking'
  if (unread) return 'idea'
  return asleep ? 'sleeping' : 'idle'
}

/** What Gitin is doing, in words — for screen readers only; on screen it shows on its face. */
export function useGitinStatus(mood: GitinMood): string {
  const t = useT().common.gitin.status
  const pending = useAiStore((s) => countPendingGates(s.messages))
  return mood === 'pending' ? t.pending(pending) : t[mood]
}

interface FaceProps {
  size?: number
  mood?: GitinMood
  /** Eyes follow the pointer and the field being typed in, and glance around when nothing moves. */
  gaze?: boolean
  /** Shares Gitin's life: wakes up glad, cheers commits and pushes. Off for the avatars in the history. */
  live?: boolean
  /** Happy eyes, e.g. while the orb is pulled far enough to open the chat. */
  happy?: boolean
  /** Look and colour to show instead of the ones in the settings (their previews). */
  look?: GitinLook
  color?: string | null
}

/** Gitin's face. Styles in global.css (.gitin). */
export function GitinFace({ size = BASE_SIZE, mood = 'idle', gaze = false, live = false, happy = false, look, color }: FaceProps): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)
  const savedLook = useAppSettingsStore((s) => s.settings?.gitinLook ?? DEFAULT_APP_SETTINGS.gitinLook)
  const savedColor = useAppSettingsStore((s) => s.settings?.gitinColor ?? null)
  const body = useAppSettingsStore((s) => s.settings?.gitinBodyColor ?? null)
  const tone = color === undefined ? savedColor : color
  const waking = useGitin((s) => live && s.waking)
  const cheering = useGitin((s) => live && s.cheering)
  // Read by the gesture timers, which outlive renders.
  const moodRef = useRef(mood)
  useEffect(() => {
    moodRef.current = mood
  }, [mood])

  // Gestures and reactions. They queue: each one plays to its end and the face
  // rests a moment before the next, so nothing is ever cut off mid-way.
  useEffect(() => {
    const face = ref.current
    if (!live || !face || prefersReducedMotion()) return
    let busy = false
    let queued: Quirk | null = null
    let last: Quirk | null = null
    let quirkTimer = 0
    let nextTimer = 0
    let pauseTimer = 0
    // You stopped typing: it looks at you and plays until you write again or it dozes off.
    let waiting = false

    function start(quirk: Quirk): void {
      if (!face) return
      busy = true
      last = quirk
      // The CSS reads how long the gesture lasts from here: one source for its timing.
      face.style.setProperty('--quirk-ms', `${QUIRKS[quirk]}ms`)
      face.dataset.quirk = quirk
      quirkTimer = window.setTimeout(() => {
        delete face.dataset.quirk
        quirkTimer = window.setTimeout(() => {
          busy = false
          const next = queued
          queued = null
          if (next) start(next)
        }, QUIRK_REST)
      }, QUIRKS[quirk])
    }
    /** Plays now, or right after the gesture under way; a newer request replaces an older queued one. */
    function request(quirk: Quirk): void {
      if (busy) queued = quirk
      else start(quirk)
    }
    function spontaneous(): void {
      if (moodRef.current === 'sleeping') waiting = false
      // While you type it just follows along.
      if (face?.dataset.listening !== undefined) return
      const options = (IDLE_QUIRKS[moodRef.current] ?? []).filter((q) => q !== last)
      if (!busy && !queued && options.length && document.visibilityState === 'visible')
        request(options[Math.floor(Math.random() * options.length)])
    }
    function scheduleNext(): void {
      window.clearTimeout(nextTimer)
      const [min, max] = waiting ? QUIRK_EVERY_WAITING : QUIRK_EVERY
      nextTimer = window.setTimeout(
        () => {
          spontaneous()
          scheduleNext()
        },
        (min + Math.random() * (max - min)) * 1000
      )
    }
    scheduleNext()

    function onKeyDown(e: KeyboardEvent): void {
      if (!face || !(e.target as HTMLElement | null)?.matches?.('textarea, input')) return
      // Typing to it: leans in and follows along (the gaze effect tracks the caret).
      waiting = false
      face.dataset.listening = ''
      window.clearTimeout(pauseTimer)
      pauseTimer = window.setTimeout(() => {
        delete face.dataset.listening
        // Looks at you, and starts playing.
        face.style.setProperty('--lx', '0')
        face.style.setProperty('--ly', '0')
        waiting = true
        spontaneous()
        scheduleNext()
      }, TYPING_PAUSE)
    }
    // Poked: a giggle.
    function onPoke(): void {
      if (moodRef.current === 'idle' || moodRef.current === 'thinking') request('giggle')
    }
    // What just happened in the chat: praise, a complaint, a change that worked
    // or failed or was turned down; otherwise a reply landing fine gets a glad nod.
    const unsubscribe = useAiStore.subscribe((s, prev) => {
      const reaction = s.messages !== prev.messages ? gitinReaction(prev.messages, s.messages) : null
      if (reaction) request(reaction)
      else if (prev.isBusy && !s.isBusy && !s.error && countPendingGates(s.messages) === 0) request('pleased')
    })
    window.addEventListener('keydown', onKeyDown, { passive: true })
    face.addEventListener('pointerdown', onPoke)
    return () => {
      window.clearTimeout(quirkTimer)
      window.clearTimeout(nextTimer)
      window.clearTimeout(pauseTimer)
      unsubscribe()
      window.removeEventListener('keydown', onKeyDown)
      face.removeEventListener('pointerdown', onPoke)
      delete face.dataset.quirk
      delete face.dataset.listening
    }
  }, [live])

  useEffect(() => {
    const face = ref.current
    if (!gaze || !face || prefersReducedMotion()) return
    let frame = 0
    let x = 0
    let y = 0
    let still = Date.now()
    let glanceBack = 0

    function lookAt(tx: number, ty: number): void {
      if (!face) return
      const r = face.getBoundingClientRect()
      // Each axis on its own, so a caret moving along a line far below still turns the eyes.
      const reach = (d: number): number => Math.max(-1, Math.min(1, d / LOOK_REACH))
      face.style.setProperty('--lx', (reach(tx - (r.left + r.width / 2)) * LOOK_X).toFixed(2))
      face.style.setProperty('--ly', (reach(ty - (r.top + r.height / 2)) * LOOK_Y).toFixed(2))
    }
    function onPointerMove(e: PointerEvent): void {
      still = Date.now()
      x = e.clientX
      y = e.clientY
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0
          lookAt(x, y)
        })
    }
    function onKeyDown(e: KeyboardEvent): void {
      still = Date.now()
      const field = e.target as HTMLElement | null
      if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) return
      // After the key has landed in the field: follows the caret as you write.
      requestAnimationFrame(() => {
        const caret = caretPoint(field)
        lookAt(caret.x, caret.y)
      })
    }
    // Nothing to follow: a curious glance somewhere now and then, then back.
    const glance = window.setInterval(() => {
      if (!face || Date.now() - still < 5000 || Math.random() > 0.35) return
      face.style.setProperty('--lx', ((Math.random() * 2 - 1) * LOOK_X).toFixed(2))
      face.style.setProperty('--ly', ((Math.random() * 2 - 1) * LOOK_Y).toFixed(2))
      window.clearTimeout(glanceBack)
      glanceBack = window.setTimeout(() => {
        face.style.setProperty('--lx', '0')
        face.style.setProperty('--ly', '0')
      }, 1100)
    }, 2500)
    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('keydown', onKeyDown, { passive: true })
    return () => {
      window.clearInterval(glance)
      window.clearTimeout(glanceBack)
      cancelAnimationFrame(frame)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [gaze])

  return (
    <span
      ref={ref}
      className="gitin"
      data-look={look ?? savedLook}
      data-body={body ? '' : undefined}
      data-mood={mood}
      data-waking={waking || undefined}
      data-happy={happy || undefined}
      data-cheering={cheering || undefined}
      style={
        {
          zoom: size / BASE_SIZE,
          // About one screen pixel of soft edge, at any size (.gitin::before).
          '--feather': `${(1.1 * BASE_SIZE) / size}px`,
          ...(tone && { '--gitin-color': tone }),
          ...(body && { '--gitin-body': body })
        } as CSSProperties
      }
      aria-hidden
    >
      <span className="gitin-aura" />
      <span className="gitin-shine" />
      <span className="gitin-eyes">
        <span className="gitin-eye" />
        <span className="gitin-eye" />
      </span>
      {/* Floating around it in some gestures: a hummed tune, a surprise, a sweat drop, pride, praise. Gitin itself has only its eyes. */}
      <span className="gitin-note">♪</span>
      <span className="gitin-alert">!</span>
      {cheering && (
        <span className="gitin-confetti">
          {CONFETTI.map((piece, i) => (
            <span
              key={i}
              style={
                {
                  '--dx': `${piece.dx}px`,
                  '--dy': `${piece.dy}px`,
                  '--c': piece.color,
                  animationDelay: `${piece.delay}ms`
                } as CSSProperties
              }
            />
          ))}
        </span>
      )}
      <span className="gitin-sweat" />
      <span className="gitin-sparkles">
        <span>✦</span>
        <span>✦</span>
        <span>✦</span>
      </span>
      <span className="gitin-hearts">
        <span>♥</span>
        <span>♥</span>
      </span>
      {mood === 'sleeping' && (
        <span className="gitin-zzz">
          <span>z</span>
          <span>z</span>
          <span>z</span>
        </span>
      )}
      {mood === 'idea' && (
        <svg className="gitin-spark" viewBox="0 0 24 24">
          <path d="M12 1.5 13.9 10.1 22.5 12 13.9 13.9 12 22.5 10.1 13.9 1.5 12 10.1 10.1Z" />
        </svg>
      )}
    </span>
  )
}
