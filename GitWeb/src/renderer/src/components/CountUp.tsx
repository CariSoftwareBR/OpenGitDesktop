import { useEffect, useRef, useState } from 'react'
import { prefersReducedMotion } from '../lib/disintegrate'
import { useSeen } from '../lib/useSeen'

const DURATION = 1100

/** A number that runs up to its value once on screen, and from the old value to a new one. */
export default function CountUp({ value, format }: { value: number; format: (n: number) => string }): JSX.Element {
  const [ref, seen] = useSeen<HTMLSpanElement>()
  const [shown, setShown] = useState(0)
  const shownRef = useRef(0)
  useEffect(() => {
    if (!seen) return
    const from = shownRef.current
    const started = performance.now()
    const duration = prefersReducedMotion() ? 0 : DURATION
    let frame = requestAnimationFrame(function step(time) {
      const progress = duration === 0 ? 1 : Math.min(1, Math.max(0, time - started) / duration)
      shownRef.current = Math.round(from + (value - from) * (1 - (1 - progress) ** 4))
      setShown(shownRef.current)
      if (progress < 1) frame = requestAnimationFrame(step)
    })
    return () => cancelAnimationFrame(frame)
  }, [value, seen])
  return (
    <span ref={ref} className="relative">
      <span aria-hidden>{format(shown)}</span>
      <span className="sr-only">{format(value)}</span>
    </span>
  )
}
