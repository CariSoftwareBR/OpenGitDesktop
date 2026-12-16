import { apiBaseForHost, credentialKey, graphqlUrlForHost, isValidGitHubHost, nextPageUrl } from '../shared/githubRemote'
import { isSameOrigin } from '../shared/sameOrigin'
import { getSecret, saveSecret, deleteSecret } from './credentials'
import { httpFetch } from './httpFetch'
import { tMain } from './i18n'
import { githubNoreplyEmail, type GithubIdentitySuggestion } from '../shared/identity'
import type {
  AddCollaboratorResult,
  BranchRules,
  CheckFailure,
  CiFailureReport,
  CreateIssueInput,
  CreatePullRequestInput,
  ForkedRepository,
  ForkInput,
  ForkResult,
  ForkSource,
  GitHubRepoSummary,
  GitHubNotification,
  GitHubUser,
  GitHubUserSearchResult,
  GitHubUserSuggestion,
  Issue,
  IssueCloseReason,
  IssueFilters,
  IssueList,
  IssueState,
  MergeMethod,
  PullRequest,
  PullRequestCheck,
  PullRequestComment,
  PullRequestFile,
  PullRequestReviewSummary,
  PullRequestSearchHit,
  PullRequestState,
  PullRequestStatus,
  ReceivedInvitation,
  RepositoryCollaborators,
  RepositoryInvitation,
  RepositoryOwner,
  RepositoryRole,
  RepositorySearchResult,
  RepositorySearchSort,
  RepositoryStar,
  ReviewDecision,
  ActionVersions,
  Workflow,
  WorkflowDispatchForm,
  WorkflowJob,
  WorkflowRun,
  WorkflowRunFilter,
  WorkflowRunPage
} from '../shared/github'
import { isGitHubLogin, WORKFLOW_RUNS_PER_PAGE } from '../shared/github'
import { ciLogExcerpt, ciLogText, isExitCodeNotice } from '../shared/ciLog'
import { parseWorkflowDispatch } from './workflowFile'

// Every GitHub REST call runs here, in main, so the access token never crosses
// the IPC boundary. The renderer names a host (plus owner/repo) and gets back
// mapped objects; the token is resolved from the OS secret store per call and
// stays in this process. This mirrors what aiProxy.ts already does for AI
// providers.

// Carries the HTTP status so callers can tell "this token is dead" (401) apart
// from "GitHub or the network is having a bad day" (5xx, rate limit, offline).
// Only the first justifies throwing the stored credential away.
class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'GitHubApiError'
  }
}

async function requireToken(host: string): Promise<string> {
  const token = await getSecret(credentialKey(host))
  if (!token) {
    throw new Error(tMain().github.notAuthenticated(host))
  }
  return token
}

async function request<T>(host: string, path: string, token: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  return (await send<T>(`${apiBaseForHost(host)}${path}`, token, init, timeoutMs)).data
}

async function send<T>(
  url: string,
  token: string,
  init?: RequestInit,
  timeoutMs?: number
): Promise<{ data: T; next: string | null }> {
  const response = await httpFetch(url, {
    // GitHub answers GETs with "Cache-Control: private, max-age=60" and
    // Chromium's net.fetch honours it, so without this a list re-read right
    // after a write (new comment, created PR) or the mergeable retry came back
    // from cache, up to a minute stale. "no-cache" still revalidates with the
    // ETag, so an unchanged resource costs a 304, not a full response.
    cache: 'no-cache',
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      // Honoured by Chromium's cache layer itself, whatever net.fetch does
      // with the `cache` option above.
      'Cache-Control': 'no-cache',
      ...init?.headers
    }
  }, timeoutMs ? { timeoutMs } : undefined)

  if (!response.ok) {
    let message = tMain().github.requestRejected(response.status)
    try {
      // `errors` comes as objects ({ message }) from most endpoints but as bare
      // strings from others (reviews: "Review Can not request changes on your
      // own pull request") — reading only `.message` turned those into the
      // generic "(422)" with the actual reason thrown away.
      const body = (await response.json()) as { message?: string; errors?: (string | { message?: string })[] }
      const parts = [body.message, ...(body.errors ?? []).map((e) => (typeof e === 'string' ? e : e?.message))].filter(
        Boolean
      )
      if (parts.length > 0 && !(parts.length === 1 && parts[0] === 'Unprocessable Entity')) {
        message = parts.join(' — ')
      }
    } catch {
      // ignore body parse failure, keep generic message
    }
    throw new GitHubApiError(message, response.status)
  }

  const next = nextPageUrl(response.headers.get('link'))
  if (response.status === 204 || response.status === 205) return { data: undefined as T, next }
  return { data: (await response.json()) as T, next }
}

/**
 * GraphQL answers 200 even on failure, with the reasons in `errors`.
 * `partial` keeps a payload that arrived next to those errors. Stars need it:
 * one repository the token cannot see comes back as a null node plus an error,
 * and throwing there used to drop every star and fail the whole inbox refresh.
 * Callers that require a complete answer leave it off.
 */
async function graphql<T>(
  host: string,
  token: string,
  query: string,
  variables: Record<string, unknown>,
  partial = false
): Promise<T> {
  const { data } = await send<{ data?: T; errors?: { message: string }[] }>(graphqlUrlForHost(host), token, {
    method: 'POST',
    body: JSON.stringify({ query, variables })
  })
  if (!data.data || (data.errors?.length && !partial)) {
    throw new GitHubApiError(data.errors?.map((e) => e.message).join(' — ') || tMain().github.requestRejected(200), 200)
  }
  return data.data
}

/**
 * Follows the `Link: rel="next"` chain. A single page stops at per_page=100, so
 * anyone with more repositories (or a PR touching more files) silently lost the
 * rest. maxPages is only a guard against a runaway loop — GitHub itself caps a
 * PR's file list at 3000 entries.
 */
async function requestAll<T>(host: string, path: string, token: string, maxPages = 50): Promise<T[]> {
  const items: T[] = []
  const base = apiBaseForHost(host)
  let url: string | null = `${base}${path}`
  for (let page = 0; url && page < maxPages; page++) {
    const { data, next }: { data: T[]; next: string | null } = await send<T[]>(url, token)
    items.push(...data)
    // The token rides along on every page, so only follow links that stay on
    // the API host we were asked to talk to.
    url = next && isSameOrigin(next, base) ? next : null
  }
  return items
}

/**
 * A list GitHub wraps in an object with its total (check runs, jobs, runs), a
 * page of 100 at a time up to `maxPages`.
 */
