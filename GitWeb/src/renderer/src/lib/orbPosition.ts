import { create } from 'zustand'

/**
 * Where Gitin's orb sits in the work area, as its distance from the bottom-right
 * corner (the CSS right/bottom of .edge-orb). The user drags it anywhere; it is
 * kept inside the area and remembered on this computer.
 */
export interface OrbPosition {
  right: number
  bottom: number
}

/** Its own corner: the .edge-orb defaults in global.css. */
export const ORB_HOME: OrbPosition = { right: 18, bottom: 22 }
/** Gap kept between the orb and the area's edges. */
const EDGE_GAP = 8
/** Let go this close to its corner, it goes back there for good. */
const HOME_SNAP = 56
const STORAGE_KEY = 'gitinOrbPosition'

/** Where Gitin is now, for what makes room for it: null while it is not in the work area. */
export const useOrbSpot = create<{ spot: OrbPosition | null }>(() => ({ spot: null }))

/** Right edge of the work area a footer keeps free for it. */
const CORNER_WIDTH = 80

/** Whether it sits at the right end of a footer up to `height` tall, which then keeps clear of it. */
export function orbInCorner(spot: OrbPosition | null, height: number): boolean {
  return spot !== null && spot.right < CORNER_WIDTH && spot.bottom < height
}

export interface Box {
  width: number
  height: number
}

/** `position` moved inside `area`, for an orb of `orb` size. */
export function clampOrb(position: OrbPosition, area: Box, orb: Box): OrbPosition {
  const clamp = (value: number, max: number): number => Math.round(Math.min(Math.max(value, EDGE_GAP), Math.max(EDGE_GAP, max)))
  return {
    right: clamp(position.right, area.width - orb.width - EDGE_GAP),
    bottom: clamp(position.bottom, area.height - orb.height - EDGE_GAP)
  }
}

/** Where a drag that ended at `position` leaves the orb: null for its own corner. */
export function dropOrb(position: OrbPosition, area: Box, orb: Box): OrbPosition | null {
  const placed = clampOrb(position, area, orb)
  return Math.hypot(placed.right - ORB_HOME.right, placed.bottom - ORB_HOME.bottom) <= HOME_SNAP ? null : placed
}

export function loadOrbPosition(): OrbPosition | null {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<OrbPosition> | null
    return saved && Number.isFinite(saved.right) && Number.isFinite(saved.bottom) ? { right: Number(saved.right), bottom: Number(saved.bottom) } : null
  } catch {
    return null
  }
}

/** Remembers where the user left it; null forgets it (back in its corner). */
export function saveOrbPosition(position: OrbPosition | null): void {
  try {
    if (position) localStorage.setItem(STORAGE_KEY, JSON.stringify(position))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage full or refused: it stays where it is for this session, as loadOrbPosition's fallback.
  }
}
