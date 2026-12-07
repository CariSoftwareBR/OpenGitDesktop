import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ shell: { trashItem: vi.fn() } }))
vi.mock('../src/main/credentials', () => ({ getSecret: vi.fn(async () => null) }))

const { discardFiles, getBranches, getCommitFiles, getRemoteBranches, getStatus, readFileForAgent, stageFiles, switchBranch, unstageFiles } =
  await import('../src/main/gitProcess')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function write(name: string, content: string): void {
  writeFileSync(join(repo, name), content)
}

function read(name: string): string {
  return readFileSync(join(repo, name), 'utf8')
}

let repo: string

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'ogd-paths-'))
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'core.autocrlf', 'false')
})

afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

function commitAll(message: string): void {
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', message)
}

describe('file names that look like globs', () => {
  beforeEach(() => {
    write('file[1].txt', 'a\n')
    write('file1.txt', 'a\n')
    commitAll('initial')
    write('file[1].txt', 'b\n')
    write('file1.txt', 'b\n')
  })

  it('discards only the named file', async () => {
    const status = await getStatus(repo)
    await discardFiles(['file[1].txt'], repo, new Map(status.entries.map((e) => [e.path, e])))
    expect(read('file[1].txt')).toBe('a\n')
    expect(read('file1.txt')).toBe('b\n')
  })

  it('stages and unstages only the named file', async () => {
    await stageFiles(['file[1].txt'], repo)
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('file[1].txt')
    await stageFiles(['file1.txt'], repo)
    await unstageFiles(['file[1].txt'], repo)
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('file1.txt')
  })
})

describe('unstageFiles', () => {
  it('unstages before the first commit', async () => {
    write('new.txt', 'x\n')
    git(repo, 'add', 'new.txt')
    await unstageFiles(['new.txt'], repo)
    expect(git(repo, 'status', '--porcelain')).toBe('?? new.txt')
  })

  it('takes a staged rename back whole, leaving no deletion staged', async () => {
    write('old.txt', 'x\n')
    commitAll('initial')
    git(repo, 'mv', 'old.txt', 'new.txt')
    await unstageFiles(['new.txt'], repo)
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('')
  })
})

describe('getStatus', () => {
  it('reads a rename in the worktree column without inventing an entry', async () => {
    write('old.txt', 'same content\n')
    commitAll('initial')
    git(repo, 'mv', 'old.txt', 'tmp.txt')
    git(repo, 'commit', '-q', '-m', 'move')
    // An intent-to-add file whose content matches a deleted one shows as " R".
    git(repo, 'reset', '-q', '--soft', 'HEAD~1')
    git(repo, 'reset', '-q')
    git(repo, 'add', '-N', 'tmp.txt')
    const paths = (await getStatus(repo)).entries.map((e) => e.path).sort()
    expect(paths).toEqual(['tmp.txt'])
  })
})

describe('switchBranch', () => {
  it('refuses a name that is a folder, keeping its edits', async () => {
    mkdirSync(join(repo, 'docs'))
    write('docs/guide.md', 'a\n')
    commitAll('initial')
    write('docs/guide.md', 'edited\n')
    await expect(switchBranch('docs', repo)).rejects.toThrow()
    expect(read('docs/guide.md')).toBe('edited\n')
  })
})

describe('branch names shared with another ref', () => {
  it('lists the plain name, and switching to it does not detach HEAD', async () => {
    write('a.txt', 'a\n')
    commitAll('initial')
    git(repo, 'update-ref', 'refs/remotes/upstream/main', 'HEAD')
    git(repo, 'branch', 'upstream/main')
    git(repo, 'tag', 'v1')
    git(repo, 'branch', 'v1')

    const names = (await getBranches(repo)).map((b) => b.name)
    expect(names).toContain('upstream/main')
    expect(names).toContain('v1')
    expect(await getRemoteBranches(repo)).toContain('upstream/main')

    await switchBranch('upstream/main', repo)
    expect(git(repo, 'branch', '--show-current')).toBe('upstream/main')
  })
})

describe('getCommitFiles', () => {
  it('gives a rename its new path and old path, and non-ASCII names as they are', async () => {
    write('a.txt', 'line one\nline two\nline three\n')
    write('ação.txt', 'x\n')
    commitAll('initial')
    git(repo, 'mv', 'a.txt', 'b.txt')
    write('ação.txt', 'y\n')
    commitAll('rename')

    const files = await getCommitFiles('HEAD', repo)
    expect(files).toContainEqual({ status: 'M', path: 'ação.txt' })
    expect(files).toContainEqual({ status: 'R100', oldPath: 'a.txt', path: 'b.txt' })
  })
})

describe('readFileForAgent', () => {
  // Windows gives long names an 8.3 alias that .gitignore does not list.
  it.runIf(process.platform === 'win32')('refuses an ignored file reached by its short name', async () => {
    write('.gitignore', '*.local\n')
    write('secret.env.local', 'TOKEN=1\n')
    if (!existsSync(join(repo, 'SECRET~1.LOC'))) return // short names off on this volume
    await expect(readFileForAgent(repo, 'SECRET~1.LOC')).rejects.toThrow()
  })
})