async function requestCounted<T>(host: string, path: string, key: string, token: string, maxPages: number): Promise<{ items: T[]; total: number }> {
  const items: T[] = []
  let total = 0
  for (let page = 1; page <= maxPages; page++) {
    const found = await request<Record<string, unknown> & { total_count: number }>(host, `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, token)
    const list = (found[key] as T[] | undefined) ?? []
    total = found.total_count
    items.push(...list)
    if (list.length < 100 || items.length >= total) break
  }
  return { items, total }
}

// --- shapes as GitHub returns them, mapped to shared/github.ts below ---

interface ApiUser {
  login: string
  name: string | null
  avatar_url: string
}

interface ApiRepo {
  full_name: string
  html_url?: string
  default_branch?: string
  name: string
  owner: { login: string }
  clone_url: string
  private: boolean
  description?: string | null
  language?: string | null
  pushed_at?: string | null
  updated_at?: string | null
  fork?: boolean
  archived?: boolean
}

interface ApiPullRequest {
  number: number
  title: string
  body: string | null
  state: 'open' | 'closed'
  draft: boolean
  merged_at: string | null
  head: { ref: string; sha: string; repo?: { owner?: { login: string } } | null }
  base: { ref: string }
  mergeable?: boolean | null
  mergeable_state?: string | null
  user: { login: string }
  html_url: string
  created_at: string
}

function toUser(user: ApiUser): GitHubUser {
  return { login: user.login, name: user.name, avatarUrl: user.avatar_url }
}

function toRepo(repo: ApiRepo): GitHubRepoSummary {
  return {
    fullName: repo.full_name,
    name: repo.name,
    owner: repo.owner.login,
    cloneUrl: repo.clone_url,
    private: repo.private,
    description: repo.description ?? null,
    language: repo.language ?? null,
    updatedAt: repo.pushed_at ?? repo.updated_at ?? null,
    fork: Boolean(repo.fork),
    archived: Boolean(repo.archived)
  }
}

function toPullRequest(pr: ApiPullRequest): PullRequest {
  return {
    number: pr.number,
    title: pr.title,
    body: pr.body,
    state: pr.state,
    draft: pr.draft,
    merged: Boolean(pr.merged_at),
    headRef: pr.head.ref,
    headSha: pr.head.sha,
    headOwner: pr.head.repo?.owner?.login ?? null,
    baseRef: pr.base.ref,
    mergeable: pr.mergeable ?? null,
    mergeableState: pr.mergeable_state ?? null,
    authorLogin: pr.user.login,
    htmlUrl: pr.html_url,
    createdAt: pr.created_at
  }
}

// --- session ---

/** Validates a token against /user without persisting it. */
export async function fetchUser(host: string, token: string): Promise<GitHubUser> {
  return toUser(await request<ApiUser>(host, '/user', token))
}

// Where the user types the host (a GitHub Enterprise name) instead of it being
// parsed from a remote: refused with a message in the app's language.
function assertTypedHost(host: string): void {
  if (!isValidGitHubHost(host)) throw new Error(tMain().github.invalidHost(host))
}

/** Persists a token only after it proves valid, so a typo never gets stored. */
export async function saveToken(host: string, token: string): Promise<GitHubUser> {
  assertTypedHost(host)
  const trimmed = token.trim()
  if (!trimmed) throw new Error(tMain().github.tokenRequired)
  const user = await fetchUser(host, trimmed)
  await saveSecret(credentialKey(host), trimmed)
  return user
}

/**
 * Null when there is no stored token or it no longer works — not an error.
 *
 * A 401 means the user revoked the grant (or the token was deleted), so the
 * stored credential is dead and gets removed here. That matters beyond tidiness:
 * buildAuthEnv() in gitProcess.ts injects the stored token *and* disables the
 * system credential helper for that invocation, so leaving a dead token behind
 * makes push/fetch fail with 401 instead of falling back to Git Credential
 * Manager. Anything other than a 401 — offline, 5xx, rate limit — is not proof
 * the token is bad, and must never cost a working user their credential.
 */
export async function getSession(host: string): Promise<GitHubUser | null> {
  const token = await getSecret(credentialKey(host))
  if (!token) return null
  try {
    return await fetchUser(host, token)
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 401) {
      await deleteSecret(credentialKey(host))
    }
    return null
  }
}

export async function logout(host: string): Promise<void> {
  await deleteSecret(credentialKey(host))
}

/**
 * Name and e-mails the signed-in account could commit with. /user/emails needs
 * the user:email scope, which a token may lack: then only the public e-mail
 * (if any) and the no-reply address are offered.
 */
export async function getIdentitySuggestion(host: string): Promise<GithubIdentitySuggestion> {
  const token = await requireToken(host)
  const user = await request<{ id: number; login: string; name: string | null; email: string | null }>(host, '/user', token)
  let emails: string[] = []
  try {
    const listed = await request<{ email: string; verified: boolean }[]>(host, '/user/emails', token)
    emails = listed.filter((e) => e.verified).map((e) => e.email)
  } catch {
    emails = user.email ? [user.email] : []
  }
  const noreply = githubNoreplyEmail(user.id, user.login)
  return { login: user.login, name: user.name, noreply, emails: emails.filter((e) => e.toLowerCase() !== noreply.toLowerCase()) }
}

// --- repositories ---

export async function listUserRepos(host: string): Promise<GitHubRepoSummary[]> {
  const token = await requireToken(host)
  return listUserReposWithToken(host, token)
}

/**
 * The "Personal Token" tab lists repositories for a token the user just typed,
 * for an account that is deliberately not the signed-in one, so this variant
 * takes the token instead of reading the store — and never persists it.
 */
export async function listUserReposWithToken(host: string, token: string): Promise<GitHubRepoSummary[]> {
  assertTypedHost(host)
  const repos = await requestAll<ApiRepo>(host, '/user/repos?per_page=100&sort=updated', token.trim())
  return repos.map(toRepo)
}

const REPO_SEARCH_MAX = 30

/**
 * Public repositories anywhere on the host, for questions that are not about
 * the user's own. The query keeps GitHub's search qualifiers (language:,
 * stars:>, topic:) on purpose: they are how a search gets narrowed. The search
 * runs with the account's token, which would also bring the private ones it can
 * see: is:public keeps them out.
 */
export async function searchRepositories(
  host: string,
  query: string,
  sort: RepositorySearchSort,
  limit: number
): Promise<RepositorySearchResult> {
  const token = await requireToken(host)
  const params = new URLSearchParams({ q: `${query} is:public`, per_page: String(Math.min(Math.max(1, limit), REPO_SEARCH_MAX)) })
  if (sort !== 'best-match') params.set('sort', sort)
  const found = await request<{ total_count: number; items: (ApiRepo & { stargazers_count: number; forks_count: number; html_url: string })[] }>(
    host,
    `/search/repositories?${params}`,
    token
  )
  return {
    total: found.total_count,
    // updated_at, not the last push toRepo prefers: it is what sort=updated orders by.
    items: found.items.map((repo) => ({
      ...toRepo(repo),
      updatedAt: repo.updated_at ?? null,
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      htmlUrl: repo.html_url
    }))
  }
}

// --- pull requests ---

export async function listPullRequests(
  host: string,
  owner: string,
  repo: string,
  state: PullRequestState = 'open',
  /** Only PRs from this branch of owner/repo, however old. */
  headBranch?: string
): Promise<PullRequest[]> {
  const token = await requireToken(host)
  const head = headBranch ? `&head=${encodeURIComponent(`${owner}:${headBranch}`)}` : ''
  const prs = await request<ApiPullRequest[]>(
    host,
    `${repositoryPath(owner, repo)}/pulls?state=${state}&per_page=50${head}`,
    token
  )
  return prs.map(toPullRequest)
}

interface ApiIssueSearch {
  items: {
    number: number
    title: string
    state: 'open' | 'closed'
    draft?: boolean
    user: { login: string } | null
    created_at: string
    html_url: string
    pull_request?: { merged_at: string | null }
  }[]
}

/** GitHub allows at most five OR between terms in one search. */
const MAX_SEARCH_TERMS = 6

/**
 * The terms as one search clause matching any of them. Every term is quoted:
 * one like "repo:other/x" or "is:open" is then a word to find, not a qualifier.
 */
function anyOfTerms(terms: string[]): string | null {
  const words = terms
    .slice(0, MAX_SEARCH_TERMS)
    .map((term) => term.replace(/"/g, '').trim())
    .filter(Boolean)
    .map((term) => `"${term}"`)
  if (words.length === 0) return null
  return words.length > 1 ? `(${words.join(' OR ')})` : words[0]
}

/**
 * Pull requests of owner/repo whose title or description has any of the terms,
 * and/or by one author, newest first. GitHub's search cannot filter by file:
 * pullRequestsForCommit covers that from the commits' side.
 */
export async function searchPullRequests(
  host: string,
  owner: string,
  repo: string,
  terms: string[],
  author?: string,
  state: PullRequestState = 'all'
): Promise<PullRequestSearchHit[]> {
  const login = author?.trim().replace(/^@/, '')
  if (login && !isGitHubLogin(login)) throw new Error(tMain().github.invalidLogin(login))
  const token = await requireToken(host)
  const parts = [`repo:${owner}/${repo}`, 'is:pr', 'in:title,body']
  if (state !== 'all') parts.push(`is:${state}`)
  const words = anyOfTerms(terms)
  if (words) parts.push(words)
  if (login) parts.push(`author:${login}`)
  const found = await request<ApiIssueSearch>(
    host,
    `/search/issues?q=${encodeURIComponent(parts.join(' '))}&sort=created&order=desc&per_page=30`,
    token
  )
  return found.items.map((item) => ({
    number: item.number,
    title: item.title,
    state: item.state,
    merged: Boolean(item.pull_request?.merged_at),
    draft: item.draft ?? false,
    authorLogin: item.user?.login ?? '',
    createdAt: item.created_at,
    htmlUrl: item.html_url
  }))
}

/**
 * The pull requests a commit came in through, its squash or merge commit included.
 * A commit GitHub doesn't have (only local, 422) came through none; any other
 * failure is thrown, so it isn't mistaken for that.
 */
export async function pullRequestsForCommit(host: string, owner: string, repo: string, sha: string): Promise<PullRequest[]> {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(tMain().github.invalidCommit(sha))
  const token = await requireToken(host)
  try {
    const prs = await request<ApiPullRequest[]>(host, `${repositoryPath(owner, repo)}/commits/${sha}/pulls`, token)
    return prs.map(toPullRequest)
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 422) return []
    throw err
  }
}

export async function getPullRequest(
  host: string,
  owner: string,
  repo: string,
  number: number
): Promise<PullRequest> {
  const token = await requireToken(host)
  const path = `${repositoryPath(owner, repo)}/pulls/${number}`
  const pr = await request<ApiPullRequest>(host, path, token)

  // GitHub computes `mergeable` lazily: the first read of a PR it has not
  // examined recently returns null and kicks off the background check. One
  // retry is enough in practice, and a still-null answer is reported honestly
  // rather than guessed at. Only open PRs are worth retrying — a closed or
  // merged one reports null permanently, so retrying would just add a second
  // request and a delay to every closed PR opened in the UI.
  const worthRetrying = pr.state === 'open' && !pr.merged_at
  if (worthRetrying && (pr.mergeable === null || pr.mergeable === undefined)) {
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const retried = await request<ApiPullRequest>(host, path, token).catch(() => null)
    if (retried) return toPullRequest(retried)
  }
  return toPullRequest(pr)
}

interface ApiCheckRun {
  id: number
  name: string
  status: string
  conclusion: string | null
  html_url: string | null
  started_at: string | null
  head_sha?: string
  app?: { slug?: string } | null
  output?: { title?: string | null; summary?: string | null; annotations_count?: number } | null
}

interface ApiCommitStatus {
  context: string
  state: 'pending' | 'success' | 'failure' | 'error'
  target_url: string | null
  description?: string | null
}

/**
 * One run per check name. A workflow triggered by both push and pull_request
 * leaves one run per event on the same commit, under the same name; the newest
 * is the one that counts. A run not started yet (null) is newer than any started one.
 */
function latestCheckRuns(runs: ApiCheckRun[]): ApiCheckRun[] {
  const newest = new Map<string, ApiCheckRun>()
  for (const r of runs) {
    const kept = newest.get(r.name)
    const newer = !kept || (kept.started_at !== null && (r.started_at === null || r.started_at > kept.started_at))
    if (newer) newest.set(r.name, r)
  }
  return [...newest.values()]
}

interface ApiRule {
  type: string
  parameters?: {
    required_status_checks?: { context: string }[]
    required_approving_review_count?: number
  }
}

interface ApiBranchProtection {
  required_pull_request_reviews?: { required_approving_review_count?: number } | null
}

interface ApiBranch {
  protection?: {
    required_status_checks?: { contexts?: string[]; checks?: { context: string }[] } | null
  }
}

/**
 * What the branch demands of changes headed into it. Requirements may come
 * from rulesets, classic protection, or both; any of the reads may be refused
 * (the protection endpoint is admin-only), so this never throws and leaves
 * null for what no read could establish.
 */
async function readBranchRules(
  host: string,
  token: string,
  owner: string,
  repo: string,
  branchName: string,
  timeoutMs?: number
): Promise<BranchRules> {
  const base = repositoryPath(owner, repo)
  const branch =branchName.split('/').map(encodeURIComponent).join('/')
  const [rules, branchInfo, protection] = await Promise.allSettled([
    request<ApiRule[]>(host, `${base}/rules/branches/${branch}`, token, undefined, timeoutMs),
    request<ApiBranch>(host, `${base}/branches/${branch}`, token, undefined, timeoutMs),
    // Admin-only: the one place classic protection states its review rule.
    request<ApiBranchProtection>(host, `${base}/branches/${branch}/protection`, token, undefined, timeoutMs)
  ])

  let requiresPullRequest = false
  let requiredChecks: string[] | null = null
  let requiredApprovals: number | null = null
  if (rules.status === 'fulfilled') {
    requiredChecks = []
    for (const rule of rules.value) {
      if (rule.type === 'required_status_checks') {
        requiredChecks.push(...(rule.parameters?.required_status_checks ?? []).map((c) => c.context))
      } else if (rule.type === 'pull_request') {
        requiresPullRequest = true
        const count = rule.parameters?.required_approving_review_count ?? 0
        requiredApprovals = Math.max(requiredApprovals ?? 0, count)
      }
    }
  }
  if (branchInfo.status === 'fulfilled') {
    const classic = branchInfo.value.protection?.required_status_checks
    const contexts = [...(classic?.contexts ?? []), ...(classic?.checks ?? []).map((c) => c.context)]
    requiredChecks = [...(requiredChecks ?? []), ...contexts]
  }
  if (protection.status === 'fulfilled' && protection.value.required_pull_request_reviews) {
    requiresPullRequest = true
    const count = protection.value.required_pull_request_reviews.required_approving_review_count ?? 0
    requiredApprovals = Math.max(requiredApprovals ?? 0, count)
  }

  return { requiresPullRequest, requiredChecks: requiredChecks ? [...new Set(requiredChecks)] : null, requiredApprovals }
}

// Asked on every commit, in front of the user: a slow or absent network must
// cost a few seconds, not the 30 s default, before the commit goes ahead.
const BRANCH_RULES_TIMEOUT_MS = 5_000

export async function getBranchRules(host: string, owner: string, repo: string, branch: string): Promise<BranchRules> {
  return readBranchRules(host, await requireToken(host), owner, repo, branch, BRANCH_RULES_TIMEOUT_MS)
}

/**
 * Everything that decides whether the merge button is green: mergeable_state,
 * the head commit's check runs and commit statuses, the reviews, and what the
 * base branch requires. Each side read is allowed to fail on its own — a
 * fine-grained token without "Checks" access must still get the reviews back.
 */
export async function getPullRequestStatus(
  host: string,
  owner: string,
  repo: string,
  number: number
): Promise<PullRequestStatus> {
  const pr = await getPullRequest(host, owner, repo, number)
  const token = await requireToken(host)
  const base = repositoryPath(owner, repo)

  const pendingRules = readBranchRules(host, token, owner, repo, pr.baseRef)
  const [runs, statuses, reviews, decision] = await Promise.allSettled([
    request<{ total_count: number; check_runs: ApiCheckRun[] }>(host, `${base}/commits/${pr.headSha}/check-runs?per_page=100`, token),
    request<{ statuses: ApiCommitStatus[] }>(host, `${base}/commits/${pr.headSha}/status?per_page=100`, token),
    requestAll<{ user: { login: string } | null; state: string }>(host, `${base}/pulls/${number}/reviews?per_page=100`, token),
    graphql<{ repository: { pullRequest: { reviewDecision: Exclude<ReviewDecision, 'NOT_REQUIRED'> | null } | null } | null }>(
      host,
      token,
      'query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewDecision } } }',
      { owner, repo, number }
    )
  ])

  const checks: PullRequestCheck[] = []
  const checkErrors: string[] = []
  if (runs.status === 'fulfilled') {
    for (const r of latestCheckRuns(runs.value.check_runs)) {
      checks.push({ name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url })
    }
    if (runs.value.total_count > runs.value.check_runs.length) {
      checkErrors.push(tMain().github.checkRunsTruncated(runs.value.check_runs.length, runs.value.total_count))
    }
  } else {
    checkErrors.push(String(runs.reason?.message ?? runs.reason))
  }
  // The combined status already holds only the latest state per context.
  if (statuses.status === 'fulfilled') {
    for (const s of statuses.value.statuses) {
      const pending = s.state === 'pending'
      checks.push({
        name: s.context,
        status: pending ? 'in_progress' : 'completed',
        conclusion: pending ? null : s.state,
        url: s.target_url
      })
    }
  } else {
    checkErrors.push(String(statuses.reason?.message ?? statuses.reason))
  }

  // Reviews come oldest first. A plain comment does not withdraw an earlier
  // approval or change request, so it only counts when it is all there is.
  const latestReview = new Map<string, PullRequestReviewSummary>()
  if (reviews.status === 'fulfilled') {
    for (const r of reviews.value) {
      if (!r.user || r.state === 'PENDING') continue
      const previous = latestReview.get(r.user.login)
      if (r.state === 'COMMENTED' && previous && previous.state !== 'COMMENTED') continue
      latestReview.set(r.user.login, { authorLogin: r.user.login, state: r.state })
    }
  }
  const reviewsError = reviews.status === 'rejected' ? String(reviews.reason?.message ?? reviews.reason) : null

  let reviewDecision: ReviewDecision | null = null
  if (decision.status === 'fulfilled' && decision.value.repository?.pullRequest) {
    reviewDecision = decision.value.repository.pullRequest.reviewDecision ?? 'NOT_REQUIRED'
  }
  const rules = await pendingRules

  return {
    pr,
    checks,
    checksError: checkErrors.length > 0 ? checkErrors.join(' — ') : null,
    reviews: [...latestReview.values()],
    reviewsError,
    reviewDecision,
    requiredChecks: rules.requiredChecks,
    requiredApprovals: rules.requiredApprovals
  }
}

export async function createPullRequest(
  host: string,
  owner: string,
  repo: string,
  input: CreatePullRequestInput
): Promise<PullRequest> {
  const token = await requireToken(host)
  const pr = await request<ApiPullRequest>(host, `${repositoryPath(owner, repo)}/pulls`, token, {
    method: 'POST',
    body: JSON.stringify(input)
  })
  return toPullRequest(pr)
}

export async function listPullRequestFiles(
  host: string,
  owner: string,
  repo: string,
  number: number
): Promise<PullRequestFile[]> {
  const token = await requireToken(host)
  const files = await requestAll<
    { filename: string; status: string; additions: number; deletions: number; patch?: string }
  >(host, `${repositoryPath(owner, repo)}/pulls/${number}/files?per_page=100`, token)
  return files.map((f) => ({
    filename: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch
  }))
}

export async function listPullRequestComments(
  host: string,
  owner: string,
  repo: string,
  number: number
): Promise<PullRequestComment[]> {
  const token = await requireToken(host)
  const [conversation, reviewComments] = await Promise.all([
    readIssueComments(host, owner, repo, number, token),
    requestAll<{ id: number; user: { login: string }; body: string; created_at: string; path: string; line: number | null }>(
      host,
      `${repositoryPath(owner, repo)}/pulls/${number}/comments?per_page=100`,
      token
    )
  ])
  const inline = reviewComments.map((c) => ({
    id: c.id,
    authorLogin: c.user.login,
    body: c.line != null ? `\`${c.path}:${c.line}\`\n\n${c.body}` : `\`${c.path}\`\n\n${c.body}`,
    createdAt: c.created_at
  }))
  return [...conversation, ...inline].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

