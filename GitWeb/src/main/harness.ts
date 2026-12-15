import { spawn } from 'child_process'
import { constants } from 'fs'
import { access, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { homedir, tmpdir } from 'os'
import { delimiter, join, win32 } from 'path'
import {
  HARNESS_IDS,
  HARNESS_NAMES,
  normalizeReasoningEffort,
  type DetectedHarness,
  type HarnessId,
  type ResolvedAiConfig
} from '../shared/ai'
import type { ChatMessage } from '../shared/aiChat'
import { killProcessTree } from './gitProcess'
import { tMain } from './i18n'

// Agent CLIs the user already has installed and signed in to (Claude Code,
// Codex, opencode, Cursor, GitHub Copilot, Antigravity) used as an AI provider:
// each request runs the CLI once in its non-interactive mode, with the prompt on
// stdin and the answer read from its JSON output. The harness's own tools are
// switched off — anything that touches the repository goes through the app's
// tools and their approval cards, via the textual tool-calling protocol
// (aiProxy answers native tools with a 501).

export type HarnessOutcome = { ok: true; content: string } | { ok: false; statusCode?: number; message: string }

const COMMANDS: Record<HarnessId, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  opencode: 'opencode',
  cursor: 'cursor-agent',
  copilot: 'copilot',
  antigravity: 'agy'
}
/** Aliases Claude Code resolves to the latest model of each family. */
const CLAUDE_CODE_MODELS = ['fable', 'opus', 'sonnet', 'haiku']
const OPENCODE_AGENT = 'opengitdesktop'
const VERSION_TIMEOUT_MS = 10_000

// An app opened from the Dock or the Start menu may not get the PATH a
// terminal sets up, so the usual install folders are searched too.
function searchDirs(): string[] {
  const home = homedir()
  const extra = [join(home, '.local', 'bin'), join(home, '.opencode', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  if (process.platform === 'win32' && process.env.APPDATA) extra.push(join(process.env.APPDATA, 'npm'))
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    extra.push(join(process.env.LOCALAPPDATA, 'cursor-agent'), join(process.env.LOCALAPPDATA, 'agy', 'bin'))
  }
  return [...(process.env.PATH ?? '').split(delimiter).filter(Boolean), ...extra]
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false
    if (process.platform !== 'win32') await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * What an npm `.cmd` shim launches: an .exe (`"%dp0%\node_modules\…\opencode.exe" %*`)
 * or a script it hands to node (`"%_prog%" "%dp0%\node_modules\…\codex.js" %*`).
 * Node refuses to spawn a .cmd without a shell, and a shell would parse the
 * prompt's arguments, so the target is run directly instead.
 */
export function npmShimTarget(shimPath: string, shimContent: string): string | null {
  // Shims that run a script first look for a node.exe beside them (`IF EXIST "%dp0%\node.exe"`): that is not the target.
  const targets = [...shimContent.matchAll(/"%dp0%\\?([^"]+?\.(?:exe|c?js|mjs))"/gi)]
    .map((m) => m[1])
    .filter((target) => target.toLowerCase() !== 'node.exe')
  // A .cmd shim only exists on Windows, so its paths follow Windows rules wherever this runs.
  return targets.length > 0 ? win32.join(win32.dirname(shimPath), targets[targets.length - 1]) : null
}

/**
 * The newest of the version folders the Cursor CLI installs beside its `.cmd`
 * (`2026.12.10-bbb5732` or `2026.12.10-14-03-59-bbb5732`), as its own launcher picks it.
 */
export function latestCursorVersion(names: string[]): string | null {
  const keyed = names.flatMap((name) => {
    const m = /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-(\d{2})-(\d{2})-(\d{2}))?-[a-f0-9]+$/.exec(name)
    if (!m) return []
    const key = [m[1], m[2].padStart(2, '0'), m[3].padStart(2, '0'), m[4] ?? '00', m[5] ?? '00', m[6] ?? '00'].join('')
    return [{ name, key }]
  })
  keyed.sort((a, b) => b.key.localeCompare(a.key))
  return keyed[0]?.name ?? null
}

/** A program to spawn, with the arguments that come before the harness's own. */
interface Launch {
  file: string
  args: string[]
  /** Shown in the settings: the program itself, not the node that runs a script. */
  path: string
}

async function cursorLaunch(dir: string): Promise<Launch | null> {
  const versions = join(dir, 'versions')
  const entries = await readdir(versions, { withFileTypes: true }).catch(() => [])
  const latest = latestCursorVersion(entries.filter((e) => e.isDirectory()).map((e) => e.name))
  if (!latest) return null
  const node = join(versions, latest, 'node.exe')
  const script = join(versions, latest, 'index.js')
  if (!(await isExecutableFile(node)) || !(await isExecutableFile(script))) return null
  return { file: node, args: [script], path: script }
}

async function findExecutable(command: string): Promise<Launch | null> {
  const names = process.platform === 'win32' ? [`${command}.exe`, `${command}.cmd`] : [command]
  for (const dir of searchDirs()) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (!(await isExecutableFile(candidate))) continue
      if (!candidate.toLowerCase().endsWith('.cmd')) return { file: candidate, args: [], path: candidate }
      const target = npmShimTarget(candidate, await readFile(candidate, 'utf8').catch(() => ''))
      if (!target) {
        // The Cursor CLI's .cmd goes through PowerShell to versions\<newest>\node.exe index.js.
        const cursor = command === COMMANDS.cursor ? await cursorLaunch(dir) : null
        if (cursor) return cursor
        continue
      }
      if (!(await isExecutableFile(target))) continue
      if (target.toLowerCase().endsWith('.exe')) return { file: target, args: [], path: target }
      // The node.exe npm may ship beside the shim, as the shim itself prefers it.
      const bundledNode = join(dir, 'node.exe')
      const node = (await isExecutableFile(bundledNode)) ? bundledNode : (await findExecutable('node'))?.file
      if (node) return { file: node, args: [target], path: target }
    }
  }
  return null
}

