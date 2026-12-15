/**
 * Whether `target` (absolute, or relative to `base`) stays on `base`'s scheme,
 * host and port — the only place a request's credentials may follow it.
 */
export function isSameOrigin(target: string, base: string): boolean {
  try {
    const origin = new URL(base).origin
    return origin !== 'null' && new URL(target, base).origin === origin
  } catch {
    return false
  }
}
