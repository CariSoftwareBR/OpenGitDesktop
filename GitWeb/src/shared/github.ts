// Shapes returned by the GitHub REST layer. They live in shared/ because the
// calls themselves run in the main process (main/githubApi.ts) — the renderer
// only ever sees these already-mapped objects, never a token.

export interface GitHubUser {
  login: string
  name: string | null
  avatarUrl: string
}

export interface GitHubRepoSummary {
  fullName: string
  name: string
  owner: string
  cloneUrl: string
  private: boolean
  /** Optional enrichments — older callers and the token flow may omit them. */
  description?: string | null
  language?: string | null
  /** Last push (falls back to last update), ISO 8601. */
  updatedAt?: string | null
  fork?: boolean
  archived?: boolean
}

export type RepositorySearchSort = 'best-match' | 'stars' | 'forks' | 'updated'

/** A GitHub-wide repository search: how many matched, and the page that came back. */
export interface RepositorySearchResult {
  total: number
  items: (GitHubRepoSummary & { stars: number; forks: number; htmlUrl: string })[]
}

export type PullRequestState = 'open' | 'closed' | 'all'

export type MergeMethod = 'merge' | 'squash' | 'rebase'

export interface PullRequest {
  number: number
  title: string
  body: string | null
  state: 'open' | 'closed'
  draft: boolean
  merged: boolean
  headRef: string
  headSha: string
  /** Owner of the repository the head branch lives in — differs from the base's on PRs from forks. */
  headOwner?: string | null
  baseRef: string
  /** Only the single-PR endpoint reports these; null from list results, and
   *  null from GitHub itself while it is still computing the merge. */
  mergeable: boolean | null
  /** 'clean' | 'dirty' | 'blocked' | 'behind' | 'unstable' | 'draft' | 'unknown' */
  mergeableState: string | null
  authorLogin: string
  htmlUrl: string
  createdAt: string
}

/** A pull request as GitHub's search lists it: no branches, but its author and whether it was merged. */
export interface PullRequestSearchHit {
  number: number
  title: string
  state: 'open' | 'closed'
  merged: boolean
  draft: boolean
  authorLogin: string
  createdAt: string
  htmlUrl: string
}

export interface PullRequestFile {
  filename: string
  status: string
  additions: number
  deletions: number
  patch?: string
}

export interface PullRequestComment {
  id: number
  authorLogin: string
  body: string
  createdAt: string
}

export type IssueState = 'open' | 'closed'
/** Why an issue was closed: done, or won't be. */
export type IssueCloseReason = 'completed' | 'not_planned'

export interface Issue {
  number: number
  title: string
  body: string | null
  state: IssueState
  stateReason: string | null
  authorLogin: string
  labels: string[]
  assignees: string[]
  comments: number
  createdAt: string
  htmlUrl: string
}

/** A page of issues; `more` when GitHub has others past it. */
export interface IssueList {
  issues: Issue[]
  more: boolean
}

export interface IssueFilters {
  state: IssueState | 'all'
  /** Words to find in the title or body: any of them. */
  terms?: string[]
  /** Comma-separated label names, all required. */
  labels?: string
  assignee?: string
  author?: string
}

export interface CreateIssueInput {
  title: string
  body?: string
  labels?: string[]
}

/** One failed check on a commit, with what GitHub can say about why. */
export interface CheckFailure {
  name: string
  url: string | null
  /** The run's own title and summary, or a commit status's description. */
  summary: string | null
  /** Names of the job's steps that failed (GitHub Actions only). */
  failedSteps: string[]
  /** Errors the run pinned to files ("path:line message"). */
  annotations: string[]
  /** Up to how many more annotations there are than those listed (not read, or past the ones shown). */
  annotationsLeftOut: number
  /** The part of the job's log around the error (GitHub Actions only). */
  logExcerpt: string | null
  /** Why the log could not be read, when it was looked for. */
  logError: string | null
  /** Steps, annotations and log were not fetched: only the first few failures get them. */
  detailsSkipped: boolean
}

export interface CiFailureReport {
  /** The commit the checks ran on. */
  sha: string
  /** Checks still queued or running. */
  pending: string[]
  failures: CheckFailure[]
  /** Checks on the commit beyond the pages read: a report with none failed is then not the whole story. */
  unread: number
  /** Why the check runs could not be read; the commit statuses are still reported. */
  checksError: string | null
  /** Why the commit statuses could not be read; the check runs are still reported. */
  statusesError: string | null
}

/** Which runs the Actions tab lists: all of them, the failed ones, or those queued or running. */
export type WorkflowRunFilter = 'all' | 'failure' | 'active'

export const WORKFLOW_RUNS_PER_PAGE = 20