/** The conversation of an issue or a pull request: both are issues to GitHub. */
interface ApiIssueComment {
  id: number
  user: { login: string } | null
  body: string
  created_at: string
}

function toIssueComment(c: ApiIssueComment): PullRequestComment {
  return { id: c.id, authorLogin: c.user?.login ?? '', body: c.body, createdAt: c.created_at }
}

async function readIssueComments(host: string, owner: string, repo: string, number: number, token: string): Promise<PullRequestComment[]> {
  const comments = await requestAll<ApiIssueComment>(host, `${repositoryPath(owner, repo)}/issues/${number}/comments?per_page=100`, token)
  return comments.map(toIssueComment)
}

/** Posts on the conversation of a pull request or an issue: GitHub has one endpoint for both. */
export async function addPullRequestComment(
  host: string,
  owner: string,
  repo: string,
  number: number,
  body: string
): Promise<PullRequestComment> {
  const token = await requireToken(host)
  // The created comment is returned so the UI can show it right away: GitHub's
  // list endpoint often lags a moment behind the write that just succeeded.
  const created = await request<{ id: number; user: { login: string }; body: string; created_at: string }>(
    host,
    `${repositoryPath(owner, repo)}/issues/${number}/comments`,
    token,
    { method: 'POST', body: JSON.stringify({ body }) }
  )
  return { id: created.id, authorLogin: created.user.login, body: created.body, createdAt: created.created_at }
}

