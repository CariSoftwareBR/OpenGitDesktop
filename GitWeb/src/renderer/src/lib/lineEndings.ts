/** Whether most lines end in CRLF: a single one in an LF file would otherwise turn every line. */
export function usesCrlf(content: string): boolean {
  const crlf = content.match(/\r\n/g)?.length ?? 0
  return crlf * 2 > (content.match(/\n/g)?.length ?? 0)
}

/** `text` with every line ending in CRLF or in LF. */
export function withLineEndings(text: string, crlf: boolean): string {
  const lf = text.replace(/\r\n/g, '\n')
  return crlf ? lf.replace(/\n/g, '\r\n') : lf
}
