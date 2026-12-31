import { useCallback, useEffect, useRef, useState } from 'react'
import { startFrame, useRedrawOnTheme } from '../lib/canvas'
import { prefersReducedMotion } from '../lib/disintegrate'
import { useElementWidth } from '../lib/useElementWidth'
import { useSeen } from '../lib/useSeen'
import HoverTip from './HoverTip'

export interface SkylineDay {
  ts: number
  count: number
  future: boolean
}

type Point = [number, number]

/** The ground seen from above and aside: weeks run right and barely down, days run left and down. */
const WEEK_AXIS = (5 * Math.PI) / 180
const DAY_AXIS = (42 * Math.PI) / 180
const DAYS = 7
const PAD = { left: 30, right: 6, top: 12, bottom: 26 }
const TOWER = 170
/** Between buildings, as a share of a day's plot. */
const STREET = 0.09
const RISE = 800
const WEEK_DELAY = 16
const DAY_DELAY = 26

const easeOutBack = (p: number): number => 1 + 2.2 * (p - 1) ** 3 + 1.2 * (p - 1) ** 2

function inside([px, py]: Point, shape: Point[]): boolean {
  let hit = false
  for (let i = 0, j = shape.length - 1; i < shape.length; j = i++) {
    const [xi, yi] = shape[i]
    const [xj, yj] = shape[j]
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) hit = !hit
  }
  return hit
}

/**
 * A year of commits as a city: one building per day, as tall as its commits.
 * Color says the same as height, in the steps of the legend below the chart.
 */
