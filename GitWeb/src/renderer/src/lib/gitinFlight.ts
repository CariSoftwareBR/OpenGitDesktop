/**
 * Gitin's flight from the middle of the welcome screen to the chat header, when
 * the conversation starts. The face element is already in its header spot; the
 * flight runs it backwards from where the welcome face was:
 * - a crouch before take-off, then a real curve (up first, then a glide into
 *   the corner), shrinking on the way and leaning into the turn;
 * - a soft trail of light behind it;
 * - its eyes on where it is going;
 * - a little overshoot and squash on landing, a ring of light where it lands,
 *   and a glad blink.
 * Returns a function that stops it and cleans up.
 */

const DURATION = 1050
const TRAIL = [70, 140, 210, 280]

/**
 * A layer laid over `rect`, out of the page flow. Set here, not only in CSS:
 * if it ever landed in the flow it would push the whole page around.
 */
function overlay(className: string, rect: DOMRect): HTMLDivElement {
  const el = document.createElement('div')
  el.className = className
  Object.assign(el.style, {
    position: 'fixed',
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    zIndex: '60',
    borderRadius: '50%',
    pointerEvents: 'none'
  })
  document.body.appendChild(el)
  return el
}

interface Point {
  x: number
  y: number
}

function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2
}

/** A point on the quadratic curve from `a` through control `c` to `b`. */
function curve(a: Point, c: Point, b: Point, t: number): Point {
  const u = 1 - t
  return { x: u * u * a.x + 2 * u * t * c.x + t * t * b.x, y: u * u * a.y + 2 * u * t * c.y + t * t * b.y }
}

function frames(start: Point, scale: number): Keyframe[] {
  const end = { x: 0, y: 0 }
  // Lifts off mostly upward, then sweeps left and glides in level with the header.
  const control = { x: start.x * 0.96, y: start.y * 0.04 }
  const list: Keyframe[] = [
    { offset: 0, transform: `translate(${start.x}px, ${start.y}px) scale(${scale})` },
    // Crouch: a small dip and squash, gathering itself.
    { offset: 0.1, transform: `translate(${start.x}px, ${start.y + 7}px) scale(${scale * 1.06}, ${scale * 0.9})` }
  ]
  const from = 0.16
  const to = 0.84
  const steps = 14
  for (let i = 0; i <= steps; i++) {
    const t = easeInOut(i / steps)
    const p = curve(start, control, end, t)
    const s = scale + (1 - scale) * t
    // Leans into the turn mid-flight and straightens before landing.
    const lean = Math.sin(t * Math.PI) * -14
    // Stretched along the way while fast, round again at both ends.
    const stretch = 1 + Math.sin(t * Math.PI) * 0.08
    list.push({
      offset: from + ((to - from) * i) / steps,
      transform: `translate(${p.x}px, ${p.y}px) rotate(${lean}deg) scale(${s * stretch}, ${s / stretch})`
    })
  }
  // Lands a touch past the spot, squashes, settles.
  list.push({ offset: 0.9, transform: 'translate(-3px, -2px) scale(1.1, 0.9)' })
  list.push({ offset: 0.95, transform: 'translate(0px, 1px) scale(0.96, 1.04)' })
  list.push({ offset: 1, transform: 'none' })
  return list
}

export function flyGitin(face: HTMLElement, from: DOMRect): () => void {
  // Measured clean: an earlier run of this flight may still be moving it.
  face.getAnimations().forEach((a) => a.cancel())
  const end = face.getBoundingClientRect()
  const start = {
    x: from.left + from.width / 2 - (end.left + end.width / 2),
    y: from.top + from.height / 2 - (end.top + end.height / 2)
  }
  const scale = from.width / end.width
  const keyframes = frames(start, scale)
  const flight = face.animate(keyframes, { duration: DURATION, easing: 'linear' })

  // Eyes on the destination while flying.
  const orb = face.querySelector<HTMLElement>('.gitin')
  const look = (x: number, y: number): void => {
    orb?.style.setProperty('--lx', String(x))
    orb?.style.setProperty('--ly', String(y))
  }
  look(-4, -3)

  // A soft trail of light behind it, in its own layer over the page.
  const ghosts = TRAIL.map((delay, i) => {
    const ghost = overlay('gitin-trail', end)
    ghost.animate(keyframes, { duration: DURATION, delay, easing: 'linear', fill: 'both' })
    ghost.animate([{ opacity: 0.5 - i * 0.1 }, { opacity: 0.5 - i * 0.1, offset: 0.7 }, { opacity: 0 }], {
      duration: DURATION,
      delay,
      fill: 'both'
    })
    return ghost
  })

  // A ring of light where it lands.
  const ring = overlay('gitin-landing', end)
  ring.animate(
    [
      { transform: 'scale(0.8)', opacity: 0 },
      { transform: 'scale(1)', opacity: 0.9, offset: 0.15 },
      { transform: 'scale(2.6)', opacity: 0 }
    ],
    { duration: 700, delay: DURATION * 0.86, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'both' }
  )

  let gladTimer = 0
  flight.finished.then(
    () => {
      look(0, 0)
      if (!orb) return
      orb.dataset.glad = ''
      gladTimer = window.setTimeout(() => delete orb.dataset.glad, 900)
    },
    () => undefined
  )
  const layers = [...ghosts, ring]
  const removeLayers = (): void => layers.forEach((l) => l.remove())
  // Gone as soon as the last of their animations ends.
  void Promise.allSettled(layers.flatMap((l) => l.getAnimations().map((a) => a.finished))).then(removeLayers)

  return () => {
    flight.cancel()
    window.clearTimeout(gladTimer)
    removeLayers()
    look(0, 0)
    if (orb) delete orb.dataset.glad
  }
}