export async function mergePullRequest(
  host: string,
  owner: string,
  repo: string,
  number: number,
  method: MergeMethod,
  commitTitle?: string,
  commitMessage?: string,
  /** GitHub refuses the merge (409) if the PR head is no longer this commit. */
  sha?: string
): Promise<void> {
  const token = await requireToken(host)
  await request(host, `${repositoryPath(owner, repo)}/pulls/${number}/merge`, token, {
    method: 'PUT',
    body: JSON.stringify({ merge_method: method, commit_title: commitTitle, commit_message: commitMessage, sha })
  })
}

export async function setPullRequestState(
  host: string,
  owner: string,
  repo: string,
  number: number,
  state: 'open' | 'closed'
): Promise<void> {
  const token = await requireToken(host)
  await request(host, `${repositoryPath(owner, repo)}/pulls/${number}`, token, {
    method: 'PATCH',
    body: JSON.stringify({ state })
  })
}

/**
 * A single inline comment. The review endpoint would need a top-level body too
 * (GitHub requires it for the COMMENT event), which would publish the same text
 * twice — once on the line and once in the conversation timeline.
 */
export async function addPullRequestReviewComment(
  host: string,
  owner: string,
  repo: string,
  number: number,
  body: string,
  commitId: string,
  path: string,
  line: number
): Promise<PullRequestComment> {
  const token = await requireToken(host)
  const created = await request<{ id: number; user: { login: string }; body: string; created_at: string }>(
    host,
    `${repositoryPath(owner, repo)}/pulls/${number}/comments`,
    token,
    { method: 'POST', body: JSON.stringify({ body, commit_id: commitId, path, line, side: 'RIGHT' }) }
  )
  // Same shape listPullRequestComments gives inline comments.
  return {
    id: created.id,
    authorLogin: created.user.login,
    body: `\`${path}:${line}\`\n\n${created.body}`,
    createdAt: created.created_at
  }
}

export async function submitPullRequestReview(
  host: string,
  owner: string,
  repo: string,
  number: number,
  event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
  body: string,
  commitId: string,
  comments: { path: string; body: string; line: number }[] = []
): Promise<void> {
  const token = await requireToken(host)
  await request(host, `${repositoryPath(owner, repo)}/pulls/${number}/reviews`, token, {
    method: 'POST',
    body: JSON.stringify({
      commit_id: commitId,
      event,
      body,
      comments: comments.map((comment) => ({
        path: comment.path,
        body: comment.body,
        line: comment.line,
        side: 'RIGHT'
      }))
    })
  })
}

// --- New repositories ---------------------------------------------------------

/**
 * The account plus its organizations. An organization that has not approved
 * this OAuth app, or a token without read:org, simply leaves orgs out — the
 * account itself is always offered.
 */
export async function listRepositoryOwners(host: string): Promise<RepositoryOwner[]> {
  const token = await requireToken(host)
  const me = await request<ApiUser>(host, '/user', token)
  const owners: RepositoryOwner[] = [{ login: me.login, kind: 'user', avatarUrl: me.avatar_url }]
  const orgs = await requestAll<{ login: string; avatar_url: string }>(host, '/user/orgs?per_page=100', token, 5).catch(() => [])
  for (const org of orgs) owners.push({ login: org.login, kind: 'org', avatarUrl: org.avatar_url })
  return owners
}

/** POST /user/repos, or /orgs/{org}/repos when `owner` is not the signed-in account. Never auto-initialized: the local history is what gets pushed. */
export async function createRepository(
  host: string,
  input: { owner: string; name: string; description: string; private: boolean }
): Promise<{ fullName: string; htmlUrl: string; cloneUrl: string }> {
  const token = await requireToken(host)
  const me = await request<ApiUser>(host, '/user', token)
  const path = input.owner.toLowerCase() === me.login.toLowerCase() ? '/user/repos' : `/orgs/${encodeURIComponent(input.owner)}/repos`
  const repo = await request<ApiRepo>(host, path, token, {
    method: 'POST',
    body: JSON.stringify({
      name: input.name,
      description: input.description || undefined,
      private: input.private,
      auto_init: false
    })
  })
  return { fullName: repo.full_name, htmlUrl: repo.html_url ?? `https://${host}/${repo.full_name}`, cloneUrl: repo.clone_url }
}

// --- Forks --------------------------------------------------------------------

interface ApiForkableRepo extends ApiRepo {
  html_url: string
  default_branch: string
  stargazers_count?: number
  forks_count?: number
  /** In KB; 0 for a repository with no commits. */
  size?: number
  permissions?: { push?: boolean }
  parent?: { full_name: string }
}

function toForked(repo: ApiRepo, host: string): ForkedRepository {
  return {
    owner: repo.owner.login,
    name: repo.name,
    fullName: repo.full_name,
    cloneUrl: repo.clone_url,
    htmlUrl: repo.html_url ?? `https://${host}/${repo.full_name}`
  }
}

/**
 * The repository to fork, plus what the dialog needs to say about it: whether
 * the account owns it or can already push, and a fork the account already has
 * under its login (GitHub would hand that one back instead of a new copy).
 */
export async function getForkSource(host: string, owner: string, repo: string): Promise<ForkSource> {
  const token = await requireToken(host)
  const [source, me] = await Promise.all([
    request<ApiForkableRepo>(host, repositoryPath(owner, repo), token).catch((err: unknown) => {
      if (err instanceof GitHubApiError && err.status === 404) throw new Error(tMain().github.forkSourceNotFound(`${owner}/${repo}`))
      throw err
    }),
    request<ApiUser>(host, '/user', token)
  ])
  const ownedByViewer = source.owner.login.toLowerCase() === me.login.toLowerCase()

  let existingFork: ForkedRepository | null = null
  if (!ownedByViewer) {
    const mine = await request<ApiForkableRepo>(host, repositoryPath(me.login, source.name), token).catch(() => null)
    if (mine?.fork && mine.parent?.full_name.toLowerCase() === source.full_name.toLowerCase()) existingFork = toForked(mine, host)
  }

  return {
    owner: source.owner.login,
    name: source.name,
    fullName: source.full_name,
    description: source.description ?? null,
    htmlUrl: source.html_url,
    cloneUrl: source.clone_url,
    defaultBranch: source.default_branch,
    stars: source.stargazers_count ?? 0,
    forks: source.forks_count ?? 0,
    private: source.private,
    archived: Boolean(source.archived),
    parentFullName: source.parent?.full_name ?? null,
    canPush: Boolean(source.permissions?.push),
    ownedByViewer,
    viewerLogin: me.login,
    existingFork
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * POST /repos/{owner}/{repo}/forks, then waits for the copy. GitHub answers
 * 202 at once and copies the git data in the background; cloning before it
 * finishes gets an empty repository. The fork is ready once it has a branch
 * — skipped for a source with no commits, which never gets one.
 */
export async function forkRepository(
  host: string,
  owner: string,
  repo: string,
  input: ForkInput,
  timing: { pollMs?: number; timeoutMs?: number } = {}
): Promise<ForkResult> {
  const { pollMs = 2000, timeoutMs = 120_000 } = timing
  const token = await requireToken(host)
  const source = await request<ApiForkableRepo>(host, repositoryPath(owner, repo), token)
  const fork = await request<ApiForkableRepo>(host, `${repositoryPath(owner, repo)}/forks`, token, {
    method: 'POST',
    body: JSON.stringify({ organization: input.organization || undefined, default_branch_only: input.defaultBranchOnly })
  })
  const result: ForkResult = { ...toForked(fork, host), upstreamCloneUrl: source.clone_url, upstreamDefaultBranch: source.default_branch }
  if (source.size === 0) return result

  const branchesPath = `${repositoryPath(fork.owner.login, fork.name)}/branches?per_page=1`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    // 404 (not there yet) or 409 (still empty) while GitHub copies it: keep
    // waiting. Anything else — a dead token, no network — is a real failure.
    const branches = await request<unknown[]>(host, branchesPath, token).catch((err: unknown) => {
      if (err instanceof GitHubApiError && (err.status === 404 || err.status === 409)) return []
      throw err
    })
    if (branches.length > 0) return result
    if (Date.now() >= deadline) throw new Error(tMain().github.forkNotReady(result.htmlUrl))
    await sleep(pollMs)
  }
}

// --- Issues -----------------------------------------------------------------

interface ApiIssue {
  number: number
  title: string
  body: string | null
  state: IssueState
  state_reason?: string | null
  user: { login: string } | null
  labels: (string | { name?: string })[]
  assignees?: { login: string }[] | null
  comments: number
  created_at: string
  html_url: string
  /** Present when the "issue" is really a pull request. */
  pull_request?: unknown
}

function toIssue(issue: ApiIssue): Issue {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    stateReason: issue.state_reason ?? null,
    authorLogin: issue.user?.login ?? '',
    labels: issue.labels.flatMap((label) => (typeof label === 'string' ? [label] : label.name ? [label.name] : [])),
    assignees: (issue.assignees ?? []).map((a) => a.login),
    comments: issue.comments,
    createdAt: issue.created_at,
    htmlUrl: issue.html_url
  }
}

