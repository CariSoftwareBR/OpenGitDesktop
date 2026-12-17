import { app, safeStorage } from './desktop'
import { join } from 'path'
import { readFile, writeFile, mkdir, rename } from 'fs/promises'
import { tMain } from './i18n'

// Single cross-platform secret store: safeStorage uses Credential Manager on
// Windows, Keychain on macOS and libsecret (Secret Service) on Linux under
// the hood. This replaces HelloKeyProtector.cs + WindowsCredentialStore.cs
// with one code path for all three OSes.
const STORE_FILE = () => join(app.getPath('userData'), 'secrets.json')
const STORE_LOCK_KEY = 'secrets.json'

type SecretMap = Record<string, string> // key -> base64-encoded encrypted blob

const locks = new Map<string, Promise<unknown>>()

function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const next = previous.then(task, task)
  locks.set(
    key,
    next.catch(() => undefined)
  )
  return next
}

// Only a missing file is an empty store. Anything else (unreadable, not
// JSON) throws: read as empty, the next save would wipe every stored secret.
async function readStore(): Promise<SecretMap> {
  let raw: string
  try {
    raw = await readFile(STORE_FILE(), 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
  let store: unknown
  try {
    store = JSON.parse(raw)
  } catch {
    store = null
  }
  if (!store || typeof store !== 'object' || Array.isArray(store)) throw new Error(tMain().secrets.storeCorrupt(STORE_FILE()))
  return store as SecretMap
}

// Temp file + rename: a crash mid-write must not leave a truncated
// secrets.json, which readStore() would read as empty — and the next save
// would then persist that, dropping every other stored token and key.
async function writeStore(store: SecretMap): Promise<void> {
  await mkdir(app.getPath('userData'), { recursive: true })
  const target = STORE_FILE()
  const temp = `${target}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify(store, null, 2), 'utf-8')
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(temp, target)
      return
    } catch (err) {
      // Windows: antivirus/indexer can briefly hold the target open.
      const code = (err as NodeJS.ErrnoException).code
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt))
    }
  }
}

// The synchronous safeStorage calls are deprecated since Electron 45 and gone
// in 46. The async ones read blobs the sync API wrote, so stored tokens and
// keys survive the switch without a migration step.
async function requireEncryption(): Promise<void> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error(tMain().secrets.encryptionUnavailable)
  }
}

export async function saveSecret(key: string, value: string): Promise<void> {
  await requireEncryption()
  // Linux without a keyring: Electron falls back to a fixed, public key, so
  // the "encrypted" blob is plain text to anyone who can read the file. Only
  // new writes are refused: secrets saved earlier must stay readable.
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
    throw new Error(tMain().secrets.encryptionUnavailable)
  }
  const blob = (await safeStorage.encryptStringAsync(value)).toString('base64')
  return withLock(STORE_LOCK_KEY, async () => {
    const store = await readStore()
    store[key] = blob
    await writeStore(store)
  })
}

export async function getSecret(key: string): Promise<string | null> {
  return withLock(STORE_LOCK_KEY, async () => {
    const store = await readStore()
    const blob = store[key]
    if (!blob) return null
    await requireEncryption()
    let decrypted: { result: string; shouldReEncrypt: boolean }
    try {
      decrypted = await safeStorage.decryptStringAsync(Buffer.from(blob, 'base64'))
    } catch (err) {
      throw new Error(
        tMain().secrets.decryptFailed(key, err instanceof Error ? err.message : String(err)),
        { cause: err }
      )
    }
    // The OS key rotated (or a stronger one exists): store the secret again
    // under it. Best effort — the value already read is what matters now.
    if (decrypted.shouldReEncrypt) {
      try {
        store[key] = (await safeStorage.encryptStringAsync(decrypted.result)).toString('base64')
        await writeStore(store)
      } catch {
        // keep the old blob; it still decrypts
      }
    }
    return decrypted.result
  })
}

export async function deleteSecret(key: string): Promise<void> {
  return withLock(STORE_LOCK_KEY, async () => {
    const store = await readStore()
    delete store[key]
    await writeStore(store)
  })
}
