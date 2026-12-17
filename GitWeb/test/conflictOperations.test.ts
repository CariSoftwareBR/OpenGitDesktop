import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/desktop', () => ({ shell: { trashItem: vi.fn() } }))
vi.mock('../src/main/credentials', () => ({ getSecret: vi.fn(async () => null) }))

const { abortOperation, continueOperation, getConflictSides, getOperationInProgress, resolveConflictWithSide } = await import(
  '../src/main/gitProcess'
)

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** Like git(), for commands expected to stop on conflicts (non-zero exit). */
function gitMayFail(cwd: string, ...args: string[]): void {
  try {
    git(cwd, ...args)
  } catch {
    // conflicts: exit code 1
  }
}

function commitFile(cwd: string, name: string, content: string, message: string): void {
  writeFileSync(join(cwd, name), content)
  git(cwd, 'add', name)
  git(cwd, 'commit', '-q', '-m', message)
}

let repo: string

// main and feature both change a.txt; feature also deletes gone.txt, which main changes.
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'ogd-conflicts-'))
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'core.autocrlf', 'false')
  commitFile(repo, 'a.txt', 'base\n', 'initial')
  commitFile(repo, 'gone.txt', 'keep me\n', 'add gone.txt')

  git(repo, 'checkout', '-q', '-b', 'feature')
  commitFile(repo, 'a.txt', 'feature\n', 'feature edit')
  git(repo, 'rm', '-q', 'gone.txt')
  git(repo, 'commit', '-q', '-m', 'delete gone.txt')

  git(repo, 'checkout', '-q', 'main')
  commitFile(repo, 'a.txt', 'main\n', 'main edit')
  commitFile(repo, 'gone.txt', 'changed on main\n', 'main changes gone.txt')
})

afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

describe('getOperationInProgress', () => {
  it('tells a merge from a rebase, and nothing from both', async () => {
    expect(await getOperationInProgress(repo)).toBeNull()

    gitMayFail(repo, 'merge', 'feature')
    expect(await getOperationInProgress(repo)).toBe('merge')
    await abortOperation(repo)
    expect(await getOperationInProgress(repo)).toBeNull()

    git(repo, 'checkout', '-q', 'feature')
    gitMayFail(repo, 'rebase', 'main')
    expect(await getOperationInProgress(repo)).toBe('rebase')
    await abortOperation(repo)
    expect(await getOperationInProgress(repo)).toBeNull()
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feature')
  })

  it('reports nothing for a stash pop that conflicted', async () => {
    writeFileSync(join(repo, 'a.txt'), 'stashed\n')
    git(repo, 'stash', 'push', '-q')
    commitFile(repo, 'a.txt', 'newer on main\n', 'move a.txt on')
    gitMayFail(repo, 'stash', 'pop')

    expect(git(repo, 'status', '--porcelain')).toContain('UU a.txt')
    expect(await getOperationInProgress(repo)).toBeNull()
    await expect(abortOperation(repo)).rejects.toThrow()
  })
})

describe('continueOperation', () => {
  it('refuses a merge, and finishes a rebase without opening an editor', async () => {
    gitMayFail(repo, 'merge', 'feature')
    await expect(continueOperation(repo)).rejects.toThrow()
    await abortOperation(repo)

    git(repo, 'checkout', '-q', 'feature')
    gitMayFail(repo, 'rebase', 'main')
    writeFileSync(join(repo, 'a.txt'), 'both\n')
    git(repo, 'add', 'a.txt')
    // Stops again on the next commit: feature deletes gone.txt, which main changed.
    const first = await continueOperation(repo)
    expect(first.exitCode).not.toBe(0)
    expect(await getOperationInProgress(repo)).toBe('rebase')

    await resolveConflictWithSide(repo, 'gone.txt', 'theirs')
    const second = await continueOperation(repo)
    expect(second.exitCode).toBe(0)
    expect(await getOperationInProgress(repo)).toBeNull()
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('both\n')
    expect(existsSync(join(repo, 'gone.txt'))).toBe(false)
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('delete gone.txt')
  })

  it('skips a cherry-pick left empty by the resolution, and refuses to skip one with changes', async () => {
    gitMayFail(repo, 'cherry-pick', 'feature~1')
    expect(await getOperationInProgress(repo)).toBe('cherry-pick')

    // Keeping main's a.txt leaves the picked commit with nothing in it.
    await resolveConflictWithSide(repo, 'a.txt', 'ours')
    writeFileSync(join(repo, 'stray.txt'), 'x\n')
    git(repo, 'add', 'stray.txt')
    await expect(continueOperation(repo, true)).rejects.toThrow()
    git(repo, 'rm', '-q', '--cached', 'stray.txt')
    rmSync(join(repo, 'stray.txt'))

    const stuck = await continueOperation(repo)
    expect(stuck.exitCode).not.toBe(0)
    expect(stuck.stderr + stuck.stdout).toMatch(/now empty|no changes|nothing to commit/i)

    const head = git(repo, 'rev-parse', 'HEAD')
    const skipped = await continueOperation(repo, true)
    expect(skipped.exitCode).toBe(0)
    expect(await getOperationInProgress(repo)).toBeNull()
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
  })
})

describe('resolveConflictWithSide', () => {
  beforeEach(() => {
    gitMayFail(repo, 'merge', 'feature')
  })

  it('says which side deleted the file', async () => {
    expect(await getConflictSides(repo, 'gone.txt')).toEqual({ ours: true, theirs: false })
    expect(await getConflictSides(repo, 'a.txt')).toEqual({ ours: true, theirs: true })
    await expect(getConflictSides(repo, 'nope.txt')).rejects.toThrow()
  })

  it('keeps our modified file over their deletion', async () => {
    await resolveConflictWithSide(repo, 'gone.txt', 'ours')
    expect(readFileSync(join(repo, 'gone.txt'), 'utf8')).toBe('changed on main\n')
    expect(git(repo, 'status', '--porcelain', '--', 'gone.txt')).toBe('')
  })

  it('accepts their deletion', async () => {
    await resolveConflictWithSide(repo, 'gone.txt', 'theirs')
    expect(existsSync(join(repo, 'gone.txt'))).toBe(false)
    expect(git(repo, 'status', '--porcelain', '--', 'gone.txt')).toBe('D  gone.txt')
  })

  it('treats the path literally, not as a glob', async () => {
    await abortOperation(repo)
    commitFile(repo, '[b].txt', 'base\n', 'add [b].txt')
    commitFile(repo, 'b.txt', 'b\n', 'add b.txt')
    git(repo, 'checkout', '-q', '-b', 'glob')
    commitFile(repo, '[b].txt', 'glob side\n', 'glob edit')
    git(repo, 'checkout', '-q', 'main')
    commitFile(repo, '[b].txt', 'main side\n', 'main edit of [b].txt')
    gitMayFail(repo, 'merge', 'glob')
    writeFileSync(join(repo, 'b.txt'), 'unsaved work\n')

    expect(await getConflictSides(repo, '[b].txt')).toEqual({ ours: true, theirs: true })
    await resolveConflictWithSide(repo, '[b].txt', 'theirs')
    expect(readFileSync(join(repo, '[b].txt'), 'utf8')).toBe('glob side\n')
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('unsaved work\n')
  })

  it('takes their whole version of a text file', async () => {
    await resolveConflictWithSide(repo, 'a.txt', 'theirs')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('feature\n')
    expect(git(repo, 'status', '--porcelain', '--', 'a.txt')).toBe('M  a.txt')
  })
})
