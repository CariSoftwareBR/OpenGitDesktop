import { readdir } from 'fs/promises'
import { join } from 'path'

const MAX_SCAN_DEPTH = 2
const MAX_RESULTS = 200
const SKIP_DIR_NAMES = new Set(['node_modules', 'dist', 'build', 'out', 'venv', '__pycache__', 'vendor'])

async function scanLevel(dir: string, depth: number, maxDepth: number, max: number, results: string[]): Promise<void> {
  if (results.length >= max) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }

  const subDirs: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === '.git') {
      results.push(dir)
      return // don't recurse into a repo's own working tree
    }
    if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) continue
    subDirs.push(entry.name)
  }

  if (depth >= maxDepth) return
  for (const name of subDirs) {
    if (results.length >= max) return
    await scanLevel(join(dir, name), depth + 1, maxDepth, max, results)
  }
}

/**
 * Finds git repositories nested inside a chosen folder (e.g. a projects
 * folder containing many repos as immediate or one-level-deep children).
 * Stops descending as soon as it finds a `.git` folder, so it returns
 * top-level repos rather than every nested submodule. At most `max`: a list to
 * pick from stops at 200, but whoever acts on every repository (reorganizing
 * the folder) passes Infinity, since a silent cut would leave the rest out.
 */
export async function scanForRepositories(rootPath: string, maxDepth = MAX_SCAN_DEPTH, max = MAX_RESULTS): Promise<string[]> {
  const results: string[] = []
  let entries
  try {
    entries = await readdir(rootPath, { withFileTypes: true })
  } catch {
    return []
  }

  const subDirs = entries.filter(
    (entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIP_DIR_NAMES.has(entry.name)
  )
  for (const entry of subDirs) {
    if (results.length >= max) break
    await scanLevel(join(rootPath, entry.name), 1, maxDepth, max, results)
  }
  return results
}
