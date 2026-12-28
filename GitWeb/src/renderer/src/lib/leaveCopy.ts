import { prefersReducedMotion } from './disintegrate'

/**
 * A dialog or a list leaves the page the moment it closes, before it could move: what
 * goes away for `ms` is a copy, which nothing can click, focus or read (.is-leaving).
 */
export function leaveCopy(element: HTMLElement, ms: number): void {
  if (prefersReducedMotion()) return
  const copy = element.cloneNode(true) as HTMLElement
  copy.inert = true
  copy.classList.add('is-leaving')
  document.body.append(copy)
  window.setTimeout(() => copy.remove(), ms)
}
