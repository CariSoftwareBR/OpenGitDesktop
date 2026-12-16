/**
 * Gitin's move from the middle of the welcome screen to the chat header, when
 * the conversation starts. The face element is already in its header spot; the
 * move runs it backwards from where the welcome face was. Kept quiet on purpose:
 * one smooth glide along a slight curve, shrinking as it goes, eyes on where it
 * is heading, with a faint trail of light — no bounce, no squash, no flourish.
 * Returns a function that stops it and cleans up.
 */

const DURATION = 820
/** How far behind the face its trail of light runs, in ms. */
const TRAIL_LAG = 90
/** How many points the curve is drawn with: enough to read as smooth. */
const STEPS = 24

interface Point {
  x: number
  y: number
}

/** Slow start, slow arrival, no rush in between. */
function ease(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2
}

/** The glide: a gentle bow from `start` to the header spot (0, 0). */
function frames(start: Point, scale: number): Keyframe[] {
  const control = { x: start.x * 0.7, y: start.y * 0.2 }
  return Array.from({ length: STEPS + 1 }, (_, i) => {
    const t = ease(i / STEPS)
    const u = 1 - t
    const x = u * u * start.x + 2 * u * t * control.x
    const y = u * u * start.y + 2 * u * t * control.y
    const s = scale + (1 - scale) * t
    return { offset: i / STEPS, transform: `translate(${x}px, ${y}px) scale(${s})` }
  })
}

export function flyGitin(face: HTMLElement, from: DOMRect): () => void {
  // Measured clean: an earlier run of this move may still be under way.
  face.getAnimations().forEach((a) => a.cancel())
  const end = face.getBoundingClientRect()
  const start = {
    x: from.left + from.width / 2 - (end.left + end.width / 2),
    y: from.top + from.height / 2 - (end.top + end.height / 2)
  }
  const keyframes = frames(start, from.width / end.width)
  const glide = face.animate(keyframes, { duration: DURATION, easing: 'linear' })

  // Eyes on where it is heading, then back to you once it has arrived.
  const orb = face.querySelector<HTMLElement>('.gitin')
  const look = (x: number, y: number): void => {
    orb?.style.setProperty('--lx', String(x))
    orb?.style.setProperty('--ly', String(y))
  }
  look(-2.5, -1.5)

  // A faint trail of light behind it, out of the page flow (set here, not only in
  // CSS: if it ever landed in the flow it would push the whole page around).
  const trail = document.createElement('div')
  trail.className = 'gitin-trail'
  Object.assign(trail.style, {
    position: 'fixed',
    left: `${end.left}px`,
    top: `${end.top}px`,
    width: `${end.width}px`,
    height: `${end.height}px`,
    zIndex: '60',
    borderRadius: '50%',
    pointerEvents: 'none'
  })
  // The trail lives outside the face, so it borrows the face's colour: --tone is
  // set on .gitin itself, so it is read there, not on the wrapper that moves.
  trail.style.setProperty('--tone', getComputedStyle(orb ?? face).getPropertyValue('--tone'))
  document.body.appendChild(trail)
  trail.animate(keyframes, { duration: DURATION, delay: TRAIL_LAG, easing: 'linear', fill: 'both' })
  const fade = trail.animate([{ opacity: 0.28 }, { opacity: 0.2, offset: 0.6 }, { opacity: 0 }], {
    duration: DURATION,
    delay: TRAIL_LAG,
    fill: 'both'
  })
  void fade.finished.then(
    () => trail.remove(),
    () => undefined
  )
  glide.finished.then(
    () => look(0, 0),
    () => undefined
  )

  return () => {
    glide.cancel()
    trail.remove()
    look(0, 0)
  }
}
