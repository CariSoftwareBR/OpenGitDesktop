import { describe, expect, it } from 'vitest'
import { parseWorktreeConflict } from '../src/shared/git'
import { parseWorktreeList } from '../src/shared/gitParsing'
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

describe('parseWorktreeList', () => {
  it('parses branches, detached heads, locked and prunable entries; the first one is the main worktree', () => {
    const porcelain = [
      'worktree C:/Github/Dublagem',
      'HEAD 4556382b1540d5758cef1cbfe3621f2ff5608a28',
      'branch refs/heads/main',
      '',
      'worktree C:/Users/p/orca/Dublagem',
      'HEAD 4556382b1540d5758cef1cbfe3621f2ff5608a28',
      'branch refs/heads/paulo/Dublagem',
      'locked',
      '',
      'worktree /tmp/detached',
      'HEAD 1111111111111111111111111111111111111111',
      'detached',
      '',
      'worktree /tmp/gone',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/old',
      'prunable gitdir file points to non-existent location',
      ''
    ].join('\r\n')
    expect(parseWorktreeList(porcelain)).toEqual([
      { path: 'C:/Github/Dublagem', branch: 'main', head: '4556382b1540d5758cef1cbfe3621f2ff5608a28', isMain: true, locked: false, missing: false },
      { path: 'C:/Users/p/orca/Dublagem', branch: 'paulo/Dublagem', head: '4556382b1540d5758cef1cbfe3621f2ff5608a28', isMain: false, locked: true, missing: false },
      { path: '/tmp/detached', branch: null, head: '1111111111111111111111111111111111111111', isMain: false, locked: false, missing: false },
      { path: '/tmp/gone', branch: 'old', head: '2222222222222222222222222222222222222222', isMain: false, locked: false, missing: true }
    ])
  })
})

describe('displayFolder', () => {
  it('writes Windows folders with backslashes and leaves POSIX ones alone', () => {
    expect(displayFolder('C:/Users/p/orca/Dublagem')).toBe('C:\\Users\\p\\orca\\Dublagem')
    expect(displayFolder('/home/p/wt')).toBe('/home/p/wt')
  })
})
