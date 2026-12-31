import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changedLineNumbers, extractHunkPatch, parseFileDiff, splitPatchByFile, unifiedPreview } from '../src/shared/patch'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

describe('splitPatchByFile', () => {
  it('reads a name holding " b/" whole and still follows renames', () => {
    const patch = [
      'diff --git a/my b/file.txt b/my b/file.txt',
      '@@ -1 +1 @@',
      '-x',
      '+y',
      'diff --git a/old.txt b/new.txt',
      'similarity index 100%'
    ].join('\n')
    expect(splitPatchByFile(patch).map((f) => f.path)).toEqual(['my b/file.txt', 'new.txt'])
  })
})

describe('unifiedPreview', () => {
  let repo: string

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'ogd-preview-'))
    git(repo, 'init', '-q', '-b', 'main')
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  it('ends at the last line of the file, so git applies the patch', () => {
    const before = 'one\ntwo\nthree\nfour\nfive\n'
    const after = 'one\ntwo\nthree\nfour\nFIVE\n'
    const patch = unifiedPreview('f.txt', before, after)
    expect(patch).toBe(['--- a/f.txt', '+++ b/f.txt', '@@ -2,4 +2,4 @@', ' two', ' three', ' four', '-five', '+FIVE'].join('\n'))

    writeFileSync(join(repo, 'f.txt'), before)
    writeFileSync(join(repo, 'fix.patch'), `${patch}\n`)
    // Throws on a corrupt or non-applying patch.
    git(repo, 'apply', '--check', 'fix.patch')
  })
})

describe('extractHunkPatch', () => {
  it('changes the hunk picked, not an identical block near it', () => {
    const repo = mkdtempSync(join(tmpdir(), 'ogd-hunks-'))
    try {
      git(repo, 'init', '-q', '-b', 'main')
      git(repo, 'config', 'core.autocrlf', 'false')
      const block = ['- step:', '    run: x', '    on: y', '    with: z', '    a: 1', '    b: 2', '    c: 3', '    d: 4']
      const path = join(repo, 'f.yml')
      // Blocks alike; `edits` are changed, and the first line grows the file by a whole block.
      const file = (grown: boolean, edits: number[]): string =>
        [...(grown ? block.map(() => '# new') : []), ...Array.from({ length: 9 }, (_, i) => block.map((l, n) => (n === 4 && edits.includes(i) ? '    a: EDITED' : l))).flat(), ''].join('\n')
      const base = file(false, [])
      const edited = file(true, [4, 6])
      const reset = (content: string, staged: boolean): void => {
        writeFileSync(path, base)
        git(repo, 'add', '-A')
        writeFileSync(path, content)
        if (staged) git(repo, 'add', '-A')
      }
      const pick = (reverse: boolean, ...args: string[]): void => {
        const parsed = parseFileDiff(execFileSync('git', ['diff', ...args], { cwd: repo, encoding: 'utf8' }))!
        expect(parsed.hunks).toHaveLength(3)
        writeFileSync(join(repo, '..', 'hunk.patch'), extractHunkPatch(parsed, 1, reverse))
      }
      const patch = join(repo, '..', 'hunk.patch')
      writeFileSync(path, base)
      git(repo, 'add', '-A')
      git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a')
      const index = (): string => execFileSync('git', ['show', ':f.yml'], { cwd: repo, encoding: 'utf8' })

      reset(edited, false)
      pick(false)
      git(repo, 'apply', '--cached', patch)
      expect(index()).toBe(file(false, [4]))

      reset(edited, true)
      pick(true, '--cached')
      git(repo, 'apply', '--cached', '-R', patch)
      expect(index()).toBe(file(true, [6]))

      reset(edited, false)
      pick(true)
      git(repo, 'apply', '-R', patch)
      expect(readFileSync(path, 'utf8')).toBe(file(true, [6]))
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('unstages one hunk of a renamed file and keeps the rename', () => {
    const repo = mkdtempSync(join(tmpdir(), 'ogd-rename-'))
    try {
      git(repo, 'init', '-q', '-b', 'main')
      git(repo, 'config', 'core.autocrlf', 'false')
      const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`)
      writeFileSync(join(repo, 'velho nome.txt'), `${lines.join('\n')}\n`)
      git(repo, 'add', '-A')
      git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a')
      git(repo, 'mv', 'velho nome.txt', 'ação nova.txt')
      lines[1] = 'FIRST'
      lines[37] = 'SECOND'
      writeFileSync(join(repo, 'ação nova.txt'), `${lines.join('\n')}\n`)
      git(repo, 'add', '-A')
      const diff = execFileSync('git', ['diff', '--cached', '-M', '-U3'], { cwd: repo, encoding: 'utf8' })
      const parsed = parseFileDiff(diff)!
      expect(parsed.hunks).toHaveLength(2)
      writeFileSync(join(repo, 'hunk.patch'), extractHunkPatch(parsed, 0))
      git(repo, 'apply', '--cached', '-R', 'hunk.patch')
      const after = git(repo, 'diff', '--cached', '-M', '-U0')
      expect(after).toContain('rename from')
      expect(after).toContain('+SECOND')
      expect(after).not.toContain('+FIRST')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('changedLineNumbers', () => {
  it('numbers the new and changed lines of the new text, not the removed ones', () => {
    expect(changedLineNumbers('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual([2, 4])
    expect(changedLineNumbers('a\nb\nc\n', 'a\nc\n')).toEqual([])
    expect(changedLineNumbers('a\n', 'x\na\n')).toEqual([1])
    expect(changedLineNumbers('same\n', 'same\n')).toEqual([])
  })
})
