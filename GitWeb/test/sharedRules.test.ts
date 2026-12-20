import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { isValidEmail, isValidName } from '../src/shared/identity'
import { sanitizeBranchList, sanitizeHexColor } from '../src/shared/settings'
import { apiBaseForHost, credentialKey, graphqlUrlForHost, isValidGitHubHost, nextPageUrl, parseGitHubRemote } from '../src/shared/githubRemote'
import { isAbsoluteLocalPath, isAllowedCloneUrl, ownerFolders, parseRemoteUrl } from '../src/shared/remoteOwner'
import { redactSensitiveText, scanForSensitive, sensitiveFileKind, sensitiveLineKind } from '../src/shared/sensitiveFiles'
import { isHarnessProvider, normalizeMaxDiffChars, normalizeReasoningEffort, normalizeSamplingMode, type AiProvider } from '../src/shared/ai'

// The same cases src-tauri/src/shared_rules.rs runs against the Rust backend.
const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'sharedRules.json'), 'utf8')) as Record<string, [unknown, unknown][]>

/**
 * `{"join": [...]}` in an input stands for its pieces joined: the fake
 * secrets in the fixture are kept in pieces, so no literal in it looks like a
 * real one to gitleaks or GitHub push protection.
 */
export function expandJoins(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expandJoins)
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>
    if (Array.isArray(object.join) && Object.keys(object).length === 1) return (object.join as string[]).join('')
    return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, expandJoins(item)]))
  }
  return value
}

/** A rule that throws on bad input answers null in the fixture. */
function orNull<T>(rule: (input: string) => T): (input: string) => T | null {
  return (input) => {
    try {
      return rule(input)
    } catch {
      return null
    }
  }
}

const rules: Record<string, (input: never) => unknown> = {
  isValidEmail: (input: string) => isValidEmail(input),
  isValidName: (input: string) => isValidName(input),
  sanitizeBranchList: (input: unknown) => sanitizeBranchList(input),
  sanitizeHexColor: (input: unknown) => sanitizeHexColor(input),
  normalizeMaxDiffChars: (input: unknown) => normalizeMaxDiffChars(input),
  isHarnessProvider: (input: string) => isHarnessProvider(input as AiProvider),
  normalizeReasoningEffort: (input: unknown) => normalizeReasoningEffort(input),
  normalizeSamplingMode: (input: unknown) => normalizeSamplingMode(input),
  parseGitHubRemote: (input: string) => parseGitHubRemote(input),
  isValidGitHubHost: (input: string) => isValidGitHubHost(input),
  apiBaseForHost: orNull(apiBaseForHost),
  graphqlUrlForHost: orNull(graphqlUrlForHost),
  credentialKey: orNull(credentialKey),
  nextPageUrl: (input: string | null) => nextPageUrl(input),
  parseRemoteUrl: (input: string) => parseRemoteUrl(input),
  ownerFolders: (input: string) => ownerFolders(input),
  isAbsoluteLocalPath: (input: string) => isAbsoluteLocalPath(input),
  isAllowedCloneUrl: (input: string) => isAllowedCloneUrl(input),
  sensitiveFileKind: (input: string) => sensitiveFileKind(input),
  sensitiveLineKind: (input: string) => sensitiveLineKind(input),
  scanForSensitive: (input: [string[], string, { path: string; content: string }[]]) => scanForSensitive(...input),
  redactSensitiveText: (input: [string, string]) => redactSensitiveText(...input)
}

describe('rules shared with the Rust backend', () => {
  it('has a TypeScript rule for every rule in the fixture', () => {
    expect(Object.keys(fixture).filter((key) => !key.startsWith('_')).sort()).toEqual(Object.keys(rules).sort())
  })

  for (const [name, rule] of Object.entries(rules)) {
    it.each(fixture[name] ?? [])(`${name}(%j) = %j`, (input, expected) => {
      expect(rule(expandJoins(input) as never)).toEqual(expected)
    })
  }
})