/** One run of a GitHub Actions workflow. */
export interface WorkflowRun {
  id: number
  /** The workflow's name ("CI"). */
  workflow: string
  /** What the run is about: the commit message's first line, or the pull request's title. */
  title: string
  number: number
  attempt: number
  /** What started it: push, pull_request, schedule, workflow_dispatch… */
  event: string
  /** 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending'. */
  status: string
  /** 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required' | …; null until it finishes. */
  conclusion: string | null
  branch: string | null
  sha: string
  actor: string | null
  createdAt: string
  /** When this attempt started: later than createdAt after a re-run. */
  startedAt: string
  updatedAt: string
  url: string
}

export interface WorkflowRunPage {
  /** Runs matching the filter, across every page. */
  total: number
  runs: WorkflowRun[]
}

export interface WorkflowStep {
  number: number
  name: string
  status: string
  conclusion: string | null
  startedAt: string | null
  completedAt: string | null
}

/** One job of a run, with its steps. */
export interface WorkflowJob {
  id: number
  name: string
  status: string
  conclusion: string | null
  startedAt: string | null
  completedAt: string | null
  url: string | null
  steps: WorkflowStep[]
}

/** A workflow file the repository has on GitHub. */
export interface Workflow {
  id: number
  name: string
  /** `.github/workflows/build.yml` */
  path: string
  /** 'active' | 'disabled_manually' | 'disabled_inactivity' | …; only 'active' runs. */
  state: string
  url: string
}

/** One field the workflow asks for when run by hand (`on.workflow_dispatch.inputs`). */
export interface WorkflowDispatchInput {
  name: string
  description: string | null
  required: boolean
  /** 'string' | 'boolean' | 'choice' | 'number' | 'environment' */
  type: string
  default: string | null
  options: string[]
}

/** Whether a workflow can be run by hand on a branch, and what it asks for. */
export interface WorkflowDispatchForm {
  dispatchable: boolean
  inputs: WorkflowDispatchInput[]
}

/** Whether a workflow file is well formed; `line` is 1-based when known. */
export type WorkflowCheck = { ok: true } | { ok: false; message: string; line: number | null }

/** The versions of a GitHub Action (the `uses:` of a workflow step), as GitHub has them now. */
export interface ActionVersions {
  /** owner/repo. */
  action: string
  /** Tag of the latest release, or null when it has none. */
  latest: string | null
  /** Major tags ("v7", "v6"…), newest first. */
  majors: string[]
}

/** "actions/checkout@v4" or "github/codeql-action/init@v3" → "actions/checkout", "github/codeql-action"; null when it is not one. */
export function actionRepository(uses: string): string | null {
  const [owner, repo] = uses.trim().split('@')[0].split('/')
  // Owners are letters, digits and hyphens: "./local" and "docker://x" are not on GitHub.
  return owner && repo && /^[a-z\d-]+$/i.test(owner) && /^[\w.-]+$/.test(repo) ? `${owner}/${repo}` : null
}

/** A check run or a commit status on the PR's head commit, in one shape. */
export interface PullRequestCheck {
  name: string
  /** 'queued' | 'in_progress' | 'completed' (commit statuses: 'pending' maps to 'in_progress'). */
  status: string
  /** 'success' | 'failure' | 'neutral' | 'skipped' | 'cancelled' | 'timed_out' | 'error' | …; null while running. */
  conclusion: string | null
  url: string | null
}

export interface PullRequestReviewSummary {
  authorLogin: string
  /** 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' */
  state: string
}

/** What a branch demands before changes land on it (rulesets + classic protection). */
export interface BranchRules {
  /** Changes may only arrive through a pull request. */
  requiresPullRequest: boolean
  /** Null when neither rulesets nor protection could be read. */
  requiredChecks: string[] | null
  requiredApprovals: number | null
}

/** GraphQL's reviewDecision, with its "no review rule applies" null spelled out. */
export type ReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'NOT_REQUIRED'

/** What decides whether a PR can be merged right now. */
export interface PullRequestStatus {
  pr: PullRequest
  checks: PullRequestCheck[]
  /** Set when the checks or statuses could not be read (e.g. a token without that permission). */
  checksError: string | null
  /** Latest review per reviewer. */
  reviews: PullRequestReviewSummary[]
  /** Set when the reviews could not be read — an empty list then means "unknown", not "no approvals". */
  reviewsError: string | null
  /** GitHub's own verdict on reviews, readable without admin; null when it could not be read. */
  reviewDecision: ReviewDecision | null
  /** From branch protection and rulesets on the base branch; null when unreadable. */
  requiredChecks: string[] | null
  requiredApprovals: number | null
}

export interface CreatePullRequestInput {
  title: string
  body: string
  head: string
  base: string
  draft: boolean
}

/** Where a new repository can be created: the signed-in account or one of its organizations. */
export interface RepositoryOwner {
  login: string
  kind: 'user' | 'org'
  avatarUrl: string
}

export interface PublishRepositoryInput {
  /** Account or organization login; the signed-in user's own login creates it under the account. */
  owner: string
  name: string
  description: string
  private: boolean
}

