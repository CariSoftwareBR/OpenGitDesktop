import { win32 } from 'path'
import { describe, expect, it, vi } from 'vitest'
import type { ResolvedAiConfig } from '../src/shared/ai'
import type { ChatMessage } from '../src/shared/aiChat'

vi.mock('../src/main/desktop', () => ({ shell: { trashItem: vi.fn() } }))
vi.mock('../src/main/httpFetch', () => ({ httpFetch: vi.fn() }))

const {
  buildHarnessPrompt,
  antigravityInput,
  inlineSystemPrompt,
  latestCursorVersion,
  npmShimTarget,
  parseClaudeCodeOutput,
  parseCodexModelsCache,
  parseCodexOutput,
  parseAntigravityOutput,
  parseCopilotOutput,
  parseModelTable,
  parseOpencodeOutput
} = await import('../src/main/harness')
const { sendToolAwareChatRequest } = await import('../src/main/aiProxy')

describe('buildHarnessPrompt', () => {
  it('sends a lone user message as is, with the system messages apart', () => {
    expect(
      buildHarnessPrompt([
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Write a commit message.' }
      ])
    ).toEqual({ system: 'Be brief.', prompt: 'Write a commit message.' })
  })

  it('turns a longer conversation into a transcript ending on the last user message', () => {
    const { system, prompt } = buildHarnessPrompt([
      { role: 'system', content: 'Rules.' },
      { role: 'user', content: 'Which branch am I on?' },
      { role: 'assistant', content: 'Let me check.' },
      { role: 'tool', toolCallId: 't1', toolName: 'list_branches', content: 'main' },
      { role: 'user', content: 'Thanks' }
    ])
    expect(system).toBe('Rules.')
    expect(prompt).toContain('### User\nWhich branch am I on?')
    expect(prompt).toContain('### Assistant\nLet me check.')
    expect(prompt).toContain('### Tool result (list_branches)\nmain')
    expect(prompt.trimEnd().endsWith('### User\nThanks')).toBe(true)
  })
})

describe('parseClaudeCodeOutput', () => {
  it('reads the result of a successful run', () => {
    const stdout = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK', api_error_status: null })
    expect(parseClaudeCodeOutput(stdout)).toEqual({ ok: true, content: 'OK' })
  })

  it('reports an error result with its HTTP status', () => {
    const stdout = JSON.stringify({ type: 'result', is_error: true, result: 'model not found', api_error_status: 404 })
    expect(parseClaudeCodeOutput(stdout)).toEqual({ ok: false, statusCode: 404, message: 'model not found' })
  })

  it('returns null when there is no result object', () => {
    expect(parseClaudeCodeOutput('')).toBeNull()
    expect(parseClaudeCodeOutput('Error: not logged in')).toBeNull()
  })
})

describe('parseOpencodeOutput', () => {
  const event = (value: object): string => JSON.stringify(value)

  it('keeps only the text of the last assistant message', () => {
    const stdout = [
      event({ type: 'step_start', part: { messageID: 'm1' } }),
      event({ type: 'text', part: { messageID: 'm1', text: 'Creating the file.' } }),
      event({ type: 'tool_use', part: { messageID: 'm1', state: { status: 'error' } } }),
      event({ type: 'text', part: { messageID: 'm2', text: 'I could not ' } }),
      event({ type: 'text', part: { messageID: 'm2', text: 'create it.' } }),
      event({ type: 'step_finish', part: { messageID: 'm2' } })
    ].join('\n')
    expect(parseOpencodeOutput(stdout)).toEqual({ ok: true, content: 'I could not create it.' })
  })

  it('reports an error event', () => {
    const stdout = event({ type: 'error', error: { type: 'provider.free-limit', message: 'Free usage limit reached.', status: 429 } })
    expect(parseOpencodeOutput(stdout)).toEqual({ ok: false, statusCode: 429, message: 'Free usage limit reached.' })
  })

  it('skips lines that are not events and returns null without any', () => {
    expect(parseOpencodeOutput('! permission requested: edit; auto-rejecting')).toBeNull()
  })
})