interface ProcessResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

function runProcess(
  file: string,
  args: string[],
  options: { input?: string; cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number; label: string }
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new DOMException(tMain().network.cancelled, 'AbortError'))
      return
    }
    const child = spawn(file, args, { cwd: options.cwd, env: options.env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      action()
    }
    const onAbort = (): void => {
      killProcessTree(child)
      finish(() => reject(new DOMException(tMain().network.cancelled, 'AbortError')))
    }
    const timer = setTimeout(() => {
      killProcessTree(child)
      finish(() => reject(new Error(tMain().network.requestTimedOut(options.label, options.timeoutMs / 1000))))
    }, options.timeoutMs)
    options.signal?.addEventListener('abort', onAbort)

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    child.on('error', (err) => finish(() => reject(err)))
    child.on('close', (exitCode) => finish(() => resolve({ exitCode, stdout, stderr })))
    // A CLI that exits before reading stdin makes the write fail with EPIPE;
    // its exit code and output already say what went wrong.
    child.stdin.on('error', () => undefined)
    child.stdin.end(options.input ?? '')
  })
}

export async function detectHarnesses(): Promise<DetectedHarness[]> {
  const found = await Promise.all(
    HARNESS_IDS.map(async (id): Promise<DetectedHarness | null> => {
      const launch = await findExecutable(COMMANDS[id])
      if (!launch) return null
      try {
        const result = await runProcess(launch.file, [...launch.args, '--version'], {
          timeoutMs: VERSION_TIMEOUT_MS,
          label: HARNESS_NAMES[id]
        })
        if (result.exitCode !== 0) return null
        return { id, path: launch.path, version: result.stdout.trim().split(/\r?\n/)[0] ?? '' }
      } catch {
        return null
      }
    })
  )
  return found.filter((h): h is DetectedHarness => h !== null)
}

/**
 * The system messages become the harness's system prompt; the rest goes on
 * stdin — the message itself when there is only one, otherwise the whole
 * conversation as a transcript, since each request is a fresh CLI run.
 */
