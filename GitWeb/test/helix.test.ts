import { describe, expect, it } from 'vitest'
import { stretchWidths, throughLens } from '../src/renderer/src/lib/helix'

const counts = [377, 97, 49, 46, 15, 12, 5, 31]
const sum = (list: number[]): number => list.reduce((a, b) => a + b, 0)

describe('stretchWidths', () => {
  it('fills the width, as the counts, with a floor for the smallest', () => {
    const widths = stretchWidths(counts, 1000, null)
    expect(sum(widths)).toBeCloseTo(1000, 6)
    expect(widths[0] / widths[1]).toBeCloseTo(377 / 97, 6)
    expect(Math.min(...widths)).toBe(24)
  })

  it('opens the one being looked at, and leaves alone one that is already wide', () => {
    const widths = stretchWidths(counts, 1000, 6)
    expect(widths[6]).toBeCloseTo(360, 6)
    expect(sum(widths)).toBeCloseTo(1000, 6)
    expect(stretchWidths(counts, 1000, 0)).toEqual(stretchWidths(counts, 1000, null))
    expect(stretchWidths([4], 500, 0)).toEqual([500])
  })
})

describe('throughLens', () => {
  it('keeps the center, the rim and the order, and spreads what is near the center', () => {
    const seen = Array.from({ length: 41 }, (_, i) => throughLens(i * 10, 200, 1))
    expect(seen[20]).toBe(200)
    expect(seen[0]).toBe(0)
    expect(seen.every((x, i) => i === 0 || x > seen[i - 1])).toBe(true)
    expect(seen[21] - seen[20]).toBeGreaterThan(20)
    expect(throughLens(210, 200, 0)).toBeCloseTo(210, 6)
  })
})
