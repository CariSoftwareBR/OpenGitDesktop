import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { changedLineNumbers, splitPatchByFile, unifiedPreview } from '../src/shared/patch'

vi.mock('../src/main/desktop', () => ({ shell: { trashItem: vi.fn() } }))
vi.mock('../src/main/credentials', () => ({ getSecret: vi.fn(async () => null) }))

const { getStashPatch } = await import('../src/main/gitProcess')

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

describe('stash preview', () => {
  let repo: string

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'ogd-stash-'))
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'config', 'user.name', 'Test')
    git(repo, 'config', 'user.email', 'test@example.com')
    git(repo, 'config', 'commit.gpgsign', 'false')
    writeFileSync(join(repo, 'café.txt'), 'a\n')
    writeFileSync(join(repo, 'plain.txt'), 'a\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'initial')
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  it('splits a stash with an accented file name into one diff per file', async () => {
    writeFileSync(join(repo, 'café.txt'), 'b\n')
    writeFileSync(join(repo, 'plain.txt'), 'b\n')
    git(repo, 'stash', 'push', '-q')
    const files = splitPatchByFile(await getStashPatch(repo, 'stash@{0}'))
    expect(files.map((f) => f.path)).toEqual(['café.txt', 'plain.txt'])
    expect(files[0].diff).toContain('+b')
    expect(files[0].diff).not.toContain('plain.txt')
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

describe('changedLineNumbers', () => {
  it('numbers the new and changed lines of the new text, not the removed ones', () => {
    expect(changedLineNumbers('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual([2, 4])
    expect(changedLineNumbers('a\nb\nc\n', 'a\nc\n')).toEqual([])
    expect(changedLineNumbers('a\n', 'x\na\n')).toEqual([1])
    expect(changedLineNumbers('same\n', 'same\n')).toEqual([])
  })
})