const ISSUE_PAGE = 50
/** Pages of the repository's issues and pull requests read to fill one page of issues. */
const ISSUE_SCAN_PAGES = 4

/**
 * Issues of owner/repo, newest first. With terms it is GitHub's search, the only
 * way to match words; otherwise the list endpoint. Both count pull requests as
 * issues, and those are left out.
 */
export async function listIssues(host: string, owner: string, repo: string, filters: IssueFilters): Promise<IssueList> {
  const token = await requireToken(host)
  for (const login of [filters.assignee, filters.author]) {
    if (login && !isGitHubLogin(login)) throw new Error(tMain().github.invalidLogin(login))
  }
  const labels = (filters.labels ?? '').split(',').map((l) => l.trim()).filter(Boolean)
  const words = anyOfTerms(filters.terms ?? [])
  if (words) {
    const parts = [`repo:${owner}/${repo}`, 'is:issue', 'in:title,body', words]
    if (filters.state !== 'all') parts.push(`is:${filters.state}`)
    for (const label of labels) parts.push(`label:"${label.replace(/"/g, '')}"`)
    if (filters.assignee) parts.push(`assignee:${filters.assignee}`)
    if (filters.author) parts.push(`author:${filters.author}`)
    const found = await request<{ total_count: number; items: ApiIssue[] }>(
      host,
      `/search/issues?q=${encodeURIComponent(parts.join(' '))}&sort=created&order=desc&per_page=${ISSUE_PAGE}`,
      token
    )
    return { issues: found.items.map(toIssue), more: found.total_count > found.items.length }
  }
  const params = new URLSearchParams({ state: filters.state, per_page: String(ISSUE_PAGE), sort: 'created', direction: 'desc' })
  if (labels.length > 0) params.set('labels', labels.join(','))
  if (filters.assignee) params.set('assignee', filters.assignee)
  if (filters.author) params.set('creator', filters.author)
  // This list mixes in pull requests: a page of them alone would read as "no issues", so the next pages are read too.
  const issues: ApiIssue[] = []
  let more = false
  for (let page = 1; page <= ISSUE_SCAN_PAGES && issues.length < ISSUE_PAGE; page++) {
    params.set('page', String(page))
    const list = await request<ApiIssue[]>(host, `${repositoryPath(owner, repo)}/issues?${params}`, token)
    issues.push(...list.filter((issue) => !issue.pull_request))
    // A full page, even one thinned by the pull requests taken out, may have a next one.
    more = list.length === ISSUE_PAGE
    if (!more) break
  }
  return { issues: issues.slice(0, ISSUE_PAGE).map(toIssue), more: more || issues.length > ISSUE_PAGE }
}

/**
 * One issue and up to its `lastComments` newest comments (none by default). A
 * number that is a pull request is refused: those have their own tools.
 */
export async function getIssue(
  host: string,
  owner: string,
  repo: string,
  number: number,
  lastComments = 0
): Promise<{ issue: Issue; comments: PullRequestComment[] }> {
  const token = await requireToken(host)
  const issue = await request<ApiIssue>(host, `${repositoryPath(owner, repo)}/issues/${number}`, token)
  if (issue.pull_request) throw new Error(tMain().github.issueIsPullRequest(number))
  if (lastComments <= 0 || issue.comments === 0) return { issue: toIssue(issue), comments: [] }
  // Oldest first, a page at a time: the newest are on the last page, and the one before it when that page is short.
  const perPage = 100
  const lastPage = Math.ceil(issue.comments / perPage)
  const firstPage = Math.max(1, lastPage - Math.ceil(lastComments / perPage))
  const pages = await Promise.all(
    Array.from({ length: lastPage - firstPage + 1 }, (_, i) =>
      request<ApiIssueComment[]>(host, `${repositoryPath(owner, repo)}/issues/${number}/comments?per_page=${perPage}&page=${firstPage + i}`, token)
    )
  )
  return { issue: toIssue(issue), comments: pages.flat().slice(-lastComments).map(toIssueComment) }
}

export async function createIssue(host: string, owner: string, repo: string, input: CreateIssueInput): Promise<Issue> {
  const token = await requireToken(host)
  const created = await request<ApiIssue>(host, `${repositoryPath(owner, repo)}/issues`, token, {
    method: 'POST',
    body: JSON.stringify({ title: input.title, body: input.body || undefined, labels: input.labels?.length ? input.labels : undefined })
  })
  return toIssue(created)
}

export async function setIssueState(
  host: string,
  owner: string,
  repo: string,
  number: number,
  state: IssueState,
  reason?: IssueCloseReason
): Promise<void> {
  const token = await requireToken(host)
  await request(host, `${repositoryPath(owner, repo)}/issues/${number}`, token, {
    method: 'PATCH',
    body: JSON.stringify(state === 'closed' ? { state, state_reason: reason ?? 'completed' } : { state, state_reason: 'reopened' })
  })
}

// --- CI failures --------------------------------------------------------------

// A cancelled check also leaves the commit red, and saying nothing failed would hide it.
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'cancelled'])
/** The log's end is where the error is; of a bigger log only this much of the end is downloaded into memory. */
const LOG_TAIL_BYTES = 2_000_000
/** Pages of check runs read for one commit: past that, the report says it saw only part. */
const MAX_CHECK_RUN_PAGES = 5
/** Logs are read for the first few failures only: each one is a download. */
const MAX_FAILURE_DETAILS = 3
/** A log of hundreds of MB takes longer than an API call's 30 s to come down, even keeping only its end. */
const LOG_TIMEOUT_MS = 180_000
const MAX_ANNOTATIONS = 20

/**
 * An Actions job's whole log. GitHub answers with a redirect to a short-lived
 * storage link, which is followed without the token: it belongs to the API only.
 */
async function readJobLog(host: string, owner: string, repo: string, jobId: number, token: string): Promise<string> {
  let response = await httpFetch(`${apiBaseForHost(host)}${repositoryPath(owner, repo)}/actions/jobs/${jobId}/logs`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }
  })
  const location = response.headers.get('location')
  // Only the end is kept as it downloads: that is where the error is, and a log can be hundreds of MB.
  if (response.status >= 300 && response.status < 400 && location) {
    response = await httpFetch(location, undefined, { keepLastBytes: LOG_TAIL_BYTES, timeoutMs: LOG_TIMEOUT_MS })
  }
  if (!response.ok) {
    throw new GitHubApiError(response.status === 404 || response.status === 410 ? tMain().github.ciLogGone : tMain().github.requestRejected(response.status), response.status)
  }
  return response.text()
}

async function describeFailedRun(host: string, owner: string, repo: string, run: ApiCheckRun, token: string, withDetails: boolean): Promise<CheckFailure> {
  const summary = [run.output?.title, run.output?.summary].filter(Boolean).join(' — ') || null
  const failure: CheckFailure = {
    name: run.name,
    url: run.html_url,
    summary,
    failedSteps: [],
    annotations: [],
    annotationsLeftOut: 0,
    logExcerpt: null,
    logError: null,
    detailsSkipped: !withDetails
  }
  if (!withDetails) return failure
  const base = repositoryPath(owner, repo)
  const isActions = run.app?.slug === 'github-actions'
  // Each part is allowed to fail on its own: a token without Actions access still gets the annotations.
  const [annotations, job, log] = await Promise.allSettled([
    run.output?.annotations_count
      ? requestAll<{ path: string; start_line: number | null; annotation_level: string; message: string }>(
          host,
          `${base}/check-runs/${run.id}/annotations?per_page=100`,
          token,
          3
        )
      : Promise.resolve([]),
    // An Actions check run has the same id as its job.
    isActions ? request<{ steps?: { name: string; conclusion: string | null }[] }>(host, `${base}/actions/jobs/${run.id}`, token) : Promise.resolve(null),
    isActions ? readJobLog(host, owner, repo, run.id, token) : Promise.resolve(null)
  ])
  if (annotations.status === 'fulfilled') {
    const failing = annotations.value.filter((a) => a.annotation_level === 'failure' && !isExitCodeNotice(a.message))
    failure.annotations = failing.slice(0, MAX_ANNOTATIONS).map((a) => `${a.path}${a.start_line ? `:${a.start_line}` : ''} ${a.message}`)
    // Failures past those shown, and any annotation not read at all (whose level is unknown).
    const unread = Math.max(0, (run.output?.annotations_count ?? 0) - annotations.value.length)
    failure.annotationsLeftOut = failing.length - failure.annotations.length + unread
  }
  if (job.status === 'fulfilled' && job.value) {
    // A step cut off by a timeout or a cancellation ends that way, not as "failure".
    failure.failedSteps = (job.value.steps ?? []).filter((step) => step.conclusion !== null && FAILED_CONCLUSIONS.has(step.conclusion)).map((step) => step.name)
  }
  if (log.status === 'fulfilled') failure.logExcerpt = log.value ? ciLogExcerpt(log.value) : null
  else failure.logError = String(log.reason?.message ?? log.reason)
  return failure
}