export function buildHarnessPrompt(messages: ChatMessage[]): { system: string; prompt: string } {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n')
  const conversation = messages.filter((m) => m.role !== 'system')
  if (conversation.length === 1 && conversation[0].role === 'user') return { system, prompt: conversation[0].content }

  const turns = conversation.map((m) => {
    const heading = m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : `Tool result (${m.toolName ?? 'tool'})`
    return `### ${heading}\n${m.content}`
  })
  return {
    system,
    prompt: ['The conversation so far, oldest first. Reply as the assistant to the last user message.', ...turns].join('\n\n')
  }
}

/** `claude -p --output-format json` prints one result object. */
export function parseClaudeCodeOutput(stdout: string): HarnessOutcome | null {
  const line = stdout
    .trim()
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.trim().startsWith('{'))
  if (!line) return null
  let json: { type?: string; is_error?: boolean; result?: unknown; subtype?: string; api_error_status?: unknown }
  try {
    json = JSON.parse(line)
  } catch {
    return null
  }
  if (json.type !== 'result') return null
  const result = typeof json.result === 'string' ? json.result : ''
  if (json.is_error) {
    const status = Number(json.api_error_status)
    return { ok: false, statusCode: Number.isFinite(status) && status > 0 ? status : undefined, message: result || json.subtype || 'error' }
  }
  return { ok: true, content: result }
}

/**
 * `opencode run --format json` prints one event per line. The answer is the
 * text of the last assistant message: earlier steps hold what the model said
 * before a tool call (rejected here, since no permission is granted).
 */
export function parseOpencodeOutput(stdout: string): HarnessOutcome | null {
  const texts = new Map<string, string>()
  let lastWithText = ''
  let seenEvent = false
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue
    let event: { type?: string; error?: { message?: string; status?: number }; part?: { messageID?: string; text?: string } }
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    seenEvent = true
    if (event.type === 'error') {
      return { ok: false, statusCode: event.error?.status, message: event.error?.message ?? 'error' }
    }
    if (event.type === 'text' && event.part?.text) {
      const id = event.part.messageID ?? ''
      texts.set(id, (texts.get(id) ?? '') + event.part.text)
      lastWithText = id
    }
  }
  return seenEvent ? { ok: true, content: (texts.get(lastWithText) ?? '').trim() } : null
}

/**
 * `codex exec --json` prints one event per line. Codex spreads one reply over
 * several agent messages ("I'll list the branches." … then the `<tool_call>`
 * block), so the answer is all of them, in order. An `error` item is only a
 * warning (code mode switched off, unknown model metadata), and so is a
 * top-level `error` when the turn still completes ("Reconnecting... 1/5").
 */
export function parseCodexOutput(stdout: string): HarnessOutcome | null {
  const parts: string[] = []
  let seenEvent = false
  let completed = false
  let lastError: string | null = null
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue
    let event: { type?: string; message?: string; error?: { message?: string }; item?: { type?: string; text?: string } }
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    seenEvent = true
    if (event.type === 'turn.failed') return { ok: false, message: event.error?.message ?? 'error' }
    if (event.type === 'error') lastError = event.message ?? 'error'
    if (event.type === 'turn.completed') completed = true
    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text?.trim()) {
      parts.push(event.item.text.trim())
    }
  }
  if (!completed && lastError !== null) return { ok: false, message: lastError }
  return seenEvent ? { ok: true, content: parts.join('\n\n') } : null
}

/** The models Codex lists in its picker, from the cache it keeps of the account's models. */
export function parseCodexModelsCache(content: string): string[] {
  try {
    const models: unknown = JSON.parse(content).models
    if (!Array.isArray(models)) return []
    return models
      .filter((m): m is { slug: string; visibility?: string } => typeof m?.slug === 'string')
      .filter((m) => m.visibility === undefined || m.visibility === 'list')
      .map((m) => m.slug)
  } catch {
    return []
  }
}

