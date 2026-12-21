import { describe, expect, it } from 'vitest'
import { getMessages } from '../src/shared/i18n'
import type { PullRequestStatus } from '../src/shared/github'

const { formatPullRequestStatus } = await import('../src/renderer/src/lib/ai/prStatus')

describe('formatPullRequestStatus', () => {
  const t = getMessages('pt-BR').tools
  const base: PullRequestStatus = {
    pr: {
      number: 84,
      title: 'Add feed parser',
      body: null,
      state: 'open',
      draft: false,
      merged: false,
      headRef: 'feature',
      headSha: 'abc1234def',
      headOwner: null,
      baseRef: 'main',
      mergeable: false,
      mergeableState: 'blocked',
      authorLogin: 'author',
      htmlUrl: '',
      createdAt: ''
    },
    checks: [
      { name: 'lint', status: 'completed', conclusion: 'success', url: null },
      { name: 'quality', status: 'in_progress', conclusion: null, url: null }
    ],
    checksError: null,
    reviews: [{ authorLogin: 'alice', state: 'APPROVED' }],
    reviewsError: null,
    reviewDecision: 'REVIEW_REQUIRED',
    requiredChecks: ['quality', 'deploy-preview'],
    requiredApprovals: 2
  }

  it('says what is still missing: running required checks, unreported ones and approvals', () => {
    const text = formatPullRequestStatus(base, t)
    expect(text).toContain('mergeable_state: blocked')
    expect(text).toContain('- … quality: in_progress [obrigatório]')
    expect(text).toContain('- ✓ lint: success')
    expect(text).toContain(t.requiredChecksMissing('deploy-preview'))
    expect(text).toContain(t.reviewsSummary(1, 2))
    expect(text).toContain(t.reviewDecisionLine('REVIEW_REQUIRED'))
  })

  it('never turns unreadable reviews into "0 approvals"', () => {
    const text = formatPullRequestStatus({ ...base, reviews: [], reviewsError: 'denied' }, t)
    expect(text).toContain(t.reviewsUnreadable('denied'))
    expect(text).not.toContain(t.reviewsSummary(0, 2))
    expect(text).toContain(t.reviewDecisionLine('REVIEW_REQUIRED'))
  })
})
