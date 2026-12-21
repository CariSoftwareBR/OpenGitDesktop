import { describe, expect, it } from 'vitest'
import { sortChecks, type DiagnosticCheck } from '../src/shared/diagnostics'

describe('shared/diagnostics', () => {

  it('puts problems first', () => {
    const make = (id: DiagnosticCheck['id'], status: DiagnosticCheck['status']): DiagnosticCheck => ({ id, status, reason: 'ok', value: null, fix: null })
    const sorted = sortChecks([make('git', 'ok'), make('github', 'error'), make('lfs', 'info'), make('identity', 'warn')])
    expect(sorted.map((c) => c.id)).toEqual(['github', 'identity', 'lfs', 'git'])
  })
})