// Codex has no switch that removes every tool, so each one is turned off on
// its own: the shell, code mode (its `exec` tool then fails closed), images,
// browser, computer use, sub-agents. The read-only sandbox and "never" approval
// stay as a second fence. The user's config.toml is skipped — it may add MCP
// servers and plugins with tools of their own; the sign-in is kept.
const CODEX_DISABLED_FEATURES = [
  'shell_tool',
  'unified_exec',
  'code_mode_host',
  'view_image',
  'image_generation',
  'apps',
  'browser_use',
  'computer_use',
  'multi_agent',
  'sleep_tool',
  'goals'
]

/** `systemFile` is null when there is no system prompt: Codex refuses an empty instructions file. */
function codexArgs(config: ResolvedAiConfig, systemFile: string | null): string[] {
  const args = [
    'exec',
    '--json',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--sandbox',
    'read-only',
    '-c',
    'approval_policy="never"',
    '-c',
    'web_search="disabled"',
    ...CODEX_DISABLED_FEATURES.flatMap((feature) => ['--disable', feature])
  ]
  // A JSON string is also a valid TOML basic string.
  if (systemFile) args.push('-c', `model_instructions_file=${JSON.stringify(systemFile.replace(/\\/g, '/'))}`)
  if (config.model.trim()) args.push('-m', config.model.trim())
  if (config.reasoningEffort !== 'off') args.push('-c', `model_reasoning_effort="${config.reasoningEffort}"`)
  // "-": the prompt comes on stdin.
  args.push('-')
  return args
}

function claudeCodeArgs(config: ResolvedAiConfig, systemFile: string): string[] {
  const args = [
    '-p',
    '--output-format',
    'json',
    // No built-in tools, MCP servers or slash commands: the model only answers.
    '--tools',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--system-prompt-file',
    systemFile
  ]
  if (config.model.trim()) args.push('--model', config.model.trim())
  if (config.reasoningEffort !== 'off') args.push('--effort', config.reasoningEffort)
  return args
}

function opencodeArgs(config: ResolvedAiConfig): string[] {
  // --standalone: the background service would ignore OPENCODE_CONFIG_CONTENT.
  // --archived and --title file these runs away under the app's name, apart
  // from the user's own sessions.
  const args = ['run', '--standalone', '--archived', '--title', 'OpenGitDesktop', '--format', 'json', '--agent', OPENCODE_AGENT]
  if (config.model.trim()) args.push('-m', config.model.trim())
  return args
}

// Every permission is "ask", which a non-interactive run rejects: the tools stay
// declared (opencode's free models refuse requests from an agent without them)
// but none of them can run.
function opencodeConfig(systemFile: string): string {
  return JSON.stringify({
    agent: {
      [OPENCODE_AGENT]: { mode: 'primary', prompt: `{file:${systemFile.replace(/\\/g, '/')}}`, permission: { '*': 'ask' } }
    }
  })
}

// Ask mode is Cursor's read-only one: no edits and no shell (checked by hand:
// it refuses both); CURSOR_PERMISSIONS closes the reads and URLs it still allows.
// It prints the same result object as Claude Code.
function cursorArgs(config: ResolvedAiConfig): string[] {
  const args = ['-p', '--output-format', 'json', '--mode', 'ask', '--trust']
  if (config.model.trim()) args.push('--model', config.model.trim())
  return args
}

// Ask mode still reads any file on the machine and fetches URLs (checked by
// hand), so a project permission file in the work folder denies every tool.
const CURSOR_PERMISSIONS = JSON.stringify({
  permissions: { allow: [], deny: ['Read(**)', 'Write(**)', 'Shell(*)', 'WebFetch(*)', 'Mcp(*:*)'] }
})

/** For CLIs with no system prompt option (Cursor, Copilot, Antigravity): the instructions lead the prompt. */
export function inlineSystemPrompt(system: string, prompt: string): string {
  return system.trim() ? `<system_instructions>\n${system}\n</system_instructions>\n\n${prompt}` : prompt
}

/** `cursor-agent models` prints `id - Name` lines, `agy models` `id<TAB>Name`, under a heading. */
export function parseModelTable(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((l) => /^(\S+)(?: - |\t)/.exec(l.trim())?.[1])
    .filter((id): id is string => Boolean(id))
}

