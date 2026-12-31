import type { MouseEvent } from 'react'

/** For a button that takes another's place on screen: a double click on that one must not press this one. */
export function singleClick(action: () => unknown): (event: MouseEvent) => void {
  return (event) => {
    if (event.detail < 2) void action()
  }
}