export default function CommitSkyline({
  weeks,
  max,
  level,
  months,
  weekdays,
  label,
  describe
}: {
  weeks: SkylineDay[][]
  max: number
  level: (count: number) => number
  months: { week: number; text: string }[]
  /** One per row; empty for a row without a label. */
  weekdays: string[]
  label: string
  /** What the tooltip says of a day: its commits, its date. */
  describe: (day: SkylineDay) => [string, string]
}): JSX.Element {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>()
  const [seenRef, seen] = useSeen<HTMLCanvasElement>()
  const [active, setActive] = useState<{ week: number; day: number } | null>(null)

  const plot = Math.max(0, width - PAD.left - PAD.right) / (weeks.length * Math.cos(WEEK_AXIS) + DAYS * Math.cos(DAY_AXIS))
  const tall = useCallback((count: number): number => (count === 0 || max === 0 ? 0 : Math.max(3, (count / max) * TOWER)), [max])
  const drop = useCallback((week: number, day: number): number => plot * (week * Math.sin(WEEK_AXIS) + day * Math.sin(DAY_AXIS)), [plot])
  // Only as much sky as the buildings need: a tall one near the front takes none.
  const sky = PAD.top + Math.max(0, ...weeks.flatMap((column, week) => column.map((cell, day) => tall(cell.count) * 1.06 - drop(week, day))))
  const height = Math.ceil(sky + plot * (weeks.length * Math.sin(WEEK_AXIS) + DAYS * Math.sin(DAY_AXIS)) + PAD.bottom)

  const at = useCallback(
    (week: number, day: number, up = 0): Point => [
      PAD.left + plot * ((DAYS - day) * Math.cos(DAY_AXIS) + week * Math.cos(WEEK_AXIS)),
      sky + drop(week, day) - up
    ],
    [plot, drop, sky]
  )

  /** The four corners of a day's plot: back, right, front, left. */
  const corners = useCallback(
    (week: number, day: number, up: number): [Point, Point, Point, Point] => [
      at(week + STREET, day + STREET, up),
      at(week + 1 - STREET, day + STREET, up),
      at(week + 1 - STREET, day + 1 - STREET, up),
      at(week + STREET, day + 1 - STREET, up)
    ],
    [at]
  )

  const draw = useCallback(
    (elapsed: number) => {
      const pen = startFrame(seenRef.current, width, height)
      if (!pen) return
      const { context, token, fontFamily } = pen
      const roofs = [token('--color-coal-raised'), ...[1, 2, 3, 4, 5].map((step) => token(`--viz-seq-${step}`))]
      const face = (shape: Point[], fill: string | CanvasGradient): void => {
        context.beginPath()
        shape.forEach(([x, y], i) => (i === 0 ? context.moveTo(x, y) : context.lineTo(x, y)))
        context.closePath()
        context.fillStyle = fill
        context.fill()
      }
      const ground = token('--color-obsidian-panel')

      // Back to front: the day after and the week after both stand nearer.
      weeks.forEach((column, week) =>
        column.forEach((cell, day) => {
          if (cell.future) return
          const progress = Math.min(1, Math.max(0, (elapsed - week * WEEK_DELAY - day * DAY_DELAY) / RISE))
          const up = tall(cell.count) * (progress === 0 ? 0 : easeOutBack(progress))
          const isActive = active?.week === week && active.day === day
          const roof = corners(week, day, up)
          const color = roofs[progress === 0 ? 0 : level(cell.count)]
          if (up > 0) {
            const base = corners(week, day, 0)
            const walls: [Point[], number][] = [
              [[roof[3], roof[2], base[2], base[3]], 0.3],
              [[roof[1], roof[2], base[2], base[1]], 0.52]
            ]
            for (const [wall, shade] of walls) {
              face(wall, color)
              // Darker toward the street, so the roofs carry the light.
              const shadow = context.createLinearGradient(0, roof[2][1], 0, base[2][1])
              shadow.addColorStop(0, `rgb(0 0 0 / ${shade * 0.6})`)
              shadow.addColorStop(1, `rgb(0 0 0 / ${shade * 1.25})`)
              face(wall, shadow)
            }
          }
          face(roof, color)
          // Veiled, not see-through: what stands behind must not show in front.
          if (active && !isActive) {
            context.globalAlpha = 0.6
            const [back, right, front, left] = roof
            face(up > 0 ? [back, right, ...corners(week, day, 0).slice(1), left] : [back, right, front, left], ground)
            context.globalAlpha = 1
          }
          if (isActive) {
            context.strokeStyle = token('--color-primary-text')
            context.lineWidth = 1.5
            context.stroke()
          }
        })
      )

      context.fillStyle = token('--color-tertiary-text')
      context.font = `${token('--text-meta')} ${fontFamily}`
      context.textAlign = 'left'
      for (const { week, text } of months) {
        const [x, y] = at(week, DAYS)
        context.fillText(text, x, y + 17)
      }
      context.textAlign = 'right'
      weekdays.forEach((text, day) => {
        const [x, y] = at(0, day + 0.5)
        context.fillText(text, x - 7, y + 4)
      })
    },
    [active, at, corners, height, level, months, seenRef, tall, weekdays, weeks, width]
  )

  // The city rises once, when it is first on screen; after that it is only redrawn.
  const drawRef = useRef(draw)
  const elapsedRef = useRef(0)
  useEffect(() => {
    drawRef.current = draw
    draw(elapsedRef.current)
  }, [draw])
  useEffect(() => {
    if (!seen) return
    const end = prefersReducedMotion() ? 0 : weeks.length * WEEK_DELAY + DAYS * DAY_DELAY + RISE
    const started = performance.now()
    let frame = requestAnimationFrame(function step(time) {
      elapsedRef.current = time - started >= end ? Infinity : Math.max(0, time - started)
      drawRef.current(elapsedRef.current)
      if (elapsedRef.current !== Infinity) frame = requestAnimationFrame(step)
    })
    return () => cancelAnimationFrame(frame)
  }, [seen, weeks.length])
  useRedrawOnTheme(useCallback(() => drawRef.current(elapsedRef.current), []))

  function pick(point: Point): void {
    for (let week = weeks.length - 1; week >= 0; week--) {
      for (let day = DAYS - 1; day >= 0; day--) {
        const cell = weeks[week][day]
        if (cell.future) continue
        const [back, right, , left] = corners(week, day, tall(cell.count))
        const [, groundRight, groundFront, groundLeft] = corners(week, day, 0)
        if (!inside(point, [back, right, groundRight, groundFront, groundLeft, left])) continue
        if (active?.week !== week || active.day !== day) setActive({ week, day })
        return
      }
    }
    if (active) setActive(null)
  }

  const today = weeks.length - 1
  const lastDay = weeks[today].filter((cell) => !cell.future).length - 1
  function move(weekStep: number, dayStep: number): void {
    const from = active ?? { week: today, day: lastDay }
    const index = from.week * DAYS + from.day + weekStep * DAYS + dayStep
    if (index < 0 || index > today * DAYS + lastDay) return
    setActive({ week: Math.floor(index / DAYS), day: index % DAYS })
  }

  const day = active ? weeks[active.week][active.day] : null
  const top = active && day ? at(active.week + 0.5, active.day + 0.5, tall(day.count)) : null
  return (
    <div ref={wrapRef} className="relative">
      {/* Explorable chart, like the activity one: the arrows walk the days. */}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <canvas
        ref={seenRef}
        role="img"
        aria-label={label}
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        className="block w-full outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-command-blue/50"
        style={{ height }}
        onPointerMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect()
          pick([e.clientX - box.left, e.clientY - box.top])
        }}
        onPointerLeave={() => setActive(null)}
        onBlur={() => setActive(null)}
        onKeyDown={(e) => {
          const step = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[e.key]
          if (!step) return
          e.preventDefault()
          move(...step)
        }}
      />
      {day && top && (
        <HoverTip x={top[0]} y={top[1]}>
          <p className="font-semibold tabular-nums text-primary-text">{describe(day)[0]}</p>
          <p className="text-tertiary-text">{describe(day)[1]}</p>
        </HoverTip>
      )}
    </div>
  )
}
