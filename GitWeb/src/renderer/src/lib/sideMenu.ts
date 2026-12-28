const STORAGE_KEY = 'sideMenuOpen'

/** Whether the repository menu shows its labels; closed (icons only) until the user opens it once. */
export function loadSideMenuOpen(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

export function saveSideMenuOpen(open: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(open))
  } catch {
    // Storage full or refused: it stays as it is for this session.
  }
}
