import { useEffect, useRef } from 'react'

/**
 * The glass behind the row under the pointer (or with the focus), sliding from
 * one row to the next. Drop it into the positioned list: it follows the rows
 * marked `data-glass` and writes straight onto its own element, as
 * SegmentThumb does with its pill.
 */
function HoverGlass(): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const glass = ref.current
    const list = glass?.parentElement
    if (!glass || !list) return

    function hide(): void {
      if (glass) glass.style.opacity = '0'
    }

    function follow(e: Event): void {
      const row = (e.target as HTMLElement).closest<HTMLElement>('[data-glass]')
      if (!glass || !row) return hide()
      // Out of nowhere it appears in place; only between rows does it slide.
      const appearing = glass.style.opacity !== '1'
      if (appearing) glass.style.transition = 'none'
      glass.style.height = `${row.offsetHeight}px`
      glass.style.transform = `translateY(${row.offsetTop}px)`
      if (appearing) {
        void glass.offsetHeight
        glass.style.transition = ''
      }
      glass.style.opacity = '1'
    }

    list.addEventListener('pointerover', follow)
    list.addEventListener('focusin', follow)
    list.addEventListener('pointerleave', hide)
    list.addEventListener('focusout', hide)
    return () => {
      list.removeEventListener('pointerover', follow)
      list.removeEventListener('focusin', follow)
      list.removeEventListener('pointerleave', hide)
      list.removeEventListener('focusout', hide)
    }
  }, [])

  return <span ref={ref} className="hover-glass" aria-hidden />
}

export default HoverGlass
