import { useEffect } from 'react'

export interface Pen {
  context: CanvasRenderingContext2D
  /** A CSS variable's value where the canvas is: a canvas cannot read var(). */
  token: (name: string) => string
  fontFamily: string
}

/** Clears the canvas for a new frame, sized for the screen's pixels. Null while there is nowhere to draw. */
export function startFrame(canvas: HTMLCanvasElement | null, width: number, height: number): Pen | null {
  const context = canvas?.getContext('2d')
  if (!canvas || !context || width === 0) return null
  const ratio = window.devicePixelRatio || 1
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
  }
  context.setTransform(ratio, 0, 0, ratio, 0, 0)
  context.clearRect(0, 0, width, height)
  const style = getComputedStyle(canvas)
  return { context, token: (name) => style.getPropertyValue(name).trim(), fontFamily: style.fontFamily }
}

/** A canvas does not follow the theme by itself. `redraw` must keep its identity between renders. */
export function useRedrawOnTheme(redraw: () => void): void {
  useEffect(() => {
    const observer = new MutationObserver(redraw)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [redraw])
}
