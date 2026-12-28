import { useId, useLayoutEffect, useRef } from 'react'
import { linePath } from '../lib/messageTimeline'

const DAY_X = 10
const MESSAGE_X = 22
/** How much of the lit line, up to the open message, shines white. */
const HEAD = 64

/**
 * The thread that runs through the list of messages, with a light on it that
 * travels to the open one. Drop it into the positioned list: it finds the
 * days (`[data-day]`) and the messages (`[data-view]`), and writes straight
 * onto its own paths, as SegmentThumb does with its pill.
 */
function MessageLine({ activeKey }: { activeKey: string }): JSX.Element {
  const ref = useRef<SVGSVGElement>(null)
  const gradient = useId()

  useLayoutEffect(() => {
    const svg = ref.current
    const list = svg?.parentElement
    if (!svg || !list) return
    // Which one it last lit; also what makes a new choice redraw it.
    svg.dataset.open = activeKey

    function draw(): void {
      if (!svg || !list) return
      const stops = [...list.querySelectorAll<HTMLElement>('[data-day], [data-view]')]
      const points = stops.map((el) => ({ x: el.dataset.view ? MESSAGE_X : DAY_X, y: el.offsetTop + el.offsetHeight / 2 }))
      const open = stops.findIndex((el) => el.hasAttribute('aria-current'))
      const [measure, ...lines] = svg.querySelectorAll('path')
      const [trail, head] = lines.slice(-2)
      measure.setAttribute('d', linePath(points.slice(0, open + 1)))
      const length = open > 0 ? measure.getTotalLength() : 0
      const shine = Math.min(HEAD, length)
      for (const line of lines) line.setAttribute('d', linePath(points))
      trail.style.strokeDasharray = `${length}px 99999px`
      head.style.strokeDasharray = `0px ${length - shine}px ${shine}px 99999px`
    }

    draw()
    const observer = new ResizeObserver(draw)
    observer.observe(list)
    return () => observer.disconnect()
  }, [activeKey])

  return (
    <svg ref={ref} className="message-line" aria-hidden>
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop className="message-line-new" />
          <stop offset="1" className="message-line-old" />
        </linearGradient>
      </defs>
      <path stroke="none" />
      <path className="message-line-halo" stroke={`url(#${gradient})`} />
      <path className="message-line-base" stroke={`url(#${gradient})`} />
      <path className="message-line-trail" stroke={`url(#${gradient})`} />
      <path className="message-line-head" />
    </svg>
  )
}

export default MessageLine
