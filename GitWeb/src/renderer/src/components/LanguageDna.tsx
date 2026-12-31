import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { startFrame, useRedrawOnTheme, type Pen } from '../lib/canvas'
import { prefersReducedMotion } from '../lib/disintegrate'
import { stretchWidths, throughLens } from '../lib/helix'
import { useElementWidth } from '../lib/useElementWidth'
import CountUp from './CountUp'
import HoverTip from './HoverTip'

export interface DnaItem {
  key: string
  name: string
  paths: string[]
  /** Name of a CSS variable that holds a #rrggbb color. */
  color: string
}

/** Past this many, a base stands for more than one file. */
const MAX_BASES = 900
const HEIGHT = 322
const MIDDLE = 148
/** Under the strand: how much of it each language takes. */
const RULER = HEIGHT - 8
const INSET = 40
const AMPLITUDE = 98
/** Radians per pixel along the strand, and from one backbone to the other: the grooves are uneven, as in the real one. */
const TWIST = 0.0265
const GROOVE = 2.5
/** How much depth shifts a point sideways, and how much it enlarges it. */
const YAW = 0.2
const PERSPECTIVE = 0.15
/** Radians per second: by itself, and while being looked at. */
const TURN = 0.5
const TURN_WATCHED = 0.03
/** It comes in as a thread of light that crosses the card, then opens and winds itself from one end to the other. */
const THREAD = 1900
const OPEN_AT = 1100
const OPEN_SWEEP = 1500
const UNWIND = 2600
const FORMED = OPEN_AT + OPEN_SWEEP + UNWIND
const WINDING = 3.4
/** Of the tip of the thread. */
const FADE = 90
/** From then on, a light runs along the strand now and then. */
const PULSE_EVERY = 8000
const PULSE_SWEEP = 2800
const PULSE_REACH = 70
const FRAME = 12
const LEVELS = 8
const SPRITE = 48
const DRIFTING = 54

export const filesPerBase = (files: number): number => Math.max(1, Math.ceil(files / MAX_BASES))

const mix = (color: string, share: number, other: string): string => `color-mix(in srgb, ${color} ${Math.round(share * 100)}%, ${other})`
/** A color's own transparent: the plain one is black, and shows through a gradient. */
const clear = (color: string): string => `${color}00`
const clamp = (value: number, low = 0, high = 1): number => Math.min(high, Math.max(low, value))
const easeInOut = (t: number): number => (1 - Math.cos(Math.PI * clamp(t))) / 2
const approach = (from: number, to: number, seconds: number, speed: number): number => from + (to - from) * (1 - Math.exp(-seconds * speed))
/** Scattered but the same on every frame. */
const scatter = (i: number, step: number): number => (i * step) % 1

/** How a color looks at one distance: it fades into the panel, and blurs, toward the back. */
interface Tone {
  rod: string
  mate: string
  tube: string
  edge: string
  shine: string
  ball: HTMLCanvasElement
}

/** Light, drawn once and stamped on every frame: a gradient made on the spot stalls the graphics card the first time.
 *  `lean` is how far its center is from the middle, toward the upper left. */
function sprite(paint: (light: CanvasGradient) => void, lean = 0.36): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = SPRITE
  const context = canvas.getContext('2d')
  if (context) {
    const half = SPRITE / 2
    const light = context.createRadialGradient(half * (1 - lean), half * (1 - lean), 0, half, half, half)
    paint(light)
    context.fillStyle = light
    context.fillRect(0, 0, SPRITE, SPRITE)
  }
  return canvas
}

function toneAt(color: string, panel: string, near: number): Tone {
  const far = (of: string): string => mix(of, 0.26 + 0.74 * near, panel)
  return {
    rod: far(color),
    mate: far(mix(color, 0.7, 'white')),
    tube: far(mix(color, 0.86, 'black')),
    edge: far(mix(color, 0.42, 'black')),
    shine: far(mix('white', 0.25 + 0.4 * near, color)),
    ball: sprite((light) => {
      light.addColorStop(0, far(mix('white', 0.2 + 0.72 * near, color)))
      light.addColorStop(0.3, far(mix('white', 0.3 * near, color)))
      light.addColorStop(0.45 + 0.35 * near, far(color))
      light.addColorStop(0.97, near < 0.5 ? clear(color) : far(mix(color, 0.5, 'black')))
      light.addColorStop(1, clear(color))
    })
  }
}