/**
 * What failed on a commit (a SHA or a branch name) and why: the failed check
 * runs with their annotations and, for GitHub Actions, the failed steps and the
 * part of the log around the error; and the failed commit statuses of other CI.
 */
export async function getCiFailures(host: string, owner: string, repo: string, ref: string): Promise<CiFailureReport> {
  const token = await requireToken(host)
  const base = repositoryPath(owner, repo)
  const path = encodeURIComponent(ref)
  // Each list is allowed to fail on its own (a token without Checks access still reads statuses): the report says which.
  const [checksRead, statusesRead] = await Promise.allSettled([
    requestCounted<ApiCheckRun>(host, `${base}/commits/${path}/check-runs?filter=latest`, 'check_runs', token, MAX_CHECK_RUN_PAGES),
    request<{ sha: string; total_count: number; statuses: ApiCommitStatus[] }>(host, `${base}/commits/${path}/status?per_page=100`, token)
  ])
  if (checksRead.status === 'rejected' && statusesRead.status === 'rejected') throw checksRead.reason
  const reason = (read: PromiseSettledResult<unknown>): string | null =>
    read.status === 'rejected' ? (read.reason instanceof Error ? read.reason.message : String(read.reason)) : null
  const checks = checksRead.status === 'fulfilled' ? checksRead.value : { items: [], total: 0 }
  const statuses = statusesRead.status === 'fulfilled' ? statusesRead.value : { sha: '', total_count: 0, statuses: [] }
  const latest = latestCheckRuns(checks.items)
  const failedRuns = latest.filter((r) => r.status === 'completed' && r.conclusion !== null && FAILED_CONCLUSIONS.has(r.conclusion))
  const failures = await Promise.all(failedRuns.map((r, i) => describeFailedRun(host, owner, repo, r, token, i < MAX_FAILURE_DETAILS)))
  for (const s of statuses.statuses) {
    if (s.state !== 'failure' && s.state !== 'error') continue
    failures.push({
      name: s.context,
      url: s.target_url,
      summary: s.description ?? null,
      failedSteps: [],
      annotations: [],
      annotationsLeftOut: 0,
      logExcerpt: null,
      logError: null,
      detailsSkipped: false
    })
  }
  return {
    sha: statuses.sha || latest[0]?.head_sha || ref,
    pending: [
      ...latest.filter((r) => r.status !== 'completed').map((r) => r.name),
      ...statuses.statuses.filter((s) => s.state === 'pending').map((s) => s.context)
    ],
    failures,
    unread: Math.max(0, checks.total - checks.items.length) + Math.max(0, (statuses.total_count ?? 0) - statuses.statuses.length),
    checksError: reason(checksRead),
    statusesError: reason(statusesRead)
  }
}

// --- Actions --------------------------------------------------------------------

interface ApiWorkflowRun {
  id: number
  name: string | null
  display_title?: string | null
  run_number: number
  run_attempt?: number
  event: string
  status: string | null
  conclusion: string | null
  head_branch: string | null
  head_sha: string
  actor?: { login: string } | null
  created_at: string
  run_started_at?: string | null
  updated_at: string
  html_url: string
}

interface ApiWorkflowJob {
  id: number
  name: string
  status: string
  conclusion: string | null
  started_at: string | null
  completed_at: string | null
  html_url: string | null
  steps?: { number: number; name: string; status: string; conclusion: string | null; started_at?: string | null; completed_at?: string | null }[]
}

function toWorkflowRun(run: ApiWorkflowRun): WorkflowRun {
  return {
    id: run.id,
    workflow: run.name ?? '',
    title: run.display_title ?? '',
    number: run.run_number,
    attempt: run.run_attempt ?? 1,
    event: run.event,
    status: run.status ?? 'queued',
    conclusion: run.conclusion,
    branch: run.head_branch,
    sha: run.head_sha,
    actor: run.actor?.login ?? null,
    createdAt: run.created_at,
    startedAt: run.run_started_at ?? run.created_at,
    updatedAt: run.updated_at,
    url: run.html_url
  }
}

/** The repository's workflow runs, newest first, a page at a time; `branch` narrows them to one branch. */
export async function listWorkflowRuns(
  host: string,
  owner: string,
  repo: string,
  filter: WorkflowRunFilter,
  branch: string | null,
  page: number
): Promise<WorkflowRunPage> {
  const token = await requireToken(host)
  /** Without a page: requestCounted adds its own. */
  const query = (status: string | null, paging?: { perPage: number; page: number }): string => {
    const params = new URLSearchParams()
    if (status) params.set('status', status)
    if (branch) params.set('branch', branch)
    if (paging) {
      params.set('per_page', String(paging.perPage))
      params.set('page', String(paging.page))
    }
    return `${repositoryPath(owner, repo)}/actions/runs?${params}`
  }
  if (filter === 'all') {
    const found = await request<{ total_count: number; workflow_runs: ApiWorkflowRun[] }>(host, query(null, { perPage: WORKFLOW_RUNS_PER_PAGE, page }), token)
    return { total: found.total_count, runs: found.workflow_runs.map(toWorkflowRun) }
  }
  // GitHub filters one status at a time, and "still going" (or "failed") is several. Each list comes newest
  // first, so the newest `needed` of all of them are among the newest `needed` of each: those are read and
  // the page is cut here, so pages neither repeat nor skip a run, however long a list is.
  const needed = page * WORKFLOW_RUNS_PER_PAGE
  const lists = await Promise.all(
    (filter === 'active' ? ACTIVE_STATUSES : FAILED_STATUSES).map((status) =>
      requestCounted<ApiWorkflowRun>(host, query(status), 'workflow_runs', token, Math.ceil(needed / 100))
    )
  )
  // A run that changed status between two of the reads can be in both.
  const byId = new Map(lists.flatMap((l) => l.items).map((run) => [run.id, run]))
  const runs = [...byId.values()].map(toWorkflowRun).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const start = (page - 1) * WORKFLOW_RUNS_PER_PAGE
  return { total: lists.reduce((sum, l) => sum + l.total, 0), runs: runs.slice(start, start + WORKFLOW_RUNS_PER_PAGE) }
}

/** Every status of a run that has not finished; "requested" only lasts an instant before "queued". */
const ACTIVE_STATUSES = ['in_progress', 'queued', 'waiting', 'pending']
/** The conclusions the tab shows as failed (its FAILED set): "failure" alone leaves out the other two. */
const FAILED_STATUSES = ['failure', 'timed_out', 'startup_failure']

/** One run as it is now: the selected one, once it is no longer on the page listed. */
export async function getWorkflowRun(host: string, owner: string, repo: string, runId: number): Promise<WorkflowRun> {
  const token = await requireToken(host)
  return toWorkflowRun(await request<ApiWorkflowRun>(host, `${repositoryPath(owner, repo)}/actions/runs/${runId}`, token))
}

/** The jobs of a run's latest attempt, with their steps. */
export async function listWorkflowJobs(host: string, owner: string, repo: string, runId: number): Promise<WorkflowJob[]> {
  const token = await requireToken(host)
  // A matrix can have hundreds of jobs; GitHub allows up to 256 in one run.
  const { items: jobs } = await requestCounted<ApiWorkflowJob>(host, `${repositoryPath(owner, repo)}/actions/runs/${runId}/jobs?filter=latest`, 'jobs', token, 3)
  return jobs.map((job) => ({
    id: job.id,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    startedAt: job.started_at,
    completedAt: job.completed_at,
    url: job.html_url,
    steps: (job.steps ?? []).map((step) => ({
      number: step.number,
      name: step.name,
      status: step.status,
      conclusion: step.conclusion,
      startedAt: step.started_at ?? null,
      completedAt: step.completed_at ?? null
    }))
  }))
}

/** A job's log, cleaned for reading. */
export async function getJobLog(host: string, owner: string, repo: string, jobId: number): Promise<string> {
  const token = await requireToken(host)
  return ciLogText(await readJobLog(host, owner, repo, jobId, token))
}

/** Runs the workflow again: every job, or only those that failed. */
export async function rerunWorkflowRun(host: string, owner: string, repo: string, runId: number, onlyFailed: boolean): Promise<void> {
  const token = await requireToken(host)
  await request(host, `${repositoryPath(owner, repo)}/actions/runs/${runId}/${onlyFailed ? 'rerun-failed-jobs' : 'rerun'}`, token, { method: 'POST' })
}

export async function cancelWorkflowRun(host: string, owner: string, repo: string, runId: number): Promise<void> {
  const token = await requireToken(host)
  await request(host, `${repositoryPath(owner, repo)}/actions/runs/${runId}/cancel`, token, { method: 'POST' })
}

interface ApiWorkflow {
  id: number
  name: string
  path: string
  state: string
  html_url: string
}

