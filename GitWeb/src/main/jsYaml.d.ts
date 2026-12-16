// js-yaml ships no types; only what the app uses.
declare module 'js-yaml' {
  export function load(text: string): unknown
  export class YAMLException extends Error {
    reason: string
    mark?: { line: number; column: number }
  }
}
