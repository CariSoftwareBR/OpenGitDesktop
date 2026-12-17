import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronShell = vi.hoisted(() => ({ trashItem: vi.fn(), openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() }))
vi.mock('../src/main/desktop', () => ({ shell: electronShell }))
vi.mock('../src/main/credentials', () => ({ getSecret: vi.fn(async () => null) }))

const {
  addToGitIgnore,
  discardFiles,
  getBranches,
  getCommitFiles,
  getDiff,
  getLog,
  getRemoteBranches,
  getStatus,
  listRepoFiles,
  readFileForAgent,
  readRepoFile,
  resolveConflictWithSide,
  setGitIdentity,
  stageFiles,
  switchBranch,
  unstageFiles,
  writeRepoFile
} = await import('../src/main/gitProcess')
const { openPath, showItemInFolder } = await import('../src/main/shell')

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

  it('refuses a file too large to hold in memory', async () => {
    writeFileSync(join(repo, 'dump.sql'), Buffer.alloc(11 * 1024 * 1024, 'a'))
    await expect(readFileForAgent(repo, 'dump.sql')).rejects.toThrow(/grande demais/)
  })
})

describe('diff and log of a file name that looks like a glob', () => {
  it('reads only the named file, not the ones the glob would match', async () => {
    write('file[1].txt', 'a\n')
    write('file1.txt', 'a\n')
    commitAll('initial')
    write('file1.txt', 'b\n')
    commitAll('only file1')
    write('file1.txt', 'c\n')

    expect(await getDiff('file[1].txt', repo, false)).toBe('')
    expect((await getLog(repo, 10, 'file[1].txt')).map((c) => c.summary)).toEqual(['initial'])
  })
})

describe('listRepoFiles', () => {
  it('gives non-ASCII names and leading spaces as they are', async () => {
    write('café.txt', 'x\n')
    write(' lead.txt', 'x\n')
    commitAll('initial')
    write('nova ação.txt', 'y\n')
    expect((await listRepoFiles(repo)).sort()).toEqual([' lead.txt', 'café.txt', 'nova ação.txt'].sort())
  })
})

describe('readRepoFile and writeRepoFile', () => {
  it('refuse the git internals in .git', async () => {
    await expect(readRepoFile(repo, '.git/config')).rejects.toThrow(/dentro de \.git/)
    await expect(writeRepoFile(repo, 'src/../.git/hooks/pre-commit', 'x')).rejects.toThrow(/dentro de \.git/)
    expect(existsSync(join(repo, '.git', 'hooks', 'pre-commit'))).toBe(false)
  })

  it('refuse a link to a missing folder out of the repo, without creating it', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'ogd-outside-'))
    const missing = join(outside, 'missing')
    try {
      symlinkSync(missing, join(repo, 'leak'), process.platform === 'win32' ? 'junction' : 'dir')
      await expect(writeRepoFile(repo, 'leak/x.txt', 'x')).rejects.toThrow(/fora do repositório/)
      expect(existsSync(missing)).toBe(false)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('addToGitIgnore', () => {
  let outside: string
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), 'ogd-outside-'))
  })
  afterEach(() => {
    rmSync(outside, { recursive: true, force: true })
  })

  it('refuses a pattern with a line break, and adds a plain one', async () => {
    expect((await addToGitIgnore(repo, ['a.log\n!secret.env'])).success).toBe(false)
    expect(existsSync(join(repo, '.gitignore'))).toBe(false)
    expect((await addToGitIgnore(repo, ['a.log'])).success).toBe(true)
    expect(read('.gitignore')).toBe('a.log\n')
  })

  it('refuses a .gitignore that links out of the repo, leaving its target alone', async ({ skip }) => {
    const target = join(outside, 'gitconfig')
    writeFileSync(target, 'keep\n')
    try {
      symlinkSync(target, join(repo, '.gitignore'), 'file')
    } catch {
      skip() // file symlinks need extra rights on Windows
    }
    expect((await addToGitIgnore(repo, ['*.log'])).success).toBe(false)
    expect(readFileSync(target, 'utf8')).toBe('keep\n')
  })

  it('does not create the missing target of a .gitignore link', async ({ skip }) => {
    const target = join(outside, 'missing')
    try {
      symlinkSync(target, join(repo, '.gitignore'), 'file')
    } catch {
      skip()
    }
    expect((await addToGitIgnore(repo, ['*.log'])).success).toBe(false)
    expect(existsSync(target)).toBe(false)
  })
})

describe('enum arguments from the renderer', () => {
  it('refuses an unknown identity scope and conflict side', async () => {
    write('a.txt', 'a\n')
    commitAll('initial')
    await expect(setGitIdentity(repo, 'file=evil' as 'local', { name: 'x' })).rejects.toThrow(/Valor inválido/)
    expect(existsSync(join(repo, 'evil'))).toBe(false)
    await expect(resolveConflictWithSide(repo, 'a.txt', 'base' as 'ours')).rejects.toThrow(/Valor inválido/)
    expect(git(repo, 'ls-files', 'a.txt')).toBe('a.txt')
  })
})

describe('shell', () => {
  it('does not open or reveal a file reached through a link out of the repo', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'ogd-outside-'))
    try {
      writeFileSync(join(outside, 'run.cmd'), 'x')
      symlinkSync(outside, join(repo, 'leak'), process.platform === 'win32' ? 'junction' : 'dir')
      await expect(openPath(repo, 'leak/run.cmd')).rejects.toThrow(/fora do repositório/)
      await expect(openPath(repo, 'leak/gone.txt')).rejects.toThrow(/fora do repositório/)
      await expect(showItemInFolder(repo, 'leak/run.cmd')).rejects.toThrow(/fora do repositório/)
      expect(electronShell.openPath).not.toHaveBeenCalled()
      expect(electronShell.showItemInFolder).not.toHaveBeenCalled()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
