import { execFileSync, type ChildProcess } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/desktop', () => ({ shell: { trashItem: vi.fn() } }))
vi.mock('../src/main/credentials', () => ({ getSecret: vi.fn(async () => null) }))

const {
  checkoutRemoteBranch,
  cloneRepository,
  commit,
  getRemoteUrl,
  getStatus,
  isCommitPublished,
  locateFileInHistory,
  parseStatusBranchHeader,
  parseStatusEntries,
  pushBranch,
  readCommitTarget,
  readGit,
  readRepoFile,
  runGit,
  undoUnpublishedCommit
} = await import('../src/main/gitProcess')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function commitFile(cwd: string, name: string, content: string, message: string): void {
  writeFileSync(join(cwd, name), content)
  git(cwd, 'add', name)
  git(cwd, 'commit', '-q', '-m', message)
}

describe('parseStatusEntries', () => {
  it('parses plain and renamed entries', () => {
    const raw = ' M a.txt\0R  new.txt\0old.txt\0?? n.txt\0'
    expect(parseStatusEntries(raw)).toEqual([
      { path: 'a.txt', index: ' ', worktree: 'M' },
      { path: 'new.txt', index: 'R', worktree: ' ', renamedFrom: 'old.txt' },
      { path: 'n.txt', index: '?', worktree: '?' }
    ])
  })
})

describe('spawn ENOENT', () => {
  it('says the folder is gone instead of "spawn git ENOENT"', async () => {
    const gone = join(tmpdir(), `ogd-missing-${Date.now()}`)
    await expect(readGit(['status'], gone)).rejects.toThrow(/não existe mais/)
  })

  it('says git was not found when it is off the PATH', async () => {
    const saved = process.env.PATH
    process.env.PATH = ''
    try {
      await expect(readGit(['--version'], tmpdir())).rejects.toThrow(/Não encontrei o Git/)
    } finally {
      process.env.PATH = saved
    }
  })
})

