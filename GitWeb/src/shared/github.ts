import type { Issue } from './generated/Issue'
import type { PullRequestStatus } from './generated/PullRequestStatus'
import type { RepositoryCollaborator } from './generated/RepositoryCollaborator'

// The IPC types come from the Rust backend: `cargo test` writes them.
export type { ActionVersions } from './generated/ActionVersions'
export type { AddCollaboratorResult } from './generated/AddCollaboratorResult'
export type { BranchRules } from './generated/BranchRules'
export type { CheckFailure } from './generated/CheckFailure'
export type { CiFailureReport } from './generated/CiFailureReport'
export type { CommitAuthor } from './generated/CommitAuthor'
export type { CreateIssueInput } from './generated/CreateIssueInput'
export type { ForkInput } from './generated/ForkInput'
export type { ForkResult } from './generated/ForkResult'
export type { ForkSource } from './generated/ForkSource'
export type { ForkedRepository } from './generated/ForkedRepository'
export type { GitHubNotification } from './generated/GitHubNotification'
export type { GitHubRepoSummary } from './generated/GitHubRepoSummary'
export type { GitHubUser } from './generated/GitHubUser'
export type { GitHubUserSearchResult } from './generated/GitHubUserSearchResult'
export type { GitHubUserSuggestion } from './generated/GitHubUserSuggestion'
export type { Issue } from './generated/Issue'
export type { IssueFilters } from './generated/IssueFilters'
export type { IssueList } from './generated/IssueList'
export type { NotificationMessage } from './generated/NotificationMessage'
export type { PublishRepositoryInput } from './generated/PublishRepositoryInput'
export type { PublishRepositoryResult } from './generated/PublishRepositoryResult'
export type { PullRequest } from './generated/PullRequest'
export type { PullRequestCheck } from './generated/PullRequestCheck'
export type { PullRequestComment } from './generated/PullRequestComment'
export type { PullRequestFile } from './generated/PullRequestFile'
export type { PullRequestReviewSummary } from './generated/PullRequestReviewSummary'
export type { PullRequestSearchHit } from './generated/PullRequestSearchHit'
export type { PullRequestStatus } from './generated/PullRequestStatus'
export type { ReceivedInvitation } from './generated/ReceivedInvitation'
export type { RepositoryCollaborator } from './generated/RepositoryCollaborator'
export type { RepositoryCollaborators } from './generated/RepositoryCollaborators'
export type { RepositoryInvitation } from './generated/RepositoryInvitation'
export type { RepositoryOwner } from './generated/RepositoryOwner'
export type { RepositorySearchResult } from './generated/RepositorySearchResult'
export type { RepositoryStar } from './generated/RepositoryStar'
export type { UpstreamStatus } from './generated/UpstreamStatus'
export type { UpstreamSyncResult } from './generated/UpstreamSyncResult'
export type { Workflow } from './generated/Workflow'
export type { WorkflowCheck } from './generated/WorkflowCheck'
export type { WorkflowDispatchForm } from './generated/WorkflowDispatchForm'
export type { WorkflowDispatchInput } from './generated/WorkflowDispatchInput'
export type { WorkflowJob } from './generated/WorkflowJob'
export type { WorkflowRun } from './generated/WorkflowRun'
export type { WorkflowRunPage } from './generated/WorkflowRunPage'
export type { WorkflowStep } from './generated/WorkflowStep'

// Shapes returned by the GitHub REST layer. The calls themselves run in the
// backend (src-tauri/src/github) — the renderer only ever sees these
// already-mapped objects, never a token.

export type RepositorySearchSort = 'best-match' | 'stars' | 'forks' | 'updated'

export type PullRequestState = 'open' | 'closed' | 'all'

export type MergeMethod = 'merge' | 'squash' | 'rebase'

export type IssueState = Issue['state']
/** Why an issue was closed: done, or won't be. */
export type IssueCloseReason = 'completed' | 'not_planned'

/** Which runs the Actions tab lists: all of them, the failed ones, or those queued or running. */
export type WorkflowRunFilter = 'all' | 'failure' | 'active'

export const WORKFLOW_RUNS_PER_PAGE = 20

/** "actions/checkout@v4" or "github/codeql-action/init@v3" → "actions/checkout", "github/codeql-action"; null when it is not one. */
export function actionRepository(uses: string): string | null {
  const [owner, repo] = uses.trim().split('@')[0].split('/')
  // Owners are letters, digits and hyphens: "./local" and "docker://x" are not on GitHub.
  return owner && repo && /^[a-z\d-]+$/i.test(owner) && /^[\w.-]+$/.test(repo) ? `${owner}/${repo}` : null
}

