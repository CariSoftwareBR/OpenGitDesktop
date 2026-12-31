/** Room of the smallest language, so that a single file still shows. */
const MIN_WIDTH = 24
/** Share of the strand that the language being looked at opens up to. */
const OPEN = 0.36
const LENS_REACH = 170
/** Past 1.5 the rim would fold over itself. */
const LENS_POWER = 1.15

/** Width of each stretch of the strand: as its count, above a floor. `open` is the one being looked at. */
export function stretchWidths(counts: number[], width: number, open: number | null): number[] {
  const floor = Math.min(MIN_WIDTH, width / counts.length)
  const widths: number[] = []
  let [free, left] = [width, counts.reduce((sum, count) => sum + count, 0)]
  // From the smallest up: what the floor takes comes out of the larger ones.
  for (const i of counts.map((_, i) => i).sort((a, b) => counts[a] - counts[b])) {
    widths[i] = Math.max(floor, (counts[i] / left) * free)
    free -= widths[i]
    left -= counts[i]
  }
  if (open === null || widths[open] >= OPEN * width) return widths
  const squeeze = (width * (1 - OPEN)) / (width - widths[open])
  return widths.map((own, i) => (i === open ? OPEN * width : own * squeeze))
}

/** Spreads what is around `center` and packs what is at the rim of the lens; nothing changes order. */
export function throughLens(x: number, center: number, strength: number): number {
  const away = (x - center) / LENS_REACH
  if (Math.abs(away) >= 1) return x
  return x + (x - center) * LENS_POWER * strength * (1 - away * away) ** 3
}
