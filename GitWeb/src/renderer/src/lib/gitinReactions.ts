import type { ChatUiMessage } from '../store/aiStore'
import { toolSeverity } from './ai/tools'

/** How Gitin takes what just happened in the chat. */
export type GitinReaction = 'proud' | 'pout' | 'sad' | 'love' | 'sorry'

// Whole words only (letters on neither side), accents included; pt, en and es.
const word = (list: string): RegExp => new RegExp(`(?<!\\p{L})(?:${list})(?!\\p{L})`, 'iu')

const PRAISE = word(
  [
    'obrigad[oa]', 'brigad[oa]', 'valeu', 'vlw', 'mandou bem', 'muito bom', 'perfeito', 'ótimo', 'otimo', 'excelente',
    'show', 'top', 'incrível', 'incrivel', 'maravilhos[oa]', 'parabéns', 'parabens', 'amei', 'adorei', 'genial',
    'thanks', 'thank you', 'thx', 'great', 'awesome', 'perfect', 'nice', 'love it', 'good job', 'well done', 'amazing',
    'gracias', 'perfecto', 'buen trabajo', 'increíble', 'me encanta'
  ].join('|')
)
const PRAISE_EMOJI = /[❤💙💜👍🙌😍🥰👏🎉🤩]/u
const COMPLAINT = word(
  [
    'errado', 'errou', 'não funcionou', 'nao funcionou', 'não era isso', 'nao era isso', 'ruim', 'péssimo', 'pessimo',
    'horrível', 'horrivel', 'wrong', "didn't work", 'not what i', 'terrible', 'useless', 'incorrecto', 'no funcionó',
    'no funciono', 'pésimo'
  ].join('|')
)

function toolStatuses(messages: ChatUiMessage[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const m of messages)
    for (const c of m.toolCalls ?? []) if (toolSeverity(c.call.name) !== 'read') map.set(c.call.id, c.status)
  return map
}

/**
 * Gitin's reaction to a change in the chat, if it has one: glad at praise, a
 * little embarrassed at a complaint, proud when a change it made worked,
 * grumpy when it failed, sad when it was turned down.
 */
export function gitinReaction(before: ChatUiMessage[], after: ChatUiMessage[]): GitinReaction | null {
  const last = after.at(-1)
  if (last?.role === 'user' && !before.some((m) => m.id === last.id)) {
    if (PRAISE.test(last.content) || PRAISE_EMOJI.test(last.content)) return 'love'
    if (COMPLAINT.test(last.content)) return 'sorry'
    return null
  }
  const was = toolStatuses(before)
  let reaction: GitinReaction | null = null
  for (const [id, status] of toolStatuses(after)) {
    if (was.get(id) === status) continue
    if (status === 'failed') return 'pout'
    if (status === 'cancelled') reaction = 'sad'
    else if (status === 'completed' && reaction === null) reaction = 'proud'
  }
  return reaction
}
