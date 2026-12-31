import type { MouseEvent } from 'react'

// Where the mouse button last went down on a dialog's scrim or inside the dialog.
let pressed: EventTarget | null = null

/**
 * Props of a dialog's scrim: a click on it closes the dialog. A selection
 * dragged out of a field also ends in a click on the scrim, and must not close
 * the dialog with what was typed: the press has to start there too.
 */
export function scrimProps(close: () => void): { onMouseDown: (e: MouseEvent) => void; onClick: (e: MouseEvent) => void } {
  return {
    onMouseDown: (e) => {
      pressed = e.target
    },
    onClick: (e) => {
      e.stopPropagation()
      if (e.target === e.currentTarget && pressed === e.currentTarget) close()
    }
  }
}
