/**
 * Settings live in the Rust backend (src-tauri/src/settings.rs), which also
 * runs the fresh-install and old-language checks at startup. These are the
 * calls the TypeScript backend still makes.
 */
import { invokeRust } from './desktop'
import type { AppSettings } from '../shared/settings'

export function getSettings(): Promise<AppSettings> {
  return invokeRust('settings:get')
}

export function setAppSettings(partial: Partial<AppSettings>): Promise<AppSettings> {
  return invokeRust('settings:setAppSettings', partial)
}
