import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clampOrb, dropOrb, loadOrbPosition, ORB_HOME, saveOrbPosition, orbInCorner } from '../src/renderer/src/lib/orbPosition'

const area = { width: 1000, height: 600 }
const orb = { width: 56, height: 56 }

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => store.set(k, v),
  removeItem: (k: string) => store.delete(k)
})

beforeEach(() => store.clear())

describe('Gitin orb position', () => {
  it('stays inside the work area, with a gap to the edges', () => {
    expect(clampOrb({ right: -40, bottom: 5000 }, area, orb)).toEqual({ right: 8, bottom: 600 - 56 - 8 })
    expect(clampOrb({ right: 400.4, bottom: 200.6 }, area, orb)).toEqual({ right: 400, bottom: 201 })
  })

  it('goes back to its corner when let go near it, and stays where it was let go otherwise', () => {
    expect(dropOrb({ right: ORB_HOME.right + 30, bottom: ORB_HOME.bottom + 30 }, area, orb)).toBeNull()
    expect(dropOrb({ right: 500, bottom: 300 }, area, orb)).toEqual({ right: 500, bottom: 300 })
  })

  it('is remembered on this computer, and forgotten once back home', () => {
    expect(loadOrbPosition()).toBeNull()
    saveOrbPosition({ right: 500, bottom: 300 })
    expect(loadOrbPosition()).toEqual({ right: 500, bottom: 300 })
    saveOrbPosition(null)
    expect(loadOrbPosition()).toBeNull()
  })

  it('ignores a saved value it cannot use', () => {
    store.set('gitinOrbPosition', '{"right":"x"}')
    expect(loadOrbPosition()).toBeNull()
    store.set('gitinOrbPosition', 'not json')
    expect(loadOrbPosition()).toBeNull()
  })
})

describe('orbInCorner', () => {
  it('asks a footer for room only while Gitin sits at its right end', () => {
    expect(orbInCorner(ORB_HOME, 196)).toBe(true)
    expect(orbInCorner({ right: 18, bottom: 240 }, 196)).toBe(false)
    // The footer grew up to it.
    expect(orbInCorner({ right: 18, bottom: 240 }, 286)).toBe(true)
    expect(orbInCorner({ right: 400, bottom: 22 }, 196)).toBe(false)
    expect(orbInCorner(null, 196)).toBe(false)
  })
})
