/**
 * The bridge between preload's `window.api` and the Rust backend
 * (src-tauri/src/ipc.rs). The backend names catalog messages instead of
 * writing them (src-tauri/src/error.rs); they are rendered here, in the
 * language the user picked, which is the one thing this layer owns.
 */
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { effectiveLocale, getMessages, resolveLocale, type LanguagePreference, type Locale, type Messages } from '../shared/i18n'
import type { AppSettings } from '../shared/settings'

// --- Language ------------------------------------------------------------------

let locale: Locale = 'pt-BR'

function tMain(): Messages['main'] {
  return getMessages(locale).main
}

/** The OS language list first; navigator.language covers platforms that give none. */
function systemLocale(): Locale {
  const navigator = globalThis.navigator
  return resolveLocale([...(navigator?.languages ?? []), navigator?.language ?? 'en-US'])
}

function applyLanguagePreference(preference: LanguagePreference): void {
  locale = effectiveLocale(preference, systemLocale())
}

// --- Messages --------------------------------------------------------------------

interface RustMessage {
  $t: string
  args: unknown[]
}

function isRustMessage(value: unknown): value is RustMessage {
  return typeof value === 'object' && value !== null && typeof (value as RustMessage).$t === 'string'
}

/** The message in the user's language: its path under `main` in the catalog, called with its arguments. */
function renderMessage({ $t: key, args }: RustMessage): string {
  const entry = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tMain())
  if (typeof entry === 'function') return String(entry(...(args ?? []).map(renderMessages)))
  return typeof entry === 'string' ? entry : key
}

/** Replaces every message in a result or an event by its text. */
export function renderMessages<T>(value: T): T {
  if (isRustMessage(value)) return renderMessage(value) as T
  if (Array.isArray(value)) return value.map(renderMessages) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderMessages(item)])) as T
  }
  return value
}

/**
 * Text the backend writes in the user's language rather than shows (a commit
 * message, what replaces a secret sent to an AI provider): the argument index
 * the Rust side reads it from (src-tauri/src/git/repo.rs, src-tauri/src/ai/mod.rs).
 */
const LOCALIZED_ARGS: Record<string, [number, (t: Messages['main']) => string]> = {
  'git:initialCommit': [1, (t) => t.publish.initialCommitMessage],
  'ai:sendChatRequest': [5, (t) => t.ai.sensitiveOmitted],
  'ai:sendToolAwareChatRequest': [5, (t) => t.ai.sensitiveOmitted]
}

function withLocalizedArgs(channel: string, args: unknown[]): unknown[] {
  const localized = LOCALIZED_ARGS[channel]
  if (!localized) return args
  const [index, text] = localized
  // Optional arguments left out travel as null, as JSON has no undefined.
  const full = Array.from({ length: Math.max(args.length, index) }, (_, i) => args[i] ?? null)
  full[index] = text(tMain())
  return full
}

/** A channel of the Rust backend, its messages rendered and its errors thrown as Error. */
export function invokeRust<T>(channel: string, ...args: unknown[]): Promise<T> {
  return callRust<T>(channel, args, false)
}

/** `byAssistant`: the user's rules for the assistant apply (src-tauri/src/ai_rules.rs). */
async function callRust<T>(channel: string, args: unknown[], byAssistant: boolean): Promise<T> {
  let result: unknown
  try {
    result = await invoke('ipc', { channel, args: withLocalizedArgs(channel, args), byAssistant })
  } catch (err) {
    if (err instanceof Error) throw err
    if (isRustMessage(err)) throw new Error(renderMessage(err), { cause: err })
    const message = (err as { message?: unknown } | null)?.message
    throw new Error(typeof message === 'string' ? message : String(err), { cause: err })
  }
  return renderMessages(result) as T
}

/** The channels about the language, which this layer owns; everything else is Rust's. */
async function invokeChannel(channel: string, args: unknown[], byAssistant = false): Promise<unknown> {
  // listen() is asynchronous: a listener added just before this call (the
  // progress of the work it starts) is in place before the backend emits.
  await Promise.allSettled(subscriptions.values())
  switch (channel) {
    case 'settings:getSystemLocale':
      return systemLocale()
    case 'settings:setAppSettings': {
      const partial = args[0] as Partial<AppSettings>
      const next = await invokeRust<AppSettings>(channel, partial)
      if (partial.language) applyLanguagePreference(next.language)
      return next
    }
    default:
      return callRust(channel, args, byAssistant)
  }
}

// --- What preload's window.api is built on -----------------------------------------

export type IpcRendererEvent = Record<string, never>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Listener = (event: IpcRendererEvent, ...args: any[]) => void

const listeners = new Map<string, Listener[]>()
// Events the Rust backend emits (Ctx::emit): one subscription per channel.
const subscriptions = new Map<string, Promise<UnlistenFn>>()

export const ipcRenderer = {
  invoke: (channel: string, ...args: unknown[]): Promise<unknown> => invokeChannel(channel, args),
  invokeAsAssistant: (channel: string, ...args: unknown[]): Promise<unknown> => invokeChannel(channel, args, true),
  on(channel: string, listener: Listener): void {
    listeners.set(channel, [...(listeners.get(channel) ?? []), listener])
    if (subscriptions.has(channel)) return
    subscriptions.set(
      channel,
      listen(channel, ({ payload }) => {
        const rendered = renderMessages(payload)
        for (const each of listeners.get(channel) ?? []) each({}, rendered)
      })
    )
  },
  removeListener(channel: string, listener: Listener): void {
    const remaining = (listeners.get(channel) ?? []).filter((each) => each !== listener)
    listeners.set(channel, remaining)
    if (remaining.length > 0) return
    const subscription = subscriptions.get(channel)
    subscriptions.delete(channel)
    void subscription?.then((unlisten) => unlisten())
  }
}

export const contextBridge = {
  exposeInMainWorld(key: string, api: unknown): void {
    Object.assign(globalThis, { [key]: api })
  }
}

/** Before any message is rendered: the language the user picked. */
export async function startBridge(): Promise<void> {
  try {
    applyLanguagePreference((await invokeRust<AppSettings>('settings:get')).language)
  } catch (err) {
    console.error('Failed to load the language preference:', err)
  }
}
