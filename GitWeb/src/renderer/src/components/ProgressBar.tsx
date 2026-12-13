/**
 * Determinate progress bar. `active` adds the motion of work under way (a
 * light sweeping the fill and a glowing tip); `done` turns it green.
 */
function ProgressBar({
  percent,
  label,
  active = false,
  done = false
}: {
  percent: number
  label?: string
  active?: boolean
  done?: boolean
}): JSX.Element {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)))
  return (
    <div
      className="progress-track"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      aria-label={label}
    >
      <div
        className={`progress-fill${active && !done ? ' is-active' : ''}${done ? ' is-done' : ''}`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  )
}

export default ProgressBar