export interface PublishRepositoryResult {
  fullName: string
  htmlUrl: string
  branch: string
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

export interface RepositoryCollaborator {
  login: string
  avatarUrl: string
  /** A standard role, or the name of a custom role defined by the organization. */
  role: string
  /** False when access only comes from the organization or a team, which this repository cannot take away. */
  direct: boolean
}

export interface RepositoryInvitation {
  id: number
  /** Null when the invitation went to an e-mail address with no account behind it. */
  login: string | null
  avatarUrl: string | null
  role: string
  createdAt: string
  expired: boolean
}

export interface RepositoryCollaborators {
  /** As GitHub reports it: the remote URL can still name the owner from before a transfer or rename. */
  ownerLogin: string
  ownerKind: 'user' | 'org'
  /** GitHub only lists collaborators to accounts with write access or higher. */
  canView: boolean
  canAdminister: boolean
  collaborators: RepositoryCollaborator[]
  invitations: RepositoryInvitation[]
  /** Set when the invitations could not be read — an empty list then means "unknown", not "none". */
  invitationsError: string | null
}

/** 201 means GitHub sent an invitation; 204 means access changed right away. */
export type AddCollaboratorResult = { kind: 'invited'; invitation: RepositoryInvitation } | { kind: 'added' }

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

/** An invitation the signed-in account received to join someone's repository. */
export interface ReceivedInvitation {
  id: number
  repoFullName: string
  /** The invitation's page on GitHub. */
  htmlUrl: string
  isPrivate: boolean
  /** GitHub can leave this out, for instance when the account that invited was deleted. */
  inviterLogin: string | null
  inviterAvatarUrl: string | null
  role: string
  createdAt: string
}

/** An unread item from GitHub's notifications: a pull request, an issue, a mention, and so on. */
export interface GitHubNotification {
  id: string
  /** GitHub's subject type, such as PullRequest or Issue. */
  kind: string
  /** Why GitHub notified this account, such as review_requested or mention. */
  reason: string
  title: string
  repoFullName: string
  htmlUrl: string
  updatedAt: string
}

/** Someone starring a repository the signed-in account owns or works on through an organization. */
export interface RepositoryStar {
  repoFullName: string
  login: string
  avatarUrl: string
  profileUrl: string
  starredAt: string
}

/** One account offered while typing who to invite. */
export interface GitHubUserSuggestion {
  login: string
  /** The profile name, when the person set one. It is what tells two similar logins apart. */
  name: string | null
  avatarUrl: string
}

/** A people search: how many accounts matched, and the few best of them that came back. */
export interface GitHubUserSearchResult {
  total: number
  users: GitHubUserSuggestion[]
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

export type PullRequestReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'

export interface PullRequestReviewCommentInput {
  path: string
  body: string
  line: number
}

// --- Forks --------------------------------------------------------------------

export interface ForkTarget {
  owner: string
  name: string
}

const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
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

export interface ForkSource {
  owner: string
  name: string
  fullName: string
  description: string | null
  htmlUrl: string
  cloneUrl: string
  defaultBranch: string
  stars: number
  forks: number
  private: boolean
  archived: boolean
  /** The repository is itself a fork of this one ("owner/repo"). */
  parentFullName: string | null
  /** The signed-in account can push here, so a fork is optional. */
  canPush: boolean
  /** The account owns it: GitHub does not fork a repository into its own owner. */
  ownedByViewer: boolean
  /** The signed-in account's login, the default owner of the fork. */
  viewerLogin: string
  /** A fork of it the account already has, under the account's login. */
  existingFork: ForkedRepository | null
}

export interface ForkInput {
  /** An organization to fork into; omitted, the fork goes to the account. */
  organization?: string
  /** Copy only the default branch, as github.com suggests. */
  defaultBranchOnly: boolean
}

export interface ForkedRepository {
  owner: string
  name: string
  fullName: string
  cloneUrl: string
  htmlUrl: string
}

export interface ForkResult extends ForkedRepository {
  /** Clone URL of the original, to add as the `upstream` remote. */
  upstreamCloneUrl: string
  /** The original's default branch, the one `upstream` follows. */
  upstreamDefaultBranch: string
}

/** Where a fork's clone stands against its original (the `upstream` remote). */
export interface UpstreamStatus {
  url: string
  /** "owner/repo" when the URL is a GitHub one. */
  fullName: string | null
  /** The original's main branch, and the local branch kept in step with it. */
  branch: string
  /** Commits on the original's branch that the local one does not have yet. */
  behind: number
  /** Commits on the local branch that the original does not have. */
  ahead: number
  /** The local branch exists (a fork's clone has it; a stray remote may not). */
  hasLocalBranch: boolean
}

export interface UpstreamSyncResult {
  branch: string
  /** How many of the original's commits came in. */
  brought: number
  /** The fork on GitHub (origin) got them too. */
  pushed: boolean
  /** Why sending them to origin failed; the local branch is updated anyway. */
  pushError?: string
}
