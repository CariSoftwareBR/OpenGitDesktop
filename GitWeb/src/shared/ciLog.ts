// A GitHub Actions job log is thousands of lines; the model needs the few
// around the error. Each line starts with an ISO timestamp, steps open with
// "##[group]", and errors are marked "##[error]".

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/
// oxlint-disable-next-line no-control-regex -- the runner colors its output with escape codes
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g
/** The runner's own closing line: the error is always before it. */
const EXIT_CODE = /Process completed with exit code/

/** Whether a log line or annotation only says that a step exited with an error code. */
export function isExitCodeNotice(text: string): boolean {
  return EXIT_CODE.test(text)
}
const LINES_BEFORE = 120
/** After a real error, what follows it (a stack trace, a test's output) until the runner's own exit line. */
const LINES_AFTER = 40
const DEFAULT_MAX_CHARS = 6000
/** Enough for any job worth reading on screen; a longer log keeps its end, where it failed. */
const MAX_LOG_CHARS = 400_000

/** The log's lines without timestamps, colors or group closers; a step's group opens with "▸ ". */
function ciLogLines(log: string): string[] {
  const lines = log
    .split(/\r?\n/)
    .map((line) => line.replace(TIMESTAMP, '').replace(ANSI, '').replace(/^##\[group\]/, '▸ '))
    .filter((line) => !line.startsWith('##[endgroup]'))
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop()
  return lines
}

/** The whole log, cleaned for reading; over `maxChars`, its end. */
export function ciLogText(log: string, maxChars = MAX_LOG_CHARS): string {
  const text = ciLogLines(log).join('\n')
  return text.length > maxChars ? `…\n${text.slice(text.indexOf('\n', text.length - maxChars) + 1)}` : text
}

/**
 * The lines leading up to the job's last real error (not the runner's "exit
 * code" line), through the end of the error block, and the lines after it up
 * to the exit line. Without an error marker, the end of the log. Over
 * `maxChars`, the error line is kept with what follows it, and what led to it
 * fills the rest: keeping only the end would leave a long dump's tail and
 * the exit line.
 */
export function ciLogExcerpt(log: string, maxChars = DEFAULT_MAX_CHARS): string {
  const lines = ciLogLines(log)
  const errors = lines.flatMap((line, i) => (line.includes('##[error]') ? [i] : []))
  const real = errors.filter((i) => !isExitCodeNotice(lines[i]))
  const anchor = real.length > 0 ? real[real.length - 1] : (errors[errors.length - 1] ?? lines.length - 1)
  const start = Math.max(0, anchor - LINES_BEFORE)
  const last = errors[errors.length - 1]
  // A log the runner closed ends on its exit line; one cut short (a killed runner) keeps what came after the error.
  const end = last === undefined ? lines.length : isExitCodeNotice(lines[last]) ? last + 1 : Math.min(lines.length, last + 1 + LINES_AFTER)

  let text = lines.slice(start, end).join('\n')
  let cut = start > 0
  let cutAfter = end < lines.length && !(last !== undefined && isExitCodeNotice(lines[last]))
  if (text.length > maxChars) {
    cut = true
    text = lines.slice(anchor, end).join('\n')
    if (text.length > maxChars) {
      text = text.slice(0, maxChars)
      cutAfter = true
    }
    // Whole lines before the error, nearest first, as long as they fit.
    for (let i = anchor - 1; i >= start && text.length + lines[i].length + 1 <= maxChars; i--) text = `${lines[i]}\n${text}`
  }
  return `${cut ? '…\n' : ''}${text}${cutAfter ? '\n…' : ''}`
}