describe('npmShimTarget', () => {
  it('finds the .exe an npm shim launches', () => {
    const shim = '@ECHO off\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n'
    expect(npmShimTarget(win32.join('C:', 'npm', 'opencode.cmd'), shim)).toBe(
      win32.join('C:', 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
    )
  })

  it('finds the script a shim hands to node', () => {
    const shim = [
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*'
    ].join('\r\n')
    expect(npmShimTarget(win32.join('C:', 'npm', 'codex.cmd'), shim)).toBe(
      win32.join('C:', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    )
  })

  it('ignores shims that point at nothing it can run', () => {
    expect(npmShimTarget(win32.join('C:', 'npm', 'x.cmd'), '@echo off\r\ncall other %*')).toBeNull()
  })
})

describe('Cursor CLI', () => {
  it('picks the newest version folder, timestamped builds included', () => {
    const names = ['2026.9.3-aaa111', '2026.12.10-bbb5732', '2026.12.10-14-03-59-ccc999', 'promote-staged.cmd', 'tmp']
    expect(latestCursorVersion(names)).toBe('2026.12.10-14-03-59-ccc999')
    expect(latestCursorVersion(['tmp'])).toBeNull()
  })

  it('puts the system instructions ahead of the prompt', () => {
    expect(inlineSystemPrompt('Be brief.', 'Hi')).toBe('<system_instructions>\nBe brief.\n</system_instructions>\n\nHi')
    expect(inlineSystemPrompt('  ', 'Hi')).toBe('Hi')
  })

  it('lists the model ids, not the heading or the names', () => {
    expect(parseModelTable('Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n')).toEqual(['gemini-4-hydrogen-high'])
    const stdout = 'Available models\r\n\r\nauto - Auto (default)\r\ngpt-5.2 - GPT-5.2\r\nclaude-opus-5-thinking-high - Claude Opus 5 1M Thinking\r\n'
    expect(parseModelTable(stdout)).toEqual(['auto', 'gpt-5.2', 'claude-opus-5-thinking-high'])
  })
})

describe('parseCopilotOutput', () => {
  const event = (value: object): string => JSON.stringify(value)

  it('joins the assistant messages of the run', () => {
    const stdout = [
      event({ type: 'session.start', data: {} }),
      event({ type: 'assistant.message', data: { content: 'Vou ver.', toolRequests: [] } }),
      event({ type: 'assistant.message', data: { content: 'OLA', phase: 'final_answer' } }),
      event({ type: 'result', exitCode: 0 })
    ].join('\n')
    expect(parseCopilotOutput(stdout)).toEqual({ ok: true, content: 'Vou ver.\n\nOLA' })
  })

  it('reports a session error', () => {
    const stdout = event({ type: 'session.error', data: { errorType: 'query', message: 'Execution failed: Model "x" is not available.' } })
    expect(parseCopilotOutput(stdout)).toEqual({ ok: false, message: 'Execution failed: Model "x" is not available.' })
  })

  it('returns null without any event', () => {
    expect(parseCopilotOutput('Error: not logged in')).toBeNull()
  })
})

describe('Antigravity CLI', () => {
  const result = (value: object): string => JSON.stringify({ event: 'result', result: value })

  it('sends the prompt as one stream-json message', () => {
    expect(JSON.parse(antigravityInput('Be brief.', 'Hi'))).toEqual({
      event: 'user',
      message: { content: '<system_instructions>\nBe brief.\n</system_instructions>\n\nHi' }
    })
  })

  it('reads the response of the result event', () => {
    const stdout = [JSON.stringify({ event: 'init', init: {} }), result({ status: 'SUCCESS', response: 'OLA\n' })].join('\n')
    expect(parseAntigravityOutput(stdout)).toEqual({ ok: true, content: 'OLA' })
  })

  it('reports an error status', () => {
    expect(parseAntigravityOutput(result({ status: 'ERROR', response: '', error: 'authentication failed or timed out' }))).toEqual({
      ok: false,
      message: 'authentication failed or timed out'
    })
  })

  it('turns an empty answer cut short by a denied tool into an error', () => {
    const outcome = parseAntigravityOutput(result({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file' }] }))
    expect(outcome).toMatchObject({ ok: false })
    expect(outcome && !outcome.ok && outcome.message).toContain('write_file')
  })

  it('returns null without a result event', () => {
    expect(parseAntigravityOutput('Usage of agy.exe:')).toBeNull()
  })
})

describe('parseCodexOutput', () => {
  const event = (value: object): string => JSON.stringify(value)

  it('joins every agent message of the turn and treats error items as warnings', () => {
    const call = '<tool_call>\n{"tool":"list_branches","args":{}}\n</tool_call>'
    const stdout = [
      event({ type: 'thread.started', thread_id: 't' }),
      event({ type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'Code Mode is unavailable' } }),
      event({ type: 'turn.started' }),
      event({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: "I'll list the branches." } }),
      event({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: call } }),
      event({ type: 'turn.completed', usage: {} })
    ].join('\n')
    expect(parseCodexOutput(stdout)).toEqual({ ok: true, content: `I'll list the branches.\n\n${call}` })
  })

  it('reports a failed turn', () => {
    const stdout = [
      event({ type: 'error', message: "The 'x' model is not supported." }),
      event({ type: 'turn.failed', error: { message: "The 'x' model is not supported." } })
    ].join('\n')
    expect(parseCodexOutput(stdout)).toEqual({ ok: false, message: "The 'x' model is not supported." })
  })

  it('ignores an error the turn recovers from', () => {
    const stdout = [
      event({ type: 'turn.started' }),
      event({ type: 'error', message: 'Reconnecting... 1/5' }),
      event({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'Done.' } }),
      event({ type: 'turn.completed', usage: {} })
    ].join('\n')
    expect(parseCodexOutput(stdout)).toEqual({ ok: true, content: 'Done.' })
  })

  it('reports an error when the turn never completes', () => {
    expect(parseCodexOutput(event({ type: 'error', message: 'stream disconnected' }))).toEqual({
      ok: false,
      message: 'stream disconnected'
    })
  })

  it('returns null without any event', () => {
    expect(parseCodexOutput('ERROR codex_core: something')).toBeNull()
  })
})

describe('parseCodexModelsCache', () => {
  it('lists the models Codex shows, not the hidden ones', () => {
    const cache = JSON.stringify({
      models: [
        { slug: 'gpt-reserve', visibility: 'hide' },
        { slug: 'gpt-6-luna', visibility: 'list' },
        { slug: 'gpt-5.6-luna', visibility: 'list' }
      ]
    })
    expect(parseCodexModelsCache(cache)).toEqual(['gpt-6-luna', 'gpt-5.6-luna'])
  })

  it('returns nothing for a missing or unreadable cache', () => {
    expect(parseCodexModelsCache('')).toEqual([])
    expect(parseCodexModelsCache('{"models":"?"}')).toEqual([])
  })
})

describe('aiProxy with a harness', () => {
  const config: ResolvedAiConfig = { provider: 'claude-code', model: '', apiBaseUrl: '', reasoningEffort: 'off' }

  it('answers native tools with 501, so the chat switches to the textual protocol without running the CLI', async () => {
    const outcome = await sendToolAwareChatRequest(config, '', [{ role: 'user', content: 'hi' }], [
      { name: 'list_branches', description: 'List branches', parameters: { type: 'object', properties: {}, required: [] } }
    ])
    expect(outcome.ok).toBe(false)
    expect(outcome.statusCode).toBe(501)
  })

  it('refuses a model name that would read as a flag', async () => {
    const outcome = await sendToolAwareChatRequest({ ...config, model: '--dangerously-skip-permissions' }, '', [
      { role: 'user', content: 'hi' }
    ])
    expect(outcome.ok).toBe(false)
    expect(outcome.statusCode).toBe(400)
  })
})

describe('aiProxy stop', () => {
  it('does not send a request stopped while its messages were still being prepared', async () => {
    const { abortChatRequest } = await import('../src/main/aiProxy')
    const { httpFetch } = await import('../src/main/httpFetch')
    let ready: (messages: ChatMessage[]) => void = () => undefined
    // As ipc.ts hands it over: the redaction still reading the settings.
    const redacting = new Promise<ChatMessage[]>((resolve) => (ready = resolve))
    const config: ResolvedAiConfig = { provider: 'claude', model: 'm', apiBaseUrl: '', reasoningEffort: 'off' }

    const sending = sendToolAwareChatRequest(config, 'key', redacting, [], 'req-stop')
    abortChatRequest('req-stop')
    ready([{ role: 'user', content: 'hi' }])
    const outcome = await sending

    expect(outcome.ok).toBe(false)
    expect(httpFetch).not.toHaveBeenCalled()
  })
})

describe('aiProxy base URL', () => {
  it('refuses a scheme other than http or https before any request goes out', async () => {
    const { httpFetch } = await import('../src/main/httpFetch')
    for (const apiBaseUrl of ['file:///etc/passwd', 'localhost:11434/v1', 'not a url']) {
      const outcome = await sendToolAwareChatRequest({ provider: 'local', model: 'm', apiBaseUrl, reasoningEffort: 'off' }, '', [
        { role: 'user', content: 'hi' }
      ])
      expect(outcome.ok).toBe(false)
      expect(outcome.errorMessage).toContain('http://')
    }
    expect(httpFetch).not.toHaveBeenCalled()
  })
})