// No tools at all (an empty --available-tools), no AGENTS.md, no built-in MCP
// servers (checked by hand: asked to write a file and run a command, it can't).
function copilotArgs(config: ResolvedAiConfig): string[] {
  const args = ['--output-format', 'json', '--available-tools=', '--no-custom-instructions', '--disable-builtin-mcps', '--no-ask-user']
  if (config.model.trim()) args.push('--model', config.model.trim())
  if (config.reasoningEffort !== 'off') args.push('--reasoning-effort', config.reasoningEffort)
  return args
}

/**
 * `copilot --output-format json` prints one event per line. The answer is every
 * assistant message of the run, in order; a failure comes as `session.error`.
 */
export function parseCopilotOutput(stdout: string): HarnessOutcome | null {
  const parts: string[] = []
  let seenEvent = false
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue
    let event: { type?: string; data?: { content?: string; message?: string } }
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    seenEvent = true
    if (event.type === 'session.error') return { ok: false, message: event.data?.message ?? 'error' }
    if (event.type === 'assistant.message' && event.data?.content?.trim()) parts.push(event.data.content.trim())
  }
  return seenEvent ? { ok: true, content: parts.join('\n\n') } : null
}

// Antigravity has no switch that removes its tools. "strict" asks before every
// action, which a headless run cannot do, so each one is denied; the deny rules
// are a second fence. Checked by hand: file reads and writes, commands, URLs and
// the browser are all refused. Its web search is not covered by any rule.
const ANTIGRAVITY_SETTINGS = JSON.stringify({
  toolPermission: 'strict',
  permissions: {
    deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)']
  }
})

// A plain prompt only goes on the command line, too short for a diff, so it
// comes on stdin as one stream-json message. `-p=` last: an empty -p would take the next flag as its prompt.
function antigravityArgs(config: ResolvedAiConfig): string[] {
  const args = ['--settings', ANTIGRAVITY_SETTINGS, '--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json']
  if (config.model.trim()) args.push('--model', config.model.trim())
  if (config.reasoningEffort !== 'off') args.push('--effort', config.reasoningEffort)
  args.push('-p=')
  return args
}

export function antigravityInput(system: string, prompt: string): string {
  return `${JSON.stringify({ event: 'user', message: { content: inlineSystemPrompt(system, prompt) } })}\n`
}

/**
 * `agy --output-format stream-json` ends on a `result` event. A turn cut short
 * by a denied tool still reports SUCCESS, with no answer and the denials listed.
 */
export function parseAntigravityOutput(stdout: string): HarnessOutcome | null {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    if (!line.trim().startsWith('{')) continue
    let event: {
      event?: string
      result?: { status?: string; response?: string; error?: string; denied_actions?: { action?: string }[] }
    }
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.event !== 'result' || !event.result) continue
    const { status, response = '', error, denied_actions: denied = [] } = event.result
    if (status !== 'SUCCESS') return { ok: false, message: error || status || 'error' }
    if (!response.trim() && denied.length > 0) {
      const actions = [...new Set(denied.map((d) => d.action ?? '?'))].join(', ')
      return { ok: false, message: tMain().ai.harnessToolDenied(HARNESS_NAMES.antigravity, actions) }
    }
    return { ok: true, content: response.trim() }
  }
  return null
}

// One folder for every run (opencode records a project per working folder),
// empty but for Cursor's permission file and the system prompt files, which
// are removed after each run.
function runSpec(
  id: HarnessId,
  config: ResolvedAiConfig,
  systemFile: string,
  system: string,
  prompt: string
): { args: string[]; env: NodeJS.ProcessEnv; input: string; parse: (stdout: string) => HarnessOutcome | null } {
  switch (id) {
    case 'claude-code':
      return { args: claudeCodeArgs(config, systemFile), env: process.env, input: prompt, parse: parseClaudeCodeOutput }
    case 'codex':
      return { args: codexArgs(config, system.trim() ? systemFile : null), env: process.env, input: prompt, parse: parseCodexOutput }
    case 'opencode':
      return {
        args: opencodeArgs(config),
        env: { ...process.env, OPENCODE_CONFIG_CONTENT: opencodeConfig(systemFile) },
        input: prompt,
        parse: parseOpencodeOutput
      }
    case 'cursor':
      return { args: cursorArgs(config), env: process.env, input: inlineSystemPrompt(system, prompt), parse: parseClaudeCodeOutput }
    case 'copilot':
      return { args: copilotArgs(config), env: process.env, input: inlineSystemPrompt(system, prompt), parse: parseCopilotOutput }
    case 'antigravity':
      return { args: antigravityArgs(config), env: process.env, input: antigravityInput(system, prompt), parse: parseAntigravityOutput }
  }
}