const glowOf = (color: string): HTMLCanvasElement =>
  sprite((light) => {
    light.addColorStop(0, color)
    light.addColorStop(1, clear(color))
  }, 0)

const sparkOf = (color: string): HTMLCanvasElement =>
  sprite((light) => {
    light.addColorStop(0, 'white')
    light.addColorStop(0.22, mix('white', 0.6, color))
    light.addColorStop(0.5, mix(color, 0.45, 'transparent'))
    light.addColorStop(1, clear(color))
  })

interface Mark {
  z: number
  draw: () => void
}

interface Tip {
  path: string
  more: number
  x: number
  y: number
}

/** The repository as a DNA strand: every file is a base, and every language a stretch of it. */
export default function LanguageDna({ items, percent, detail }: { items: DnaItem[]; percent: (share: number) => string; detail: (files: number) => string }): JSX.Element {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const [tip, setTip] = useState<Tip | null>(null)
  const [dragging, setDragging] = useState(false)
  const [begun, setBegun] = useState(false)
  const counts = useMemo(() => items.map((item) => item.paths.length), [items])
  const total = counts.reduce((sum, count) => sum + count, 0)
  const largest = Math.max(1, ...counts)
  const perBase = filesPerBase(total)

  // What moves lives here, outside React: it changes on every frame.
  const scene = useRef({
    elapsed: 0,
    phase: 0,
    speed: TURN,
    pointer: null as [number, number] | null,
    listed: null as number | null,
    drag: null as number | null,
    lens: 0,
    lensAt: 0,
    widths: [] as number[],
    lit: [] as number[],
    tones: null as Tone[][] | null,
    sparks: [] as HTMLCanvasElement[],
    glows: [] as HTMLCanvasElement[]
  })

  const draw = useCallback(
    (passed: number) => {
      const pen: Pen | null = startFrame(canvasRef.current, width, HEIGHT)
      if (!pen || items.length === 0) return
      const { context, token } = pen
      const now = scene.current
      const still = prefersReducedMotion()
      const seconds = still ? Infinity : passed / 1000
      const elapsed = still ? Infinity : now.elapsed
      const watched = now.drag === null ? now.pointer : null
      const glows = !document.documentElement.dataset.theme?.endsWith('hc')
      if (!now.tones) {
        const panel = token('--color-obsidian-panel')
        now.tones = items.map((item) => Array.from({ length: LEVELS }, (_, level) => toneAt(token(item.color), panel, level / (LEVELS - 1))))
        now.sparks = items.map((item) => sparkOf(token(item.color)))
        now.glows = items.map((item) => glowOf(token(item.color)))
      }
      const tones = now.tones

      // Where each stretch is now, and which one is being looked at.
      const edges: number[] = [INSET]
      const place = (): void => now.widths.forEach((own, i) => (edges[i + 1] = edges[i] + own))
      if (now.widths.length !== items.length) now.widths = stretchWidths(counts, width - 2 * INSET, null)
      place()
      const under = watched ? items.findIndex((_, i) => watched[0] >= edges[i] && watched[0] < edges[i + 1]) : -1
      const hot = now.listed ?? (under < 0 ? null : under)
      const goal = stretchWidths(counts, width - 2 * INSET, hot)
      now.widths = goal.map((to, i) => approach(now.widths[i], to, seconds, 7))
      place()
      items.forEach((_, i) => (now.lit[i] = approach(now.lit[i] ?? 0, hot === i ? 1 : 0, seconds, 8)))
      const anyLit = Math.max(...now.lit)
      // The closer the files are to each other, the more it takes to part them.
      const crowd = under < 0 ? 0 : clamp(1.25 - (now.widths[under] / counts[under]) * perBase * 0.2)
      now.lens = approach(now.lens, crowd, seconds, 7)
      if (under >= 0 && watched) now.lensAt = now.lens < 0.05 ? watched[0] : approach(now.lensAt, watched[0], seconds, 22)

      /** The light of a stretch, met halfway with its neighbour's where they join. */
      const lightAt = (i: number, x: number): number => {
        const own = now.lit[i]
        const toLeft = i > 0 ? clamp((x - edges[i]) / 26) : 1
        const toRight = i < items.length - 1 ? clamp((edges[i + 1] - x) / 26) : 1
        const beside = toLeft < toRight ? now.lit[i - 1] : (now.lit[i + 1] ?? own)
        return own + (beside - own) * 0.5 * (1 - Math.min(toLeft, toRight))
      }
      const tip = INSET + easeInOut(elapsed / THREAD) * (width - 2 * INSET + FADE)
      const shownAt = (x: number): number => clamp((tip - x) / FADE)
      const openAt = (x: number): number => easeInOut((elapsed - OPEN_AT - ((x - INSET) / (width - 2 * INSET)) * OPEN_SWEEP) / UNWIND)
      const spot = (x: number, light: number, strand: number): { x: number; y: number; z: number } => {
        const open = openAt(x)
        const angle = x * TWIST + now.phase + strand * GROOVE - (1 - open) * WINDING
        const z = Math.cos(angle)
        const reach = AMPLITUDE * open * (1 + 0.1 * light - 0.12 * (anyLit - light))
        const sway = still ? 0 : Math.sin(x * 0.006 + elapsed / 2100) * 11
        return { x: throughLens(x, now.lensAt, now.lens) + z * reach * YAW * (1 - 0.5 * now.lens), y: MIDDLE + sway + Math.sin(angle) * reach * (1 + PERSPECTIVE * z), z }
      }
      const toneOf = (i: number, z: number): Tone => tones[i][Math.round(((z + 1) / 2) * (LEVELS - 1))]
      const presence = (light: number): number => 1 - 0.76 * (anyLit - light)
      const run = ((elapsed - THREAD) % PULSE_EVERY) - (PULSE_EVERY - PULSE_SWEEP)
      const beat = still ? -Infinity : elapsed < THREAD ? tip - FADE / 2 : (run / PULSE_SWEEP) * (width + PULSE_REACH)
      const pulse = (x: number): number => clamp(1 - Math.abs(x - beat) / PULSE_REACH) ** 2

      if (glows) {
        items.forEach((item, i) => {
          // A neutral color would only look like a stain.
          if (item.color === '--viz-other') return
          const reach = now.widths[i] / 2 + INSET
          context.globalAlpha = presence(now.lit[i]) * openAt(edges[i]) * (0.17 + 0.13 * now.lit[i])
          context.drawImage(now.glows[i], (edges[i] + edges[i + 1]) / 2 - reach, 0, 2 * reach, 2 * MIDDLE)
        })
      }

      // Loose bases around the strand: small and sharp behind it, large and faint in front.
      const drift = (front: boolean): void => {
        for (let i = 0; i < DRIFTING; i++) {
          const depth = scatter(i, 0.5698)
          if (depth > 0.86 !== front) continue
          const x = ((scatter(i, 0.618) + (still ? 0 : elapsed / 90000) * (0.4 + depth)) % 1) * width
          const y = scatter(i, 0.7549) * 2 * MIDDLE + (still ? 0 : Math.sin(elapsed / 1900 + i) * 8)
          const size = front ? 9 + 26 * (depth - 0.86) * 7 : 1.2 + 2.4 * depth
          context.globalAlpha = (front ? 0.1 : 0.2 + 0.3 * depth) * easeInOut((elapsed - OPEN_AT) / UNWIND) * (1 - 0.5 * anyLit)
          context.drawImage(tones[i % items.length][front ? 2 : 4].ball, x - size, y - size, 2 * size, 2 * size)
        }
      }
      if (glows) drift(false)

      const marks: Mark[] = []
      // The two backbones, in short lengths so that each goes behind or in front on its own.
      for (let strand = 0; strand < 2; strand++) {
        let i = 0
        let from: ReturnType<typeof spot> | null = null
        for (let x = INSET; x <= width - INSET; x += 4) {
          while (i < items.length - 1 && x >= edges[i + 1]) i++
          const light = lightAt(i, x)
          const to = spot(x, light, strand)
          if (from) {
            const start = from
            const tone = toneOf(i, to.z)
            const size = 3.4 + 1.5 * to.z
            const alpha = shownAt(x) * presence(light)
            marks.push({
              z: to.z - 0.02,
              draw: () => {
                const line = (color: string, thick: number, up: number): void => {
                  context.strokeStyle = color
                  context.lineWidth = thick
                  context.beginPath()
                  context.moveTo(start.x, start.y - up)
                  context.lineTo(to.x, to.y - up)
                  context.stroke()
                }
                context.globalAlpha = alpha
                context.lineCap = 'butt'
                line(tone.edge, size + 1.6, 0)
                context.lineCap = 'round'
                line(tone.tube, size, 0)
                if (to.z > 0) line(tone.shine, size * 0.28, size * 0.2)
              }
            })
          }
          from = to
        }
      }

      // The bases: two files face each other on every rung.
      let nearest = Infinity
      let picked: { item: number; base: number; x: number; y: number; size: number } | null = null
      items.forEach((item, i) => {
        const bases = Math.ceil(item.paths.length / perBase)
        const step = now.widths[i] / Math.ceil(bases / 2)
        for (let base = 0; base < bases; base++) {
          const x = edges[i] + (Math.floor(base / 2) + 0.5) * step
          const light = lightAt(i, x)
          const strand = base % 2
          const own = spot(x, light, strand)
          const mate = spot(x, light, 1 - strand)
          const room = step * (throughLens(x + 0.5, now.lensAt, now.lens) - throughLens(x - 0.5, now.lensAt, now.lens))
          const near = (own.z + 1) / 2
          const size = clamp(room * 0.62, 2.7, 6.6) * (0.72 + 0.5 * near) * (0.4 + 0.6 * openAt(x))
          const [endX, endY] = [own.x + (mate.x - own.x) * 0.47, own.y + (mate.y - own.y) * 0.47]
          const tone = toneOf(i, own.z)
          const alpha = shownAt(x) * presence(light)
          const bright = pulse(x)
          if (watched && i === under) {
            const away = Math.hypot(own.x - watched[0], own.y - watched[1]) - 24 * near
            if (away < nearest) {
              nearest = away
              picked = { item: i, base, x: own.x, y: own.y, size }
            }
          }
          marks.push({
            z: (own.z + mate.z) / 2 - 0.05,
            draw: () => {
              context.globalAlpha = alpha * (0.5 + 0.4 * near)
              context.lineCap = 'round'
              context.lineWidth = clamp(room * 0.3, 1, 3.6)
              context.strokeStyle = strand ? tone.mate : tone.rod
              context.beginPath()
              context.moveTo(own.x, own.y)
              context.lineTo(endX, endY)
              context.stroke()
            }
          })
          marks.push({
            z: own.z,
            draw: () => {
              context.globalAlpha = alpha
              context.drawImage(tone.ball, own.x - size, own.y - size, 2 * size, 2 * size)
              if (bright > 0.02 && glows) {
                const halo = size * (2 + 2.4 * near)
                context.globalAlpha = alpha * bright * (0.35 + 0.5 * near)
                context.drawImage(now.sparks[i], own.x - halo, own.y - halo, 2 * halo, 2 * halo)
              }
            }
          })
        }
      })
      marks.sort((a, b) => a.z - b.z)
      for (const mark of marks) mark.draw()
      if (glows) drift(true)

      items.forEach((item, i) => {
        const [from, to] = [edges[i], edges[i + 1]].map((x) => throughLens(x, now.lensAt, now.lens))
        const end = from + (to - from) * easeInOut((elapsed - OPEN_AT - ((from - INSET) / width) * OPEN_SWEEP) / UNWIND)
        context.globalAlpha = presence(now.lit[i]) * shownAt(from)
        context.fillStyle = token(item.color)
        context.beginPath()
        context.roundRect(from + 1, RULER, Math.max(0, end - from - 2), 5, 2.5)
        context.fill()
      })

      context.globalAlpha = 1
      const found = picked as { item: number; base: number; x: number; y: number; size: number } | null
      if (found) {
        const size = found.size + 3
        context.drawImage(tones[found.item][LEVELS - 1].ball, found.x - size, found.y - size, 2 * size, 2 * size)
        context.strokeStyle = token('--color-primary-text')
        context.lineWidth = 2
        context.beginPath()
        context.arc(found.x, found.y, size + 3, 0, 2 * Math.PI)
        context.stroke()
        const paths = items[found.item].paths
        const first = found.base * perBase
        const next = { path: paths[first], more: Math.min(perBase, paths.length - first) - 1, x: Math.round(found.x), y: Math.round(found.y - size - 6) }
        setTip((shown) => (shown && shown.path === next.path && Math.hypot(shown.x - next.x, shown.y - next.y) < 3 ? shown : next))
      } else setTip(null)
      setHover(hot)
    },
    [counts, items, perBase, width]
  )

  const drawRef = useRef(draw)
  useEffect(() => {
    drawRef.current = draw
    scene.current.tones = null
    const frame = requestAnimationFrame(() => draw(0))
    return () => cancelAnimationFrame(frame)
  }, [draw])
  useRedrawOnTheme(
    useCallback(() => {
      scene.current.tones = null
      drawRef.current(0)
    }, [])
  )

  // It turns only while it is on screen and the window is in use.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const now = scene.current
    let frame = 0
    let last = 0
    const step = (time: number): void => {
      frame = requestAnimationFrame(step)
      if (time - last < FRAME) return
      const passed = Math.min(50, time - last)
      last = time
      const still = prefersReducedMotion()
      const atRest = now.elapsed > FORMED && !now.pointer && now.listed === null && Math.max(now.lens, ...now.lit) < 0.01
      if (atRest && (still || !document.hasFocus())) return
      now.elapsed += passed
      if (now.drag === null && !still) {
        now.speed = approach(now.speed, now.pointer || now.listed !== null ? TURN_WATCHED : TURN, passed / 1000, now.pointer ? 5 : 1.6)
        now.phase += (now.speed * passed) / 1000
      }
      drawRef.current(passed)
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        cancelAnimationFrame(frame)
        // Not before most of it can be seen: the way it comes in happens once.
        if (!entry.isIntersecting || (now.elapsed === 0 && entry.intersectionRatio < 0.6)) return
        setBegun(true)
        last = performance.now()
        frame = requestAnimationFrame(step)
      },
      { threshold: [0.1, 0.6] }
    )
    observer.observe(canvas)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [])

  function release(): void {
    scene.current.drag = null
    setDragging(false)
  }

  return (
    <div>
      <div
        ref={wrapRef}
        className={`relative touch-pan-y select-none ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          scene.current.drag = e.clientX
          setDragging(true)
        }}
        onPointerMove={(e) => {
          const now = scene.current
          const box = e.currentTarget.getBoundingClientRect()
          now.pointer = [e.clientX - box.left, e.clientY - box.top]
          if (now.drag === null) return
          const moved = e.clientX - now.drag
          now.drag = e.clientX
          now.phase += moved * 0.012
          now.speed = clamp(moved * 0.6, -9, 9)
        }}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerLeave={() => (scene.current.pointer = null)}
      >
        <canvas ref={canvasRef} className="block w-full" style={{ height: HEIGHT }} aria-hidden />
        {tip && (
          <HoverTip x={clamp(tip.x, 120, Math.max(120, width - 120))} y={tip.y}>
            <span className="block max-w-56 truncate font-semibold text-primary-text">
              {tip.path.slice(tip.path.lastIndexOf('/') + 1)}
              {tip.more > 0 && ` +${tip.more}`}
            </span>
            {tip.path.includes('/') && <span className="block max-w-56 truncate text-tertiary-text">{tip.path.slice(0, tip.path.lastIndexOf('/'))}</span>}
          </HoverTip>
        )}
      </div>
      <ul className="mt-4 flex flex-col">
        {items.map((item, i) => (
          <li
            key={item.key}
            onPointerEnter={() => (scene.current.listed = i)}
            onPointerLeave={() => (scene.current.listed = null)}
            className={`flex items-center gap-4 py-[5px] text-body transition-opacity duration-200 ${hover === null || hover === i ? '' : 'opacity-45'}`}
          >
            <span className="w-28 shrink-0 truncate text-primary-text">{item.name}</span>
            <span className="h-3 min-w-0 flex-1" aria-hidden>
              <span
                className="block h-full min-w-1 origin-left rounded-r-sm transition-transform duration-[2200ms] ease-[cubic-bezier(0.65,0,0.35,1)]"
                style={{
                  width: `${(counts[i] / largest) * 100}%`,
                  backgroundColor: `var(${item.color})`,
                  transform: begun ? undefined : 'scaleX(0)',
                  transitionDelay: `${300 + i * 90}ms`
                }}
              />
            </span>
            <span className="w-24 shrink-0 text-right text-caption tabular-nums text-secondary-text">{detail(counts[i])}</span>
            <span className="w-14 shrink-0 text-right text-[20px] font-semibold leading-none tracking-[-0.02em] tabular-nums text-primary-text">
              <CountUp value={counts[i]} format={(files) => percent(files / total)} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
