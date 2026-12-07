// Renderer runs without Node's `path` module (contextIsolation, no nodeIntegration),
// so path helpers needed purely for display are reimplemented as plain string ops.

function isWindowsDriveRoot(path: string): boolean {
  return /^[a-zA-Z]:[\\/]?$/.test(path)
}

function separatorOf(path: string): string {
  return path.includes('\\') || /^[a-zA-Z]:/.test(path) ? '\\' : '/'
}

/** Drops trailing separators but keeps `C:\` (a drive root is a real path). */
export function stripTrailingSep(path: string): string {
  if (isWindowsDriveRoot(path)) {
    const drive = path.slice(0, 2)
    return path.includes('/') ? `${drive}/` : `${drive}\\`
  }
  return path.replace(/[\\/]+$/, '') || path
}

export function basename(fullPath: string): string {
  const normalized = stripTrailingSep(fullPath)
  if (isWindowsDriveRoot(normalized)) return normalized
  const parts = normalized.split(/[\\/]/)
  return parts[parts.length - 1] || normalized
}

export function dirname(fullPath: string): string {
  const normalized = stripTrailingSep(fullPath)
  if (!normalized || isWindowsDriveRoot(normalized) || normalized === '/') return normalized
  const sep = separatorOf(fullPath)
  const parts = normalized.split(/[\\/]/)
  if (parts.length <= 1) return ''
  const parentParts = parts.slice(0, -1)
  if (parentParts.length === 1 && /^[a-zA-Z]:$/.test(parentParts[0])) {
    return `${parentParts[0]}${sep}`
  }
  if (parentParts.length === 1 && parentParts[0] === '') return '/'
  return parentParts.join(sep)
}

export function joinPath(parent: string, child: string): string {
  const trimmedChild = child.replace(/^[\\/]+/, '').replace(/[\\/]+$/, '')
  if (!trimmedChild) return parent
  if (!parent) return trimmedChild
  const trimmedParent = stripTrailingSep(parent)
  const sep = separatorOf(parent)
  if (/^[a-zA-Z]:$/.test(trimmedParent)) return `${trimmedParent}${sep}${trimmedChild}`
  return `${trimmedParent}${sep}${trimmedChild}`
}

export function pathsEqual(a: string, b: string): boolean {
  return stripTrailingSep(a).toLowerCase() === stripTrailingSep(b).toLowerCase()
}

/** One spelling per folder, as main sees it: letter case only folds for Windows paths. */
export function pathKey(path: string): string {
  const normalized = stripTrailingSep(path).replace(/\\/g, '/')
  return /^[a-zA-Z]:|^\/\//.test(normalized) ? normalized.toLowerCase() : normalized
}

export function isInsidePath(parent: string, child: string): boolean {
  const prefix = pathKey(parent).replace(/\/$/, '')
  return pathKey(child).startsWith(`${prefix}/`)
}

/**
 * A repository path as an anchored .gitignore pattern: `src/.env` → `/src/.env`.
 * The name is literal: glob characters are escaped (`file[1].txt` would also
 * match file1.txt) and so are trailing spaces, which git otherwise drops. The
 * leading / already keeps a name starting with # or ! from reading as a
 * comment or a negation.
 */
export function toIgnorePattern(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '')
  // One pass: glob characters, the backslash itself (none is left after the
  // line above, but an escaper that skipped it would turn a "\" into an escape)
  // and each space that only has spaces after it.
  const escaped = normalized.replace(/[\\*?[\]]| (?= *$)/g, (c) => `\\${c}`)
  return escaped.startsWith('/') ? escaped : `/${escaped}`
}

/** A folder as the OS writes it: git prints worktree paths with forward slashes, even on Windows. */
export function displayFolder(path: string): string {
  return /^[a-zA-Z]:[\\/]/.test(path) ? path.replace(/\//g, '\\') : path
}
