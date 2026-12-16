import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { createBaseFolder, inspectBaseFolder } from '../src/main/baseFolder'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ogd-base-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('inspectBaseFolder', () => {
  it('finds the repositories in a folder and leaves no write probe behind', async () => {
    await mkdir(join(root, 'acme', 'site', '.git'), { recursive: true })
    await mkdir(join(root, 'notes'))
    const check = await inspectBaseFolder(root)
    expect(check).toMatchObject({ exists: true, notFolder: false, writable: true, isRepository: false })
    expect(check.repositories).toEqual([join(root, 'acme', 'site')])
    expect(await readdir(root)).toEqual(['acme', 'notes'])
  })

  it('checks a missing folder against the parent it would be created in', async () => {
    const check = await inspectBaseFolder(join(root, 'new', 'deeper'))
    expect(check).toMatchObject({ exists: false, notFolder: false, writable: true, repositories: [] })
  })

  it('refuses a file and a folder that is a repository itself', async () => {
    await writeFile(join(root, 'file.txt'), '')
    expect(await inspectBaseFolder(join(root, 'file.txt'))).toMatchObject({ notFolder: true, writable: false })
    await mkdir(join(root, 'repo', '.git'), { recursive: true })
    expect(await inspectBaseFolder(join(root, 'repo'))).toMatchObject({ isRepository: true, repositories: [] })
  })

  it('creates the folder with its parents', async () => {
    await createBaseFolder(join(root, 'a', 'b'))
    expect((await inspectBaseFolder(join(root, 'a', 'b'))).exists).toBe(true)
  })
})