/** The repository's workflows on GitHub, by name. */
export async function listWorkflows(host: string, owner: string, repo: string): Promise<Workflow[]> {
  const token = await requireToken(host)
  const { items: workflows } = await requestCounted<ApiWorkflow>(host, `${repositoryPath(owner, repo)}/actions/workflows`, 'workflows', token, 5)
  return workflows
    .map((w) => ({ id: w.id, name: w.name, path: w.path, state: w.state, url: w.html_url }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
}

/** What versions an action has now: the model's own knowledge of them goes stale. */
export async function getActionVersions(host: string, action: string): Promise<ActionVersions> {
  const token = await requireToken(host)
  const [owner, repo] = action.split('/')
  const base = repositoryPath(owner, repo)
  const [release, tags] = await Promise.all([
    // 404 when the action publishes no releases: its tags still say what exists. Any other failure is
    // not "no releases", and is said as what it is.
    request<{ tag_name: string }>(host, `${base}/releases/latest`, token).catch((err: unknown) => {
      if (err instanceof GitHubApiError && err.status === 404) return null
      throw err
    }),
    // Every v… tag, past the first page too: an action with many releases has its newest majors further on.
    requestAll<{ ref: string }>(host, `${base}/git/matching-refs/tags/v?per_page=100`, token, 10)
  ])
  const majors = tags
    .map((t) => t.ref.replace('refs/tags/', ''))
    .filter((tag) => /^v\d+$/.test(tag))
    .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))
  return { action: `${owner}/${repo}`, latest: release?.tag_name ?? null, majors }
}

/** Whether the workflow, as it is on `ref`, can be run by hand, and what it asks for. GitHub runs that version of the file. */
export async function getWorkflowDispatch(host: string, owner: string, repo: string, path: string, ref: string): Promise<WorkflowDispatchForm> {
  const token = await requireToken(host)
  const filePath = path.split('/').map(encodeURIComponent).join('/')
  const file = await request<{ content?: string; encoding?: string }>(
    host,
    `${repositoryPath(owner, repo)}/contents/${filePath}?ref=${encodeURIComponent(ref)}`,
    token
  )
  if (file.encoding !== 'base64' || !file.content) return { dispatchable: false, inputs: [] }
  return parseWorkflowDispatch(Buffer.from(file.content, 'base64').toString('utf-8'))
}

/** Runs a workflow by hand on a branch, with the values for its fields. */
export async function dispatchWorkflow(
  host: string,
  owner: string,
  repo: string,
  workflowId: number,
  ref: string,
  inputs: Record<string, string>
): Promise<void> {
  const token = await requireToken(host)
  await request(host, `${repositoryPath(owner, repo)}/actions/workflows/${workflowId}/dispatches`, token, {
    method: 'POST',
    body: JSON.stringify({ ref, inputs })
  })
}

export async function setWorkflowEnabled(host: string, owner: string, repo: string, workflowId: number, enabled: boolean): Promise<void> {
  const token = await requireToken(host)
  await request(host, `${repositoryPath(owner, repo)}/actions/workflows/${workflowId}/${enabled ? 'enable' : 'disable'}`, token, { method: 'PUT' })
}

// --- Collaborators ------------------------------------------------------------

interface ApiCollaborator {
  login: string
  avatar_url: string
  role_name: string
}

interface ApiInvitation {
  id: number
  invitee: { login: string; avatar_url?: string } | null
  permissions: string
  created_at: string
  expired?: boolean
}

// The write endpoint still takes the role names GitHub used before read/write.
const API_PERMISSION: Record<RepositoryRole, string> = {
  read: 'pull',
  triage: 'triage',
  write: 'push',
  maintain: 'maintain',
  admin: 'admin'
}

function repositoryPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
}

function toInvitation(invitation: ApiInvitation): RepositoryInvitation {
  return {
    id: invitation.id,
    login: invitation.invitee?.login ?? null,
    avatarUrl: invitation.invitee?.avatar_url ?? null,
    role: invitation.permissions,
    createdAt: invitation.created_at,
    expired: Boolean(invitation.expired)
  }
}

/**
 * Who has access and what the signed-in account may do about it. Invitations
 * are allowed to fail on their own: a list of collaborators without them is
 * still worth showing.
 */
export async function getRepositoryCollaborators(host: string, owner: string, repo: string): Promise<RepositoryCollaborators> {
  const token = await requireToken(host)
  const base = repositoryPath(owner, repo)
  const info = await request<{ owner: { login: string; type: string }; permissions?: { admin?: boolean; push?: boolean } }>(host, base, token)
  const ownerLogin = info.owner.login
  const ownerKind = info.owner.type === 'Organization' ? 'org' : 'user'
  const canAdminister = Boolean(info.permissions?.admin)
  const canView = canAdminister || Boolean(info.permissions?.push)
  if (!canView) return { ownerLogin, ownerKind, canView, canAdminister, collaborators: [], invitations: [], invitationsError: null }

  const list = (affiliation: 'all' | 'direct'): Promise<ApiCollaborator[]> =>
    requestAll<ApiCollaborator>(host, `${base}/collaborators?affiliation=${affiliation}&per_page=100`, token)

  let everyone: ApiCollaborator[]
  let direct: Set<string> | null = null
  try {
    // On a personal repository everyone is direct, so asking twice would only cost a request.
    const [all, directOnly] = await Promise.all([list('all'), ownerKind === 'org' ? list('direct') : null])
    everyone = all
    if (directOnly) direct = new Set(directOnly.map((c) => c.login))
  } catch (err) {
    // An organization can refuse this list to a sign-in that works everywhere
    // else, so a bare "Forbidden" would not say where to go next.
    if (ownerKind === 'org' && err instanceof GitHubApiError && (err.status === 403 || err.status === 404)) {
      throw new GitHubApiError(tMain().github.collaboratorsForbidden(err.message), err.status)
    }
    throw err
  }

  let invitations: RepositoryInvitation[] = []
  let invitationsError: string | null = null
  if (canAdminister) {
    try {
      invitations = (await requestAll<ApiInvitation>(host, `${base}/invitations?per_page=100`, token)).map(toInvitation)
    } catch (err) {
      invitationsError = err instanceof Error ? err.message : String(err)
    }
  }

  return {
    ownerLogin,
    ownerKind,
    canView,
    canAdminister,
    collaborators: everyone
      .map((c) => ({ login: c.login, avatarUrl: c.avatar_url, role: c.role_name, direct: direct ? direct.has(c.login) : true }))
      .sort((a, b) => a.login.localeCompare(b.login, undefined, { sensitivity: 'base' })),
    invitations,
    invitationsError
  }
}

const USER_SEARCH_LIMIT = 8

/**
 * Accounts matching a login or profile name. GraphQL because the REST search
 * leaves the name out, and the name is how someone recognizes the right person.
 */
export async function searchUsers(host: string, query: string): Promise<GitHubUserSearchResult> {
  const token = await requireToken(host)
  const { search } = await graphql<{
    search: { userCount: number; nodes: ({ login?: string; name?: string | null; avatarUrl?: string } | null)[] }
  }>(
    host,
    token,
    'query($q: String!, $first: Int!) { search(query: $q, type: USER, first: $first) { userCount nodes { ... on User { login name avatarUrl } } } }',
    { q: `${query} type:user`, first: USER_SEARCH_LIMIT }
  )
  return {
    total: search.userCount,
    users: search.nodes.flatMap((node) => (node?.login ? [{ login: node.login, name: node.name || null, avatarUrl: node.avatarUrl ?? '' }] : []))
  }
}

/** The person with exactly this login, or null when there is none: a search only brings its best few matches. */
export async function getUser(host: string, login: string): Promise<GitHubUserSuggestion | null> {
  const token = await requireToken(host)
  try {
    const user = await request<{ login: string; name: string | null; avatar_url: string; type: string }>(
      host,
      `/users/${encodeURIComponent(login)}`,
      token
    )
    // An organization has the same kind of login, but can't be a collaborator.
    return user.type === 'User' ? { login: user.login, name: user.name || null, avatarUrl: user.avatar_url } : null
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) return null
    throw err
  }
}

/**
 * Adds a person, or changes the role of one already there — GitHub has a single
 * endpoint for both. Without a role GitHub applies its default, and on personal
 * repositories a role is not accepted at all.
 */
export async function addCollaborator(
  host: string,
  owner: string,
  repo: string,
  username: string,
  role?: RepositoryRole
): Promise<AddCollaboratorResult> {
  const token = await requireToken(host)
  try {
    const invitation = await request<ApiInvitation | undefined>(
      host,
      `${repositoryPath(owner, repo)}/collaborators/${encodeURIComponent(username)}`,
      token,
      { method: 'PUT', body: JSON.stringify(role ? { permission: API_PERMISSION[role] } : {}) }
    )
    return invitation ? { kind: 'invited', invitation: toInvitation(invitation) } : { kind: 'added' }
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) {
      throw new GitHubApiError(tMain().github.collaboratorNotFound(username), err.status)
    }
    throw err
  }
}

export async function removeCollaborator(host: string, owner: string, repo: string, username: string): Promise<void> {
  const token = await requireToken(host)
  await request(host, `${repositoryPath(owner, repo)}/collaborators/${encodeURIComponent(username)}`, token, { method: 'DELETE' })
}

export async function cancelRepositoryInvitation(host: string, owner: string, repo: string, invitationId: number): Promise<void> {
  const token = await requireToken(host)
  await request(host, `${repositoryPath(owner, repo)}/invitations/${invitationId}`, token, { method: 'DELETE' })
}

// --- What the Messages tab shows ------------------------------------------------

