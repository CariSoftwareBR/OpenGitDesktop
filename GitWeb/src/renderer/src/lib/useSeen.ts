import { useEffect, useRef, useState } from 'react'

/** True from the first time the element is scrolled into view: a chart that
 *  animates off screen has finished by the time anyone gets to it. */
export function useSeen<T extends HTMLElement>(): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || seen) return
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && setSeen(true), { rootMargin: '0px 0px -10% 0px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [seen])
  return [ref, seen]
}
