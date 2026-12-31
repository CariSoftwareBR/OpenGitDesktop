import type { InvestigationFinding } from './commitInvestigation'
import {
  proposeFixMaskedContentError,
  proposeFixNoContentError,
  proposeFixPrompt,
  proposeFixUserMessage,
  type AiLanguage
} from '../../../../shared/aiPrompts'
import { hasMaskedContent, sendChatRequest, wholeContent } from './providers'
import { usesCrlf, withLineEndings } from '../lineEndings'
import { unifiedPreview } from '../../../../shared/patch'
import type { ResolvedAiConfig } from '../../../../shared/ai'

export async function proposeFileFix(input: {
  finding: InvestigationFinding
  fileContent: string
  language: AiLanguage
  config: ResolvedAiConfig
  apiKey: string
  requestId: string
}): Promise<{ content: string; diff: string }> {
  const response = await sendChatRequest(
    input.config,
    input.apiKey,
    [
      { role: 'system', content: proposeFixPrompt(input.language) },
      {
        role: 'user',
        content: proposeFixUserMessage(input.language, input.finding, input.fileContent)
      }
    ],
    [],
    input.requestId
  )

  const raw = wholeContent(response).trim().replace(/^```json\s*|```$/gim, '')
  const objectText = raw.match(/\{[\s\S]*\}/)?.[0] ?? raw
  const parsed = JSON.parse(objectText) as { content?: unknown }
  if (typeof parsed.content !== 'string' || !parsed.content) {
    throw new Error(proposeFixNoContentError(input.language))
  }
  // Sensitive lines go to the AI masked: the answer becomes the file's new
  // content, where the placeholder would replace the real value.
  if (hasMaskedContent(parsed.content)) {
    throw new Error(proposeFixMaskedContentError(input.language))
  }
  // Models answer with \n: written as it comes, every line of a CRLF file would change.
  const content = withLineEndings(parsed.content, usesCrlf(input.fileContent))
  return { content, diff: unifiedPreview(input.finding.path, input.fileContent, content) }
}