/** GraphQL's reviewDecision, with its "no review rule applies" null spelled out. */
export type ReviewDecision = NonNullable<PullRequestStatus['reviewDecision']>

export interface CreatePullRequestInput {
  title: string
  body: string
  head: string
  base: string
  draft: boolean
}

/** Valid GitHub repository name: letters, digits, '.', '-', '_' (spaces become '-'). */
export function sanitizeRepositoryName(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, 100)
}

/** GitHub's five standard repository roles, as `role_name` spells them. */
export const REPOSITORY_ROLES = ['read', 'triage', 'write', 'maintain', 'admin'] as const
export type RepositoryRole = (typeof REPOSITORY_ROLES)[number]

/**
 * The login in whatever the user typed or pasted (`@octocat`, a profile URL),
 * or null when it cannot be one, such as an e-mail address. Underscores are
 * legal only for Enterprise Managed Users, but those are real logins.
 */
export function normalizeGitHubUsername(input: string): string | null {
  const login = input
    .trim()
    .replace(/^(?:https?:\/\/[^/]+|(?:[a-z\d-]+\.)+[a-z]{2,}(?::\d+)?)\//i, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/^@/, '')
  return /^[a-z\d](?:[a-z\d_-]{0,37}[a-z\d_])?$/i.test(login) ? login : null
}

/** What to look up for the text in the field: the login in a pasted `@octocat` or URL, otherwise the words as typed. */
export function userSearchQuery(input: string): string {
  return normalizeGitHubUsername(input) ?? input.trim()
}

export type CollaboratorLock = 'notAdmin' | 'inherited' | 'owner' | 'self'

/**
 * Why this person's access can't be changed from here, or null when it can.
 * The owner cannot lose access, inherited access is not this repository's to
 * remove, and an admin changing their own access could lock themselves out
 * with no way back.
 */
export function collaboratorLock(
  collaborator: RepositoryCollaborator,
  context: { canAdminister: boolean; owner: string; viewer: string }
): CollaboratorLock | null {
  const login = collaborator.login.toLowerCase()
  if (!context.canAdminister) return 'notAdmin'
  if (login === context.owner.toLowerCase()) return 'owner'
  if (login === context.viewer.toLowerCase()) return 'self'
  if (!collaborator.direct) return 'inherited'
  return null
}

/** Whether this person's access can be changed from here (see collaboratorLock). */
export function canManageCollaborator(
  collaborator: RepositoryCollaborator,
  context: { canAdminister: boolean; owner: string; viewer: string }
): boolean {
  return collaboratorLock(collaborator, context) === null
}

// --- Forks --------------------------------------------------------------------

export interface ForkTarget {
  owner: string
  name: string
}

// "_": accounts managed by a company (name_company).
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/
const GITHUB_REPO = /^[\w.-]{1,100}$/

/** A GitHub login: a user's or organization's name, or an app's "name[bot]". */
export function isGitHubLogin(login: string): boolean {
  return GITHUB_OWNER.test(login.replace(/\[bot\]$/i, ''))
}

function forkTarget(owner: string | undefined, name: string | undefined): ForkTarget | null {
  const repo = name?.replace(/\.git$/i, '')
  if (!owner || !repo || !GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(repo) || repo === '.' || repo === '..') return null
  return { owner, name: repo }
}

/**
 * The github.com repository in what someone pasted: "owner/repo", a clone URL
 * (HTTPS or SSH) or a page URL copied from the browser, which may go on past
 * the repository (`/tree/main`, `/issues/3`). Other hosts give null: the fork
 * is made with the github.com session.
 */
export function parseForkTarget(input: string): ForkTarget | null {
  const text = input.trim()
  const short = /^([^/\s:]+)\/([^/\s]+?)\/?$/.exec(text)
  if (short) return forkTarget(short[1], short[2])

  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]([^/]+)\/([^/\s]+?)\/?$/i.exec(text)
  if (ssh) return forkTarget(ssh[1], ssh[2])

  try {
    const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`)
    if (!/^https?:$/.test(url.protocol)) return null
    if (!/^(?:www\.)?github\.com$/i.test(url.hostname)) return null
    const [owner, name] = url.pathname.split('/').filter(Boolean)
    return forkTarget(owner, name)
  } catch {
    return null
  }
}