describe('with real repositories', () => {
  let root: string
  let remote: string
  let local: string
  let other: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gitweb-test-'))
    remote = join(root, 'remote.git')
    local = join(root, 'local')
    other = join(root, 'other')
    git(root, 'init', '-q', '--bare', '-b', 'main', remote)
    for (const dir of [local, other]) {
      git(root, 'clone', '-q', remote, dir)
      git(dir, 'config', 'user.name', 'Test')
      git(dir, 'config', 'user.email', 'test@example.com')
      git(dir, 'config', 'commit.gpgsign', 'false')
      git(dir, 'checkout', '-q', '-B', 'main')
    }
    commitFile(local, 'base.txt', 'base\n', 'base')
    git(local, 'push', '-q', '-u', 'origin', 'main')
    git(other, 'pull', '-q', 'origin', 'main')
    git(other, 'branch', '-q', '--set-upstream-to=origin/main')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('clone creates the folders leading to the destination', async () => {
    const destination = join(root, 'acme', 'team', 'site')
    await expect(cloneRepository(remote, destination)).resolves.toEqual({ status: 'ok' })
    expect(existsSync(join(destination, 'base.txt'))).toBe(true)
  })

  it('a failed clone leaves no empty folders behind, only what it created', async () => {
    const missing = join(root, 'missing.git')
    await expect(cloneRepository(missing, join(root, 'acme', 'team', 'site'))).rejects.toThrow()
    expect(existsSync(join(root, 'acme'))).toBe(false)
    expect(existsSync(root)).toBe(true)

    mkdirSync(join(root, 'kept'))
    await expect(cloneRepository(missing, join(root, 'kept', 'site'))).rejects.toThrow()
    expect(existsSync(join(root, 'kept'))).toBe(true)
  })

  it('push keeps a local merge commit instead of flattening it', async () => {
    // Local: a feature branch merged into main (a real merge commit).
    git(local, 'checkout', '-q', '-b', 'feature')
    commitFile(local, 'feature.txt', 'f\n', 'feature work')
    git(local, 'checkout', '-q', 'main')
    commitFile(local, 'main.txt', 'm\n', 'main work')
    git(local, 'merge', '-q', '--no-ff', '--no-edit', 'feature')

    // Meanwhile someone else pushed, so push has to integrate first.
    commitFile(other, 'other.txt', 'o\n', 'teammate work')
    git(other, 'push', '-q')

    await pushBranch(local, 'main', false)

    const subjects = git(remote, 'log', '--format=%s', 'main')
    expect(subjects).toContain("Merge branch 'feature'")
    expect(subjects).toContain('teammate work')
    expect(subjects).toContain('feature work')
  })

  it('push keeps a local merge even with pull.ff=only configured', async () => {
    git(local, 'config', 'pull.ff', 'only')
    git(local, 'checkout', '-q', '-b', 'feature')
    commitFile(local, 'feature.txt', 'f\n', 'feature work')
    git(local, 'checkout', '-q', 'main')
    commitFile(local, 'main.txt', 'm\n', 'main work')
    git(local, 'merge', '-q', '--no-ff', '--no-edit', 'feature')
    commitFile(other, 'other.txt', 'o\n', 'teammate work')
    git(other, 'push', '-q')

    await pushBranch(local, 'main', false)

    const subjects = git(remote, 'log', '--format=%s', 'main')
    expect(subjects).toContain("Merge branch 'feature'")
    expect(subjects).toContain('teammate work')
  })

  it('push still rebases a linear branch', async () => {
    commitFile(local, 'mine.txt', 'x\n', 'my work')
    commitFile(other, 'other.txt', 'o\n', 'teammate work')
    git(other, 'push', '-q')

    await pushBranch(local, 'main', false)

    expect(git(remote, 'rev-list', '--merges', '--count', 'main')).toBe('0')
    expect(git(remote, 'log', '-1', '--format=%s', 'main')).toBe('my work')
  })

  it('read-only commands do not wait behind a slow queued command', async () => {
    // A serialized command that holds the repo queue for ~2s, standing in for
    // a fetch on a slow network.
    let slowDone = false
    const slow = runGit(['-c', 'alias.slow=!sleep 2', 'slow'], local).then((r) => {
      slowDone = true
      return r
    })

    const read = await readGit(['status', '--porcelain'], local)
    expect(read.exitCode).toBe(0)
    expect(slowDone).toBe(false)

    // A write queued behind it still waits its turn.
    const write = await runGit(['rev-parse', 'HEAD'], local)
    expect(slowDone).toBe(true)
    expect(write.exitCode).toBe(0)
    await slow
  })

  it('a timed-out command fails only after git has exited, holding the repo queue until then', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let child: ChildProcess | undefined
      let spawned!: () => void
      const started = new Promise<void>((resolve) => (spawned = resolve))
      const slow = runGit(['-c', 'alias.slow=!sleep 3', 'slow'], local, {
        onSpawn: (c) => {
          child = c
          spawned()
        }
      })
      const exitedWhenRejected = slow.then(
        () => null,
        () => child?.exitCode !== null || child?.signalCode !== null
      )
      await started
      vi.advanceTimersByTime(10 * 60 * 1000)
      expect(await exitedWhenRejected).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('locateFileInHistory: a file only in unpushed commits, deleted from disk', async () => {
    commitFile(local, 'big.sql', 'dump\n', 'add dump')
    commitFile(local, 'later.txt', 'l\n', 'later work')
    git(local, 'rm', '-q', 'big.sql')

    const info = await locateFileInHistory(local, 'big.sql')
    expect(info.upstream).toBe('origin/main')
    expect(info.localCommits.map((c) => c.summary)).toEqual(['add dump'])
    // "add dump" is the second commit ahead, so two undos get past it.
    expect(info.undoCount).toBe(2)
    expect(info.onRemote).toBe(false)
    expect(info.existsOnDisk).toBe(false)
    expect(info.inIndex).toBe(false)
  })

  it('locateFileInHistory: a small version on the upstream, replaced by a local commit', async () => {
    commitFile(local, 'backup.sql', 'small\n', 'small backup')
    git(local, 'push', '-q')
    commitFile(local, 'backup.sql', 'huge\n', 'huge backup')

    const info = await locateFileInHistory(local, 'backup.sql')
    expect(info.onRemote).toBe(true)
    expect(info.localCommits.map((c) => c.summary)).toEqual(['huge backup'])
    expect(info.undoCount).toBe(1)
  })

  it('locateFileInHistory: the fix commit that only removes the file is not a culprit', async () => {
    commitFile(local, 'backup.sql', 'small\n', 'small backup')
    git(local, 'push', '-q')
    commitFile(local, 'backup.sql', 'huge\n', 'huge backup')
    // The flow: undo, stop tracking, commit the removal.
    git(local, 'reset', '-q', '--soft', 'HEAD~1')
    git(local, 'rm', '-q', '--cached', 'backup.sql')
    git(local, 'commit', '-q', '-m', 'stop tracking backup')

    const info = await locateFileInHistory(local, 'backup.sql')
    expect(info.localCommits).toEqual([])
    expect(info.undoCount).toBe(0)
  })

  it('locateFileInHistory: a removal on top does not hide the commit that added it', async () => {
    commitFile(local, 'big.sql', 'dump\n', 'add dump')
    git(local, 'rm', '-q', 'big.sql')
    git(local, 'commit', '-q', '-m', 'remove dump')

    const info = await locateFileInHistory(local, 'big.sql')
    // push would still send "add dump"
    expect(info.localCommits.map((c) => c.summary)).toEqual(['add dump'])
    expect(info.undoCount).toBe(2)
  })

  it('locateFileInHistory: finds a file added and removed inside a merged branch', async () => {
    git(local, 'checkout', '-q', '-b', 'feature')
    commitFile(local, 'big.sql', 'dump\n', 'add dump')
    git(local, 'rm', '-q', 'big.sql')
    git(local, 'commit', '-q', '-m', 'remove dump')
    commitFile(local, 'more.txt', 'x\n', 'more feature work')
    git(local, 'checkout', '-q', 'main')
    commitFile(local, 'main.txt', 'm\n', 'main work')
    git(local, 'merge', '-q', '--no-ff', '--no-edit', 'feature')

    const info = await locateFileInHistory(local, 'big.sql')
    // The merge result never has the file, but push sends "add dump". It sits
    // behind the merge, which is HEAD: one first-parent undo, not four.
    expect(info.localCommits.map((c) => c.summary)).toEqual(['add dump'])
    expect(info.undoCount).toBe(1)
  })

  it.each(['added', 'modified'])('locateFileInHistory: finds a file %s by the merge resolution itself', async (change) => {
    if (change === 'modified') {
      commitFile(local, 'backup.sql', 'small\n', 'small backup')
      git(local, 'push', '-q')
    }
    git(local, 'checkout', '-q', '-b', 'feature')
    commitFile(local, 'base.txt', 'feature\n', 'feature work')
    git(local, 'checkout', '-q', 'main')
    commitFile(local, 'base.txt', 'main\n', 'main work')
    expect(() => git(local, 'merge', '--no-ff', '--no-edit', 'feature')).toThrow()

    // The rejected content exists only in the merge resolution, not in either
    // parent's history. Later work also needs undoing to get past the merge.
    writeFileSync(join(local, 'base.txt'), 'resolved\n')
    git(local, 'add', 'base.txt')
    commitFile(local, 'backup.sql', 'large dump\n', 'resolve merge with dump')
    const mergeHash = git(local, 'rev-parse', 'HEAD')
    expect(git(local, 'rev-list', '--parents', '-1', 'HEAD').split(' ')).toHaveLength(3)
    commitFile(local, 'later.txt', 'later\n', 'later work')

    const info = await locateFileInHistory(local, 'backup.sql')
    expect(info.localCommits.map((c) => c.hash)).toEqual([mergeHash])
    expect(info.undoCount).toBe(2)
    expect(info.onRemote).toBe(change === 'modified')
  })

  it('locateFileInHistory: a branch pushed without -u counts as published', async () => {
    git(local, 'checkout', '-q', '-b', 'topic')
    commitFile(local, 'big.sql', 'dump\n', 'add dump')
    expect(await isCommitPublished(local)).toBe(false)
    git(local, 'push', '-q', 'origin', 'topic')

    const info = await locateFileInHistory(local, 'big.sql')
    expect(info.upstream).toBeNull()
    expect(info.localCommits).toEqual([])
    expect(await isCommitPublished(local)).toBe(true)
  })

  it('undoUnpublishedCommit: undoes a local commit, keeping its changes staged', async () => {
    commitFile(local, 'big.sql', 'dump\n', 'add dump')
    await undoUnpublishedCommit(local, git(local, 'rev-parse', 'HEAD'))
    expect(git(local, 'log', '-1', '--format=%s')).toBe('base')
    expect(git(local, 'diff', '--cached', '--name-only')).toBe('big.sql')
  })

  it('undoUnpublishedCommit: undoes an unpublished root without deadlocking the queue', async () => {
    git(local, 'checkout', '-q', '--orphan', 'new-root')
    git(local, 'rm', '-q', '-r', '-f', '.')
    commitFile(local, 'first.txt', 'first\n', 'first commit')

    await undoUnpublishedCommit(local, git(local, 'rev-parse', 'HEAD'))

    expect(() => git(local, 'rev-parse', '--verify', 'HEAD')).toThrow()
    expect(git(local, 'diff', '--cached', '--name-only')).toBe('first.txt')
    // A following queued command must still be able to run.
    expect((await runGit(['status', '--porcelain'], local)).stdout.trim()).toBe('A  first.txt')
  })

  it('undoUnpublishedCommit: refuses once the commit was pushed after approval', async () => {
    git(local, 'checkout', '-q', '-b', 'topic')
    commitFile(local, 'big.sql', 'dump\n', 'add dump')
    const approved = git(local, 'rev-parse', 'HEAD')
    git(local, 'push', '-q', 'origin', 'topic')

    await expect(undoUnpublishedCommit(local, approved)).rejects.toThrow(/já foi enviado/)
    expect(git(local, 'rev-parse', 'HEAD')).toBe(approved)
  })

  it('undoUnpublishedCommit: refuses when HEAD moved since approval', async () => {
    commitFile(local, 'a.txt', 'a\n', 'a')
    const approved = git(local, 'rev-parse', 'HEAD')
    commitFile(local, 'b.txt', 'b\n', 'b')

    await expect(undoUnpublishedCommit(local, approved)).rejects.toThrow(/mudou desde a aprovação/)
    expect(git(local, 'log', '-1', '--format=%s')).toBe('b')
  })

  const REFUSED = /mudou desde que o cartão foi montado/
  const staged = (cwd: string): string => git(cwd, 'diff', '--cached', '--name-only')

  it('readCommitTarget: names the exact commit without touching the index', async () => {
    writeFileSync(join(local, 'a.txt'), 'a\n')
    const target = await readCommitTarget(local, ['a.txt'])
    expect(target).toMatchObject({ branch: 'main', head: git(local, 'rev-parse', 'HEAD'), paths: ['a.txt'] })
    expect(target.tree).toMatch(/^[0-9a-f]{40,64}$/)
    expect(staged(local)).toBe('')
  })

  it('commit: stages the approved paths and lands when nothing moved', async () => {
    writeFileSync(join(local, 'a.txt'), 'a\n')
    writeFileSync(join(local, 'not-listed.txt'), 'x\n')
    const target = await readCommitTarget(local, ['a.txt'])
    await commit('add a', '', local, target)
    expect(git(local, 'log', '-1', '--format=%s')).toBe('add a')
    expect(git(local, 'rev-parse', 'HEAD^{tree}')).toBe(target.tree)
    expect(git(local, 'status', '--porcelain')).toBe('?? not-listed.txt')
  })

  it('commit: commits what was staged when the card lists the staged files', async () => {
    writeFileSync(join(local, 'a.txt'), 'a\n')
    git(local, 'add', 'a.txt')
    const target = await readCommitTarget(local, [])
    await commit('add a', '', local, target)
    expect(git(local, 'rev-parse', 'HEAD^{tree}')).toBe(target.tree)
  })

  it('commit: lands on an unborn branch approved with no HEAD', async () => {
    git(local, 'checkout', '-q', '--orphan', 'new-root')
    git(local, 'rm', '-q', '-r', '-f', '.')
    writeFileSync(join(local, 'first.txt'), 'first\n')
    const target = await readCommitTarget(local, ['first.txt'])
    expect(target).toMatchObject({ branch: 'new-root', head: '' })
    await commit('first', '', local, target)
    expect(git(local, 'log', '-1', '--format=%s')).toBe('first')
  })

  it('commit: concludes an approved merge with the message git prepared', async () => {
    git(local, 'checkout', '-q', '-b', 'topic')
    commitFile(local, 't.txt', 't\n', 'topic work')
    git(local, 'checkout', '-q', 'main')
    git(local, 'merge', '-q', '--no-ff', '--no-commit', 'topic')
    await commit('', '', local, await readCommitTarget(local, []))
    expect(git(local, 'log', '-1', '--format=%p').split(' ')).toHaveLength(2)
  })

  it('commit: refuses after a branch switch made while the card waited, staging nothing', async () => {
    writeFileSync(join(local, 'a.txt'), 'a\n')
    const target = await readCommitTarget(local, ['a.txt'])
    git(local, 'checkout', '-q', '-b', 'other-branch')

    await expect(commit('add a', '', local, target)).rejects.toThrow(REFUSED)
    expect(git(local, 'log', '-1', '--format=%s')).toBe('base')
    expect(staged(local)).toBe('')
  })

  it('commit: refuses after a pull moved HEAD while the card waited', async () => {
    commitFile(other, 'remote.txt', 'r\n', 'from other')
    git(other, 'push', '-q', 'origin', 'main')
    writeFileSync(join(local, 'a.txt'), 'a\n')
    const target = await readCommitTarget(local, ['a.txt'])
    git(local, 'pull', '-q', '--ff-only', 'origin', 'main')

    await expect(commit('add a', '', local, target)).rejects.toThrow(REFUSED)
    expect(git(local, 'log', '-1', '--format=%s')).toBe('from other')
    expect(staged(local)).toBe('')
  })

  it('commit: refuses when a listed file was edited after the card was built', async () => {
    writeFileSync(join(local, 'a.txt'), 'a\n')
    const target = await readCommitTarget(local, ['a.txt'])
    writeFileSync(join(local, 'a.txt'), 'a\nTOKEN=secret\n')

    await expect(commit('add a', '', local, target)).rejects.toThrow(REFUSED)
    expect(git(local, 'log', '-1', '--format=%s')).toBe('base')
    expect(staged(local)).toBe('')
  })

  it('commit: refuses when something else was staged after the card was built', async () => {
    writeFileSync(join(local, 'a.txt'), 'a\n')
    git(local, 'add', 'a.txt')
    const target = await readCommitTarget(local, [])
    writeFileSync(join(local, '.env'), 'TOKEN=secret\n')
    git(local, 'add', '.env')

    await expect(commit('add a', '', local, target)).rejects.toThrow(REFUSED)
    expect(git(local, 'log', '-1', '--format=%s')).toBe('base')
  })

  it('commit: the guard sees the approved content before anything is staged, and its refusal stages nothing', async () => {
    writeFileSync(join(local, 'a.txt'), 'a\n')
    const target = await readCommitTarget(local, ['a.txt'])
    let seen = ''
    const guard = async (indexEnv: Record<string, string>): Promise<void> => {
      seen = (await readGit(['diff', '--cached', '--name-only'], local, indexEnv)).stdout.trim()
      throw new Error('blocked by guard')
    }

    await expect(commit('add a', '', local, target, guard)).rejects.toThrow('blocked by guard')
    expect(seen).toBe('a.txt')
    expect(staged(local)).toBe('')
  })

  it('locateFileInHistory: a file already on the upstream', async () => {
    const info = await locateFileInHistory(local, 'base.txt')
    expect(info.localCommits).toEqual([])
    expect(info.undoCount).toBe(0)
    expect(info.onRemote).toBe(true)
    expect(info.existsOnDisk).toBe(true)
    expect(info.inIndex).toBe(true)
  })
})

describe('parseStatusBranchHeader', () => {
  it('keeps dotted branch names and the upstream that follows ...', () => {
    expect(parseStatusBranchHeader('## feature/1.2.3...origin/feature/1.2.3 [ahead 1, behind 2]')).toEqual({
      branch: 'feature/1.2.3',
      upstream: 'origin/feature/1.2.3',
      ahead: 1,
      behind: 2
    })
    expect(parseStatusBranchHeader('## No commits yet on main')).toMatchObject({ branch: 'main', upstream: null })
  })

  it('does not turn a detached HEAD into a branch named HEAD', () => {
    expect(parseStatusBranchHeader('## HEAD (no branch)')).toEqual({
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0
    })
  })
})

describe('detached HEAD and symlink reads', () => {
  let repo: string

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'ogd-status-'))
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'config', 'user.name', 'Test')
    git(repo, 'config', 'user.email', 'test@example.com')
    commitFile(repo, 'a.txt', 'a\n', 'initial')
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  it('tells a repository without origin from a folder git cannot read, when asked to', async () => {
    expect(await getRemoteUrl(repo, 'origin', true)).toBeNull()
    const plain = mkdtempSync(join(tmpdir(), 'ogd-plain-'))
    try {
      // Outside any repository (the temp folder is not in one): exit 128, not "no such remote".
      await expect(getRemoteUrl(plain, 'origin', true)).rejects.toThrow()
      expect(await getRemoteUrl(plain)).toBeNull()
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
  })

  it('reports no branch when HEAD is detached', async () => {
    git(repo, 'checkout', '-q', '--detach')
    expect((await getStatus(repo)).branch).toBeNull()
  })

  it('reads a file inside the repo and refuses a link that leaves it', async () => {
    expect(await readRepoFile(repo, 'a.txt')).toBe('a\n')
    const outside = mkdtempSync(join(tmpdir(), 'ogd-outside-'))
    try {
      writeFileSync(join(outside, 'secret.txt'), 'secret')
      symlinkSync(outside, join(repo, 'leak'), process.platform === 'win32' ? 'junction' : 'dir')
      await expect(readRepoFile(repo, 'leak/secret.txt')).rejects.toThrow(/fica fora do repositório/)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('checks out origin/feature as feature, and upstream/main beside an existing main', async () => {
    git(repo, 'remote', 'add', 'origin', repo)
    git(repo, 'remote', 'add', 'upstream', repo)
    git(repo, 'update-ref', 'refs/remotes/origin/feature', 'HEAD')
    git(repo, 'update-ref', 'refs/remotes/upstream/main', 'HEAD')

    expect((await checkoutRemoteBranch('origin/feature', repo)).switched).toBe(true)
    expect(git(repo, 'branch', '--show-current')).toBe('feature')

    git(repo, 'checkout', '-q', 'main')
    expect((await checkoutRemoteBranch('upstream/main', repo)).switched).toBe(true)
    expect(git(repo, 'branch', '--show-current')).toBe('upstream/main')
    // The short name is ambiguous with the local branch, so git prints
    // remotes/upstream/main. The upstream ref itself is still the remote one.
    expect(git(repo, 'rev-parse', '@{upstream}')).toBe(git(repo, 'rev-parse', 'refs/remotes/upstream/main'))
    expect((await getStatus(repo)).branch).toBe('upstream/main')
    expect(git(repo, 'rev-parse', 'main')).toBe(git(repo, 'rev-parse', 'upstream/main'))
  })
})
