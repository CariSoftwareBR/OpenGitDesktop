import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { scanForRepositories } from '../src/main/repoScan'

describe('scanForRepositories', () => {
  it('stops at 200 for a list to pick from, and finds them all when asked to', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ogd-scan-'))
    try {
      for (let i = 0; i < 205; i++) mkdirSync(join(root, `repo-${i}`, '.git'), { recursive: true })

      expect(await scanForRepositories(root)).toHaveLength(200)
      expect(await scanForRepositories(root, 2, Infinity)).toHaveLength(205)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
