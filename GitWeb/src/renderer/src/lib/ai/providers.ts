import type { ResolvedAiConfig } from '../../../../shared/ai'
import type { ChatMessage, ChatRequestOutcome, ChatResponse, ToolDefinition } from '../../../../shared/aiChat'
import { allTranslations } from '../../../../shared/i18n'
import { getT } from '../i18n'

export type { ChatMessage, ChatRequestOutcome, ChatResponse, ToolCallRequest, ToolDefinition } from '../../../../shared/aiChat'

// Electron prefixes every rejected ipcRenderer.invoke with this, which is
// noise in the commit-composer error banner.
const IPC_INVOKE_PREFIX = /^Error invoking remote method '[^']+': (?:(?:TypeError|Error|AiRequestError): )?/

function unwrapIpcError(err: unknown): Error {
  if (!(err instanceof Error)) return new Error(String(err))
  const stripped = err.message.replace(IPC_INVOKE_PREFIX, '').trim()
  return stripped === err.message ? err : new Error(stripped)
}

// The actual HTTP calls run in the backend (no CORS) — see
// src-tauri/src/ai/proxy.rs. This module is just the IPC-calling façade the
// rest of the renderer already imports from.
export async function sendChatRequest(
  config: ResolvedAiConfig,
  apiKey: string,
  messages: ChatMessage[],
  tools: ToolDefinition[] = [],
  requestId?: string
): Promise<ChatResponse> {
  try {
    return await window.api.ai.sendChatRequest(config, apiKey, messages, tools, requestId)
  } catch (err) {
    throw unwrapIpcError(err)
  }
}

/**
 * The text of an answer that is only good whole (a file, a JSON object, a
 * workflow): one cut at the output limit would be applied as if it were complete.
 */
export function wholeContent(response: ChatResponse): string {
  if (response.truncated) throw new Error(getT().stores.aiAnswerCut)
  return response.content
}

/**
 * Whether an answer carries the placeholder the backend put where it masked
 * sensitive content: written into a file, it would replace the real value.
 */
export function hasMaskedContent(text: string): boolean {
  return allTranslations((messages) => messages.main.ai.sensitiveOmitted).some((placeholder) => text.includes(placeholder))
}

export async function listModels(config: ResolvedAiConfig, apiKey: string): Promise<string[]> {
  try {
    return await window.api.ai.listModels(config, apiKey)
  } catch (err) {
    throw unwrapIpcError(err)
  }
}

// Never rejects — used by the chat store, which needs the HTTP status code
// to decide whether to retry with the textual tool-calling fallback.
export function sendToolAwareChatRequest(
  config: ResolvedAiConfig,
  apiKey: string,
  messages: ChatMessage[],
  tools: ToolDefinition[] = [],
  requestId?: string
): Promise<ChatRequestOutcome> {
  return window.api.ai.sendToolAwareChatRequest(config, apiKey, messages, tools, requestId)
}

export function abortChatRequest(requestId: string): Promise<void> {
  return window.api.ai.abortChatRequest(requestId)
}