/**
 * Runs a read that happens on every start, signed in or not: null means there is
 * no working sign-in, which is not an error. Doesn't delete a dead token —
 * getSession already owns that decision.
 */
async function whenSignedIn<T>(host: string, read: (token: string) => Promise<T>): Promise<T | null> {
  const token = await getSecret(credentialKey(host))
  if (!token) return null
  try {
    return await read(token)
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 401) return null
    throw err
  }
}

/** Branch name → commit it points to on the server; null when that branch does not exist there. */
export type RemoteBranchTips = Record<string, string | null>

// GitHub resolves the repositories of one query one after another: 30 in a
// single query took ~1.3 s, three queries of 10 sent together ~0.65 s.
// At most five in flight, to stay clear of the limit on concurrent requests.
const TIPS_PER_QUERY = 10
const TIPS_QUERIES_IN_FLIGHT = 5

/**
 * Where the listed branches point on the server, for many repositories at once:
 * a few GraphQL requests instead of one `git fetch` per repository.
 * A repository the token cannot see comes back null. Null overall when there is
 * no working sign-in for the host.
 */
export async function getRemoteBranchTips(
  host: string,
  repos: { owner: string; repo: string; branches: string[] }[]
): Promise<(RemoteBranchTips | null)[] | null> {
  return whenSignedIn(host, async (token) => {
    const chunks: (typeof repos)[] = []
    for (let start = 0; start < repos.length; start += TIPS_PER_QUERY) chunks.push(repos.slice(start, start + TIPS_PER_QUERY))
    const answers: (RemoteBranchTips | null)[][] = []
    for (let wave = 0; wave < chunks.length; wave += TIPS_QUERIES_IN_FLIGHT) {
      const batch = chunks.slice(wave, wave + TIPS_QUERIES_IN_FLIGHT)
      answers.push(...(await Promise.all(batch.map((chunk) => queryBranchTips(host, token, chunk)))))
    }
    return answers.flat()
  })
}

async function queryBranchTips(
  host: string,
  token: string,
  chunk: { owner: string; repo: string; branches: string[] }[]
): Promise<(RemoteBranchTips | null)[]> {
  const params: string[] = []
  const fields: string[] = []
  const variables: Record<string, string> = {}
  chunk.forEach((r, i) => {
    params.push(`$o${i}: String!`, `$n${i}: String!`)
    variables[`o${i}`] = r.owner
    variables[`n${i}`] = r.repo
    const refs = r.branches.map((branch, j) => {
      params.push(`$b${i}_${j}: String!`)
      variables[`b${i}_${j}`] = `refs/heads/${branch}`
      return `b${j}: ref(qualifiedName: $b${i}_${j}) { target { oid } }`
    })
    fields.push(`r${i}: repository(owner: $o${i}, name: $n${i}) { ${refs.join(' ')} }`)
  })
  // partial: one repository the token cannot see must not hide the others.
  const data = await graphql<Record<string, Record<string, { target: { oid: string } | null } | null> | null>>(
    host,
    token,
    `query(${params.join(', ')}) { ${fields.join(' ')} }`,
    variables,
    true
  )
  return chunk.map((r, i) => {
    const node = data[`r${i}`]
    return node ? Object.fromEntries(r.branches.map((b, j) => [b, node[`b${j}`]?.target?.oid ?? null])) : null
  })
}

interface ApiNotification {
  id: string
  reason: string
  updated_at: string
  subject: { title: string; type: string; url: string | null }
  repository: { full_name: string; html_url: string }
}

/** The page to open: GitHub only gives the API address of a subject, and not even that for some kinds. */
function notificationWebUrl({ subject, repository }: ApiNotification): string {
  const repo = repository.html_url
  const match = subject.url?.match(/\/(pulls|issues|commits)\/([^/]+)$/)
  if (match) {
    const section = { pulls: 'pull', issues: 'issues', commits: 'commit' }[match[1]]
    return `${repo}/${section}/${match[2]}`
  }
  if (subject.type === 'Release') return `${repo}/releases`
  if (subject.type === 'Discussion') return `${repo}/discussions`
  if (subject.type === 'CheckSuite') return `${repo}/actions`
  return repo
}

/** Unread notifications, newest first. Invitations are left out: they have their own list, with their own actions. */
export function getNotifications(host: string): Promise<GitHubNotification[] | null> {
  return whenSignedIn(host, async (token) => {
    const notifications = await request<ApiNotification[]>(host, '/notifications?per_page=50', token)
    return notifications
      .filter((notification) => notification.subject.type !== 'RepositoryInvitation')
      .map((notification) => ({
        id: notification.id,
        kind: notification.subject.type,
        reason: notification.reason,
        title: notification.subject.title,
        repoFullName: notification.repository.full_name,
        htmlUrl: notificationWebUrl(notification),
        updatedAt: notification.updated_at
      }))
  })
}

export async function markNotificationRead(host: string, threadId: string): Promise<void> {
  const token = await requireToken(host)
  await request(host, `/notifications/threads/${encodeURIComponent(threadId)}`, token, { method: 'PATCH' })
}

/** Up to `lastReadAt`, so something that arrives after the list was read stays unread. */
export async function markAllNotificationsRead(host: string, lastReadAt: string): Promise<void> {
  const token = await requireToken(host)
  await request(host, '/notifications', token, { method: 'PUT', body: JSON.stringify({ last_read_at: lastReadAt }) })
}

const RECENT_STARS_DAYS = 30
const RECENT_STARS_LIMIT = 20

/**
 * GitHub doesn't notify about stars, so they are read from the repositories
 * themselves: the latest few of each is enough to catch up between checks.
 * Costs a single GraphQL request however many repositories there are.
 */
interface ApiStarRepository {
  nameWithOwner?: string
  stargazers?: {
    edges?: ({ starredAt?: string; node?: { login?: string; avatarUrl?: string; url?: string } | null } | null)[] | null
  } | null
}

export function getRecentStars(host: string): Promise<RepositoryStar[] | null> {
  return whenSignedIn(host, async (token) => {
    const { viewer } = await graphql<{
      viewer: { login?: string; repositories?: { nodes?: (ApiStarRepository | null)[] | null } | null } | null
    }>(
      host,
      token,
      'query { viewer { login repositories(first: 100, ownerAffiliations: [OWNER, ORGANIZATION_MEMBER], orderBy: { field: PUSHED_AT, direction: DESC }) { nodes { nameWithOwner stargazers(first: 5, orderBy: { field: STARRED_AT, direction: DESC }) { edges { starredAt node { login avatarUrl url } } } } } } }',
      {},
      true
    )
    if (!viewer?.login) throw new GitHubApiError(tMain().github.requestRejected(200), 200)
    const since = Date.now() - RECENT_STARS_DAYS * 24 * 60 * 60 * 1000
    return (viewer.repositories?.nodes ?? [])
      .flatMap((repository) => {
        const repoFullName = repository?.nameWithOwner
        if (!repoFullName) return []
        return (repository.stargazers?.edges ?? []).flatMap((edge) => {
          const login = edge?.node?.login
          if (!edge?.starredAt || !login) return []
          return [
            {
              repoFullName,
              login,
              avatarUrl: edge.node?.avatarUrl ?? '',
              profileUrl: edge.node?.url ?? '',
              starredAt: edge.starredAt
            }
          ]
        })
      })
      .filter((star) => star.login !== viewer.login && Date.parse(star.starredAt) >= since)
      .sort((a, b) => Date.parse(b.starredAt) - Date.parse(a.starredAt))
      .slice(0, RECENT_STARS_LIMIT)
  })
}

interface ApiReceivedInvitation {
  id: number
  html_url: string
  permissions: string
  created_at: string
  expired?: boolean
  repository: { full_name: string; private?: boolean }
  inviter: { login: string; avatar_url?: string } | null
}

/** Pending invitations. Expired ones are left out because GitHub no longer lets anyone act on them. */
export function getReceivedInvitations(host: string): Promise<ReceivedInvitation[] | null> {
  return whenSignedIn(host, async (token) => {
    const invitations = await requestAll<ApiReceivedInvitation>(host, '/user/repository_invitations?per_page=100', token)
    return invitations
      .filter((invitation) => !invitation.expired)
      .map((invitation) => ({
        id: invitation.id,
        repoFullName: invitation.repository.full_name,
        htmlUrl: invitation.html_url,
        isPrivate: Boolean(invitation.repository.private),
        inviterLogin: invitation.inviter?.login ?? null,
        inviterAvatarUrl: invitation.inviter?.avatar_url ?? null,
        role: invitation.permissions,
        createdAt: invitation.created_at
      }))
  })
}

/** A 404 here means the invitation was cancelled, already answered, or expired since the list was read. */
async function answerInvitation(host: string, invitationId: number, method: 'PATCH' | 'DELETE'): Promise<void> {
  const token = await requireToken(host)
  try {
    await request(host, `/user/repository_invitations/${invitationId}`, token, { method })
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) {
      throw new GitHubApiError(tMain().github.invitationGone, err.status)
    }
    throw err
  }
}

export function acceptInvitation(host: string, invitationId: number): Promise<void> {
  return answerInvitation(host, invitationId, 'PATCH')
}

export function declineInvitation(host: string, invitationId: number): Promise<void> {
  return answerInvitation(host, invitationId, 'DELETE')
}
