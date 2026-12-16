import { homedir } from 'os'
import { dirname, join, resolve } from 'path'
import { mkdir, rm, stat, writeFile } from 'fs/promises'
import { randomBytes } from 'crypto'
import type { BaseFolderCheck } from '../shared/baseFolder'
import { scanForRepositories } from './repoScan'

async function kind(path: string): Promise<'folder' | 'other' | null> {
  try {
    return (await stat(path)).isDirectory() ? 'folder' : 'other'
  } catch {
    return null
  }
}

/** Where people usually keep repositories (GitHub Desktop's default first), else ~/GitHub. */
export async function suggestBaseFolder(): Promise<string> {
  const home = homedir()
  const candidates = [join(home, 'Documents', 'GitHub'), join(home, 'GitHub'), join(home, 'source', 'repos')]
  for (const path of candidates) if ((await kind(path)) === 'folder') return path
  return join(home, 'GitHub')
}

// Writing a file is the only test that holds on Windows, where access(W_OK)
// looks at the read-only flag and not at the folder's permissions.
async function canWrite(folder: string): Promise<boolean> {
  const probe = join(folder, `.ogd-write-${randomBytes(4).toString('hex')}`)
  try {
    await writeFile(probe, '')
  } catch {
    return false
  }
  // The write is the answer. An antivirus may hold the new file for a moment: rm retries
  // (EBUSY, EPERM) so no probe is left behind in the user's folder.
  await rm(probe, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
  return true
}

export async function inspectBaseFolder(rawPath: string): Promise<BaseFolderCheck> {
  const path = resolve(rawPath)
  const found = await kind(path)
  const empty = { path, exists: found !== null, notFolder: found === 'other', writable: false, isRepository: false, repositories: [] }
  if (found === 'other') return empty
  if (found === null) {
    // It will be created inside its nearest existing parent.
    let parent = dirname(path)
    while ((await kind(parent)) === null && dirname(parent) !== parent) parent = dirname(parent)
    return { ...empty, writable: (await kind(parent)) === 'folder' && (await canWrite(parent)) }
  }
  const isRepository = (await kind(join(path, '.git'))) !== null
  return {
    ...empty,
    writable: await canWrite(path),
    isRepository,
    repositories: isRepository ? [] : await scanForRepositories(path)
  }
}

export async function createBaseFolder(path: string): Promise<void> {
  await mkdir(resolve(path), { recursive: true })
}
