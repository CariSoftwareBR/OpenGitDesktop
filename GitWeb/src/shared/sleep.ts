/** Resolves after ms milliseconds: a pause, in the main process or the window. */
export function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}
