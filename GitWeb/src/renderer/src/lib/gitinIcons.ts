import { GITIN_ICON_CODES, type GitinIconCode } from '../../../shared/gitinIcons'

// Noto Emoji images bundled with the app (assets/noto-emoji, Apache 2.0), by code point.
const NOTO_FILES = import.meta.glob<string>('../assets/noto-emoji/*.svg', { eager: true, query: '?url', import: 'default' })

const CODE_POINTS = {
  moon: '1f319',
  sun: '2600',
  party: '1f389',
  check: '2705',
  x: '274c',
  warning: '26a0',
  rocket: '1f680',
  idea: '1f4a1',
  eyes: '1f440',
  sparkles: '2728',
  heart: '2764',
  'thumbs-up': '1f44d',
  fire: '1f525',
  bug: '1f41b',
  branch: '1f33f',
  commit: '1f4dd',
  lock: '1f512',
  search: '1f50d',
  hand: '1f44b',
  smile: '1f60a'
} satisfies Record<GitinIconCode, string>

/** The image the chat draws for an icon code. */
export function gitinIconUrl(code: GitinIconCode): string | undefined {
  return NOTO_FILES[`../assets/noto-emoji/${CODE_POINTS[code]}.svg`]
}

// The emojis a model still reaches for, drawn as the matching icon. Others stay as written.
const EMOJI_CODES: Record<string, GitinIconCode> = {
  '🌙': 'moon',
  '☀': 'sun',
  '🌞': 'sun',
  '🎉': 'party',
  '🥳': 'party',
  '✅': 'check',
  '✔': 'check',
  '❌': 'x',
  '⚠': 'warning',
  '🚀': 'rocket',
  '💡': 'idea',
  '👀': 'eyes',
  '✨': 'sparkles',
  '❤': 'heart',
  '💙': 'heart',
  '💜': 'heart',
  '👍': 'thumbs-up',
  '🔥': 'fire',
  '🐛': 'bug',
  '🌿': 'branch',
  '🔒': 'lock',
  '🔍': 'search',
  '🔎': 'search',
  '👋': 'hand',
  '🙂': 'smile',
  '😊': 'smile',
  '😄': 'smile',
  '😃': 'smile'
}

const CODES = new Set<string>(GITIN_ICON_CODES)
// `:code:` standing on its own (not inside `std::x::y` or a time like 10:30:), or one
// pictographic character with its optional variation selector or skin tone (👍🏽),
// taken along so the tone isn't left behind as a loose swatch.
const TOKEN = /(?<![\w:]):([a-z-]+):(?![\w:])|(\p{Extended_Pictographic})(?:\uFE0F|\p{Emoji_Modifier})?/gu

/** Text split into plain runs and icon codes, in order. */
export function splitIcons(text: string): (string | { icon: GitinIconCode; text: string })[] {
  const parts: (string | { icon: GitinIconCode; text: string })[] = []
  let last = 0
  for (const match of text.matchAll(TOKEN)) {
    const code = match[1] && CODES.has(match[1]) ? (match[1] as GitinIconCode) : match[2] ? EMOJI_CODES[match[2]] : undefined
    if (!code) continue
    if (match.index > last) parts.push(text.slice(last, match.index))
    parts.push({ icon: code, text: match[0] })
    last = match.index + match[0].length
  }
  if (last < text.length) parts.push(text.slice(last))
  return parts
}

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/**
 * Rehype step, after sanitizing: turns icon codes and known emojis in the text
 * into `<span data-gitin-icon>` (drawn by Markdown's span), never inside code.
 */
export function rehypeGitinIcons() {
  return (tree: HastNode): void => {
    const walk = (node: HastNode): void => {
      if (!node.children || node.tagName === 'code' || node.tagName === 'pre') return
      node.children = node.children.flatMap((child): HastNode[] => {
        if (child.type !== 'text' || !child.value) {
          walk(child)
          return [child]
        }
        return splitIcons(child.value).map((part) =>
          typeof part === 'string'
            ? { type: 'text', value: part }
            : { type: 'element', tagName: 'span', properties: { dataGitinIcon: part.icon, dataGitinText: part.text }, children: [] }
        )
      })
    }
    walk(tree)
  }
}
