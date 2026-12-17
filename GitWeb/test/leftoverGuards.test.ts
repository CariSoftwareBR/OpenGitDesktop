import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toIgnorePattern } from '../src/renderer/src/lib/path'

vi.mock('../src/main/desktop', () => ({ shell: { trashItem: vi.fn() } }))
vi.mock('../src/main/credentials', () => ({ getSecret: vi.fn(async () => null) }))

const { addToGitIgnore, listStashes, popStash, dropStash } = await import('../src/main/gitProcess')

const github = { getPullRequest: vi.fn(), mergePullRequest: vi.fn(async () => undefined), listPullRequests: vi.fn(async () => []) }
vi.stubGlobal('window', { api: { github, git: {} } })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
const { usePullRequestStore } = await import('../src/renderer/src/store/pullRequestStore')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function isIgnored(cwd: string, path: string): boolean {
  try {
    git(cwd, 'check-ignore', '-q', '--', path)
    return true
  } catch {
    return false
  }
}

let repo: string

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'ogd-leftover-'))
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'core.autocrlf', 'false')
})

afterEach(() => {
  rmSync(repo, { recursive: true, force: true })
})

describe('toIgnorePattern', () => {
  // check-ignore matches names, existing or not: * and ? cannot even be file names on Windows.
  it('ignores exactly the named file, glob characters and all', async () => {
    await addToGitIgnore(repo, ['file[1].txt', 'a*b.txt', '#notes.txt', 'q?.txt'].map(toIgnorePattern))
    expect(isIgnored(repo, 'file[1].txt')).toBe(true)
    expect(isIgnored(repo, 'file1.txt')).toBe(false)
    expect(isIgnored(repo, 'a*b.txt')).toBe(true)
    expect(isIgnored(repo, 'aXb.txt')).toBe(false)
    expect(isIgnored(repo, '#notes.txt')).toBe(true)
    expect(isIgnored(repo, 'q?.txt')).toBe(true)
    expect(isIgnored(repo, 'qq.txt')).toBe(false)
  })

  it('still turns Windows separators into /', async () => {
    await addToGitIgnore(repo, ['logs\\app.log'])
    expect(isIgnored(repo, 'logs/app.log')).toBe(true)
  })
})

describe('stash actions', () => {
  beforeEach(() => {
    writeFileSync(join(repo, 'a.txt'), 'base\n')
    git(repo, 'add', 'a.txt')
    git(repo, 'commit', '-q', '-m', 'base')
    for (const n of ['one', 'two']) {
      writeFileSync(join(repo, 'a.txt'), `${n}\n`)
      git(repo, 'stash', 'push', '-q', '-m', n)
    }
  })

  it('refuses when stash@{n} names another stash by now, and runs when it does not', async () => {
    const [, one] = await listStashes(repo)
    expect(one.message).toContain('one')
    // Another stash created meanwhile (a terminal, another tool): "one" is stash@{2} now.
    writeFileSync(join(repo, 'a.txt'), 'three\n')
    git(repo, 'stash', 'push', '-q', '-m', 'three')

    await expect(dropStash(repo, one.ref, one.hash)).rejects.toThrow()
    expect((await listStashes(repo)).map((s) => s.message.split(': ').pop())).toEqual(['three', 'two', 'one'])

    const fresh = (await listStashes(repo)).find((s) => s.hash === one.hash)
    await popStash(repo, fresh?.ref ?? '', fresh?.hash)
    expect((await listStashes(repo)).map((s) => s.message.split(': ').pop())).toEqual(['three', 'two'])
  })
})

describe('merging from the Pull Requests screen', () => {
  const pr = { number: 7, title: 'x', state: 'open', merged: false, headSha: 'aaa', headRef: 'f', baseRef: 'main' }

  beforeEach(() => {
    vi.clearAllMocks()
    usePullRequestStore.setState({
      remote: { host: 'github.com', owner: 'acme', repo: 'site' },
      user: { login: 'me' },
      pullRequests: [pr],
      detail: { pr, files: [], comments: [], selectedFile: null }
    } as never)
  })

  it('pins the head the screen showed', async () => {
    github.getPullRequest.mockResolvedValue(pr)
    await usePullRequestStore.getState().merge('merge', undefined, undefined)
    expect(github.mergePullRequest).toHaveBeenCalledWith('github.com', 'acme', 'site', 7, 'merge', undefined, undefined, 'aaa')
  })

  it('stops when the PR got new commits since it was opened', async () => {
    github.getPullRequest.mockResolvedValue({ ...pr, headSha: 'bbb' })
    await usePullRequestStore.getState().merge('merge', undefined, undefined)
    expect(github.mergePullRequest).not.toHaveBeenCalled()
    expect(usePullRequestStore.getState().error).toContain('#7')
  })
})
