/**
 * The secret store lives in the Rust backend (src-tauri/src/credentials.rs).
 * These reach every key, GitHub tokens included, for the TypeScript backend
 * modules not yet moved there; the UI's own channels (secrets:*) reach only
 * the AI keys. Removed once nothing here needs a token.
 */
import { invokeRust } from './desktop'

export function getSecret(key: string): Promise<string | null> {
  return invokeRust('credentials:get', key)
}

export function saveSecret(key: string, value: string): Promise<void> {
  return invokeRust('credentials:save', key, value)
}

export function deleteSecret(key: string): Promise<void> {
  return invokeRust('credentials:delete', key)
}