async function workDir(): Promise<string> {
  const dir = join(tmpdir(), 'opengitdesktop-harness')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // On Linux the temp folder is shared: a folder another user created first
  // would let them read the prompts (diffs included) or plant a CLAUDE.md.
  if (process.platform !== 'win32') {
    const info = await lstat(dir)
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new Error(tMain().ai.harnessUnsafeDir(dir))
    }
  }
  return dir
}

export async function runHarnessChat(
  id: HarnessId,
  config: ResolvedAiConfig,
  messages: ChatMessage[],
  options: { signal?: AbortSignal; timeoutMs: number }
): Promise<HarnessOutcome> {
  const name = HARNESS_NAMES[id]
  // Passed as an argument (no shell), but a value starting with "-" would still read as a flag.
  if (config.model.trim().startsWith('-')) return { ok: false, statusCode: 400, message: tMain().ai.harnessInvalidModel }
  const launch = await findExecutable(COMMANDS[id])
  if (!launch) return { ok: false, message: tMain().ai.harnessNotFound(name) }

  const { system, prompt } = buildHarnessPrompt(messages)
  const cwd = await workDir()
  const systemFile = join(cwd, `system-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
  await writeFile(systemFile, system, 'utf8')
  if (id === 'cursor') {
    await mkdir(join(cwd, '.cursor'), { recursive: true })
    await writeFile(join(cwd, '.cursor', 'cli.json'), CURSOR_PERMISSIONS, 'utf8')
  }
  try {
    // The effort lands in argv and inside a TOML `-c` string: only a known level goes.
    const spec = runSpec(id, { ...config, reasoningEffort: normalizeReasoningEffort(config.reasoningEffort) }, systemFile, system, prompt)
    const result = await runProcess(launch.file, [...launch.args, ...spec.args], {
      input: spec.input,
      cwd,
      env: spec.env,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      label: name
    })
    const parsed = spec.parse(result.stdout)
    if (parsed && (!parsed.ok || result.exitCode === 0)) return parsed
    const detail = (result.stderr.trim() || result.stdout.trim()).slice(-300)
    // Exit 0 with output that is not the expected JSON: no exit code to report.
    return { ok: false, message: tMain().ai.harnessFailed(name, result.exitCode === 0 ? null : result.exitCode, detail) }
  } finally {
    await rm(systemFile, { force: true }).catch(() => undefined)
  }
}

export async function listHarnessModels(id: HarnessId): Promise<string[]> {
  const launch = await findExecutable(COMMANDS[id])
  if (!launch) throw new Error(tMain().ai.harnessNotFound(HARNESS_NAMES[id]))
  if (id === 'claude-code') return CLAUDE_CODE_MODELS
  // No command lists them: `copilot models` would run "models" as a prompt. Empty = its own default.
  if (id === 'copilot') return []
  if (id === 'codex') {
    const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')
    return parseCodexModelsCache(await readFile(join(codexHome, 'models_cache.json'), 'utf8').catch(() => ''))
  }
  const result = await runProcess(launch.file, [...launch.args, 'models'], { timeoutMs: 30_000, label: HARNESS_NAMES[id] })
  if (result.exitCode !== 0) throw new Error(tMain().ai.harnessFailed(HARNESS_NAMES[id], result.exitCode, result.stderr.trim().slice(-300)))
  if (id === 'cursor' || id === 'antigravity') return parseModelTable(result.stdout)
  return result.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[^\s/]+\/\S+$/.test(l))
}
