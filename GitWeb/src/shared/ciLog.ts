// GitHub Actions job logs are cut down to the lines around the error by the
// backend (src-tauri/src/github); the UI only needs to tell this notice apart.

/** The runner's own closing line: the error is always before it. */
const EXIT_CODE = /Process completed with exit code/

/** Whether a log line or annotation only says that a step exited with an error code. */
export function isExitCodeNotice(text: string): boolean {
  return EXIT_CODE.test(text)
}

