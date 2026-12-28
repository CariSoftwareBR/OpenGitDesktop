import { useEffect, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function listFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.getAttribute('aria-hidden') !== 'true' && !el.hasAttribute('disabled')
  )
}

/**
 * A dialog leaves the page the moment it closes, before it could fade: what
 * fades is a copy, which nothing can click, focus or read (.is-leaving).
 */
function fadeOut(scrim: HTMLElement): void {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const copy = scrim.cloneNode(true) as HTMLElement
  copy.inert = true
  copy.classList.add('is-leaving')
  document.body.append(copy)
  window.setTimeout(() => copy.remove(), 150)
}

/**
 * Traps Tab within `containerRef` while `active`, restores focus on cleanup.
 * Optional `initialFocusRef` overrides "first focusable" (e.g. confirm button).
 */
export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  active: boolean,
  options?: {
    onEscape?: () => void
    initialFocusRef?: RefObject<HTMLElement | null>
  }
): void {
  const { onEscape, initialFocusRef } = options ?? {}
  // Callers pass inline handlers (`onCancel={() => …}`), so the identity changes
  // on every parent render — e.g. the 8s status poll. Reading it through a ref
  // keeps the effect from re-running mid-dialog and yanking focus back to the
  // initial element.
  const onEscapeRef = useRef(onEscape)
  useLayoutEffect(() => {
    onEscapeRef.current = onEscape
  })

  // Layout, so the copy is there in the same frame the dialog is gone.
  useLayoutEffect(() => {
    const scrim = active ? containerRef.current?.closest<HTMLElement>('.bg-modal-scrim') : null
    if (!scrim) return
    return () => fadeOut(scrim)
  }, [active, containerRef])

  useEffect(() => {
    if (!active) return
    const container = containerRef.current
    if (!container) return

    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null

    const initial = initialFocusRef?.current ?? listFocusable(container)[0]
    initial?.focus()

    function onKeyDown(e: KeyboardEvent): void {
      if (e.key === 'Escape' && onEscapeRef.current) {
        e.preventDefault()
        onEscapeRef.current()
        return
      }
      if (e.key !== 'Tab' || !containerRef.current) return

      const items = listFocusable(containerRef.current)
      if (items.length === 0) {
        e.preventDefault()
        return
      }

      const first = items[0]
      const last = items[items.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      previouslyFocused?.focus()
    }
  }, [active, containerRef, initialFocusRef])
}
