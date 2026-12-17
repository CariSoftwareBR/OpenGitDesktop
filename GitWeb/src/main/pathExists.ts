import { access } from 'fs/promises'

/** Whether anything is at `path`, following links, as existsSync did. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}
