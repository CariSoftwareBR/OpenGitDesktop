import { sendChatRequest, wholeContent } from './providers'
import { stripCodeFence } from './commitMessage'
import { getActiveAiConfig } from '../../store/aiStore'
import { getLocale } from '../i18n'
import { workflowCommentsLanguageInstruction } from '../../../../shared/aiPrompts'

/** Files at the root say what the project is built with; more would only cost tokens. */
const MAX_ROOT_FILES = 60

/** A GitHub Actions workflow written by the model from a description; only the YAML comes back. */
export async function draftWorkflow(description: string, repoFiles: string[]): Promise<string> {
  const { config, apiKey } = await getActiveAiConfig()
  const rootFiles = [...new Set(repoFiles.map((f) => f.split('/')[0]))].slice(0, MAX_ROOT_FILES)
  const response = await sendChatRequest(config, apiKey, [
    { role: 'system', content: 'You write GitHub Actions workflow files.' },
    {
      role: 'user',
      content: `Write one GitHub Actions workflow file that does this:
${description}

Rules:
- Return only the YAML: no explanation and no markdown fence.
- Start with name:, then on:, then permissions: with the least access the jobs need, then jobs:.
- Include workflow_dispatch in on: so it can also be run by hand.
- Use the official actions at their current major versions (actions/checkout@v7, actions/setup-node@v7).
- Never write secrets or tokens in the file; read them from \${{ secrets.NAME }}.
- ${workflowCommentsLanguageInstruction(getLocale())}

Files and folders at the repository root:
${rootFiles.join('\n')}`
    }
  ])
  return `${stripCodeFence(wholeContent(response).trim()).trim()}\n`
}
