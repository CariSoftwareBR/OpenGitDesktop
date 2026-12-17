import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

const userData = mkdtempSync(join(tmpdir(), 'ogd-credentials-'))
const backend = vi.fn(() => 'gnome_libsecret')

// Reversible stand-in for the OS encryption: enough to round-trip a secret.
vi.mock('../src/main/desktop', () => ({
  app: { getPath: () => userData },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => backend(),
    encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (blob: Buffer) => ({ result: blob.toString('utf8'), shouldReEncrypt: false })
  }
}))

const { getSecret, saveSecret } = await import('../src/main/credentials')
const storeFile = join(userData, 'secrets.json')
const platform = process.platform

afterEach(() => {
  rmSync(storeFile, { force: true })
  Object.defineProperty(process, 'platform', { value: platform })
})
afterAll(() => rmSync(userData, { recursive: true, force: true }))

describe('credential store', () => {
  it('starts empty when the file does not exist yet', async () => {
    await saveSecret('github.com', 'token-1')
    expect(await getSecret('github.com')).toBe('token-1')
  })

  it('refuses to save over a corrupted store instead of wiping the other secrets', async () => {
    writeFileSync(storeFile, '{"openai": "YmxvYg==", ')
    await expect(saveSecret('github.com', 'token-1')).rejects.toThrow('corrompido')
    expect(readFileSync(storeFile, 'utf8')).toBe('{"openai": "YmxvYg==", ')
  })

  it('refuses the Linux plain-text fallback backend', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    backend.mockReturnValueOnce('basic_text')
    await expect(saveSecret('github.com', 'token-1')).rejects.toThrow()
  })
})
