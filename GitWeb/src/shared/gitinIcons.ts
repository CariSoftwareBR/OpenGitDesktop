/**
 * The icons Gitin may put in a reply, written as `:code:`; the chat draws each
 * one as the app's own icon (renderer lib/gitinIcons) instead of an emoji.
 */
export const GITIN_ICON_CODES = [
  'moon',
  'sun',
  'party',
  'check',
  'x',
  'warning',
  'rocket',
  'idea',
  'eyes',
  'sparkles',
  'heart',
  'thumbs-up',
  'fire',
  'bug',
  'branch',
  'commit',
  'lock',
  'search',
  'hand',
  'smile'
] as const

export type GitinIconCode = (typeof GITIN_ICON_CODES)[number]

/** The codes as the prompt lists them: ":moon: :sun: …". */
export const GITIN_ICON_LIST = GITIN_ICON_CODES.map((code) => `:${code}:`).join(' ')
