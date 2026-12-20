import { describe, expect, it } from 'vitest'
import { parseWorktreeConflict } from '../src/shared/git'
import { displayFolder } from '../src/renderer/src/lib/path'

describe('parseWorktreeConflict', () => {
  it('reads the branch and folder from the checkout refusal (current and older git)', () => {
    expect(parseWorktreeConflict("fatal: 'paulo/Dublagem' is already used by worktree at 'C:/Users/p/orca/Dublagem'")).toEqual({
      branch: 'paulo/Dublagem',
      path: 'C:/Users/p/orca/Dublagem'
    })
    expect(parseWorktreeConflict("fatal: 'feat' is already checked out at '/home/p/wt'")).toEqual({ branch: 'feat', path: '/home/p/wt' })
  })

  it('reads the delete refusal too, even wrapped in the IPC error', () => {
    const message = "Error invoking remote method 'git:deleteBranch': Error: error: cannot delete branch 'main' used by worktree at 'C:/Github/Dublagem'"
    expect(parseWorktreeConflict(message)).toEqual({ branch: 'main', path: 'C:/Github/Dublagem' })
  })

  it('keeps apostrophes in the branch and the folder, and drops a CRLF ending', () => {
    expect(parseWorktreeConflict("fatal: 'o'brien' is already used by worktree at 'C:/wt/o'brien-audit'\r\n")).toEqual({
      branch: "o'brien",
      path: "C:/wt/o'brien-audit"
    })
  })

  it('returns null for any other failure', () => {
    expect(parseWorktreeConflict("error: pathspec 'nope' did not match any file(s) known to git")).toBeNull()
  })
})

describe('displayFolder', () => {
  it('writes Windows folders with backslashes and leaves POSIX ones alone', () => {
    expect(displayFolder('C:/Users/p/orca/Dublagem')).toBe('C:\\Users\\p\\orca\\Dublagem')
    expect(displayFolder('/home/p/wt')).toBe('/home/p/wt')
  })
})
