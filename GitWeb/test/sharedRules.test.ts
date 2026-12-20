import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { isValidEmail, isValidName } from '../src/shared/identity'
import { sanitizeBranchList, sanitizeHexColor } from '../src/shared/settings'
import { isHarnessProvider, normalizeMaxDiffChars, normalizeReasoningEffort, normalizeSamplingMode, type AiProvider } from '../src/shared/ai'

// The same cases src-tauri/src/shared_rules.rs runs against the Rust backend.
const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'sharedRules.json'), 'utf8')) as Record<string, [unknown, unknown][]>

const rules: Record<string, (input: never) => unknown> = {
  isValidEmail: (input: string) => isValidEmail(input),
  isValidName: (input: string) => isValidName(input),
  sanitizeBranchList: (input: unknown) => sanitizeBranchList(input),
  sanitizeHexColor: (input: unknown) => sanitizeHexColor(input),
  normalizeMaxDiffChars: (input: unknown) => normalizeMaxDiffChars(input),
  isHarnessProvider: (input: string) => isHarnessProvider(input as AiProvider),
  normalizeReasoningEffort: (input: unknown) => normalizeReasoningEffort(input),
  normalizeSamplingMode: (input: unknown) => normalizeSamplingMode(input)
}

describe('rules shared with the Rust backend', () => {
  it('has a TypeScript rule for every rule in the fixture', () => {
    expect(Object.keys(fixture).filter((key) => !key.startsWith('_')).sort()).toEqual(Object.keys(rules).sort())
  })

  for (const [name, rule] of Object.entries(rules)) {
    it.each(fixture[name] ?? [])(`${name}(%j) = %j`, (input, expected) => {
      expect(rule(input as never)).toEqual(expected)
    })
  }
})
