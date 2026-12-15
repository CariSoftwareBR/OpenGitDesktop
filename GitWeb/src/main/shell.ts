import { shell } from 'electron'
import { existsSync } from 'fs'
import { dirname } from 'path'
import { resolveRealWithinRepo } from './gitProcess'
import { tMain } from './i18n'

// Real paths: a symlinked file or folder in the repo must not lead the file
// manager or the default app (which may run it) outside of it.
export async function showItemInFolder(cwd: string, relativePath: string): Promise<void> {
  const fullPath = await resolveRealWithinRepo(cwd, relativePath)
  if (!existsSync(fullPath)) {
    throw new Error(tMain().shell.fileNotFound(fullPath))
  }
  shell.showItemInFolder(fullPath)
}

export async function openPath(cwd: string, relativePath: string): Promise<string> {
  const fullPath = await resolveRealWithinRepo(cwd, relativePath)
  if (!existsSync(fullPath)) {
    // Open parent folder when the path is a deleted file. A missing path is
    // never the repo root itself, so its parent is still inside the repo.
    const parent = dirname(fullPath)
    if (existsSync(parent)) {
      const err = await shell.openPath(parent)
      if (err) throw new Error(err)
      return ''
    }
    throw new Error(tMain().shell.fileNotFound(fullPath))
  }
  const err = await shell.openPath(fullPath)
  if (err) throw new Error(err)
  return ''
}

export function pathExists(fullPath: string): boolean {
  return existsSync(fullPath)
}
