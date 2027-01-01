import type { ReorganizePlan, ReorganizeResult, RepoMove, RepoMoveProgress } from '../shared/repoOrganize'
import type {
  BranchDeletionResult,
  BranchInfo,
  BranchDeleteCheck,
  BranchIntegrationReport,
  CloneOutcome,
  CloneProgress,
  CommitDetails,
  CommitFile,
  CommitFileStat,
  CommitRange,
  CommitRef,
  CommitSummary,
  CommitSummaryWithStats,
  FileBlame,
  FileHistoryLocation,
  FileTimelineEntry,
  GraphCommit,
  LocalRebaseInfo,
  LocalRebaseResult,
  BranchOverview,
  RepoChurn,
  WorkingTreeStats,
  RebaseStep,
  CommitTarget,
  TagInfo,
  GitIdentity,
  GitResult,
  GitOperation,
  ConflictSide,
  ConflictSides,
  RecentReposData,
  RepoStatus,
  RepoUpdateResult,
  RepoUpdateStatus,
  StashEntry,
  SwitchBranchResult,
  WorktreeInfo
} from '../shared/git'
import type { AiSettings, DetectedHarness, ResolvedAiConfig } from '../shared/ai'
import type { ChatMessage, ChatRequestOutcome, ChatResponse, ToolDefinition } from '../shared/aiChat'
import type { AppSettings } from '../shared/settings'
import type { BaseFolderCheck } from '../shared/baseFolder'
import type { HistorySearchResult } from '../shared/historySearch'
import type { GithubIdentitySuggestion, IdentityOverview, IdentityProfile, RepoIdentity } from '../shared/identity'
import type { AiActionEntry, NewAiActionEntry } from '../shared/aiActionLog'
import type { DiagnosticCheck, DiagnosticFixId } from '../shared/diagnostics'
import type { SensitiveScanResult } from '../shared/sensitiveFiles'
import type { Locale } from '../shared/i18n/locales'
import type { DeviceFlowPollResult, DeviceFlowStart, OAuthAppInfo } from '../shared/githubAuth'
import type {
  BranchRules,
  CiFailureReport,
  Workflow,
  WorkflowCheck,
  ActionVersions,
  WorkflowDispatchForm,
  WorkflowJob,
  WorkflowRunFilter,
  WorkflowRun,
  WorkflowRunPage,
  CreateIssueInput,
  CreatePullRequestInput,
  ForkInput,
  Issue,
  IssueCloseReason,
  IssueFilters,
  IssueList,
  IssueState,
  ForkResult,
  ForkSource,
  UpstreamStatus,
  UpstreamSyncResult,
  GitHubRepoSummary,
  GitHubUser,
  MergeMethod,
  PullRequest,
  PullRequestComment,
  PullRequestFile,
  PullRequestState,
  PullRequestSearchHit,
  PullRequestStatus,
  PublishRepositoryInput,
  PublishRepositoryResult,
  AddCollaboratorResult,
  GitHubNotification,
  NotificationMessage,
  CommitAuthor,
  GitHubUserSearchResult,
  GitHubUserSuggestion,
  ReceivedInvitation,
  RepositoryCollaborators,
  RepositoryOwner,
  RepositoryRole,
  RepositorySearchResult,
  RepositorySearchSort,
  RepositoryStar
} from '../shared/github'
import type { UpdateStatus } from '../shared/updates'

export interface Api {
  app: {
    getVersion: () => Promise<string>
    getUpdateStatus: () => Promise<UpdateStatus>
    checkForUpdates: () => Promise<UpdateStatus>
    quitAndInstall: () => Promise<void>
    capturePage: (rect: { x: number; y: number; width: number; height: number }) => Promise<string>
    /** A system notification; clicking it brings the window forward and fires onNotificationClicked. */
    showNotification: (title: string, body: string) => Promise<void>
    onNotificationClicked: (callback: () => void) => () => void
    onUpdateStatus: (callback: (status: UpdateStatus) => void) => () => void
  }
  git: {
    /** The top folder of the repository `cwd` is in (`cwd` itself, or a parent); null outside one. */
    repositoryRoot: (cwd: string) => Promise<string | null>
    scanForRepositories: (rootPath: string) => Promise<string[]>
    init: (cwd: string) => Promise<void>
    /** First commit of a new repo: its files, or a README.md if the folder is empty. No-op once HEAD exists. */
    initialCommit: (cwd: string) => Promise<void>
    clone: (url: string, destination: string) => Promise<CloneOutcome>
    cancelClone: (destination: string) => Promise<void>
    /** Adds the original of a fork as the `upstream` remote and fetches it; an existing `upstream` is left alone. */
    addUpstreamRemote: (cwd: string, url: string, branch?: string) => Promise<void>
    /** A fork's clone against its original, from the last fetch; null without an `upstream` remote. */
    upstreamStatus: (cwd: string) => Promise<UpstreamStatus | null>
    fetchUpstream: (cwd: string) => Promise<void>
    /** Brings the original's new commits into the local main branch (fast-forward only) and pushes it to origin. */
    syncWithUpstream: (cwd: string) => Promise<UpstreamSyncResult>
    onCloneProgress: (callback: (progress: CloneProgress) => void) => () => void
    status: (cwd: string) => Promise<RepoStatus>
    stage: (paths: string[], cwd: string) => Promise<void>
    unstage: (paths: string[], cwd: string) => Promise<void>
    discard: (paths: string[], cwd: string) => Promise<void>
    diff: (path: string, cwd: string, staged: boolean) => Promise<string>
    diffStagedAll: (cwd: string) => Promise<string>
    diffUnstagedAll: (cwd: string) => Promise<string>
    branchDiff: (cwd: string, base: string, head: string) => Promise<string>
    commit: (summary: string, description: string, cwd: string, expected?: CommitTarget) => Promise<void>
    /** What committing now would record (`paths` staged first), read in a private index copy. */
    commitTarget: (cwd: string, paths: string[]) => Promise<CommitTarget>
    applyPatch: (cwd: string, patch: string, cached: boolean, reverse: boolean) => Promise<void>
    resetSoftHead: (cwd: string) => Promise<void>
    commitAmend: (cwd: string, summary?: string, description?: string) => Promise<void>
    /** Names and kinds only, never the secret: see shared/sensitiveFiles. */
    scanSensitive: (cwd: string, scope: 'staged' | 'all') => Promise<SensitiveScanResult>
    /** Every commit reachable from HEAD — what a first publish would push. */
    scanSensitiveHistory: (cwd: string) => Promise<SensitiveScanResult>
    branches: (cwd: string) => Promise<BranchInfo[]>
    /** `git worktree list`, the main worktree first. */
    worktrees: (cwd: string) => Promise<WorktreeInfo[]>
    /** `git worktree prune`; resolves to the folders it forgot. */
    pruneWorktrees: (cwd: string) => Promise<string[]>
    createBranch: (name: string, cwd: string, checkout: boolean, from?: string) => Promise<void>
    switchBranch: (name: string, cwd: string) => Promise<SwitchBranchResult>
    log: (cwd: string, limit?: number, path?: string) => Promise<CommitSummary[]>
    commitFiles: (hash: string, cwd: string) => Promise<CommitFile[]>
    commitDiff: (hash: string, path: string, cwd: string) => Promise<string>
    commitDetails: (cwd: string, ref: string) => Promise<CommitDetails | null>
    commitPatch: (cwd: string, ref: string) => Promise<string>
    graphLog: (cwd: string, limit?: number, path?: string, allBranches?: boolean) => Promise<GraphCommit[]>
    logWithStats: (cwd: string, limit?: number) => Promise<CommitSummaryWithStats[]>
    searchHistory: (cwd: string, query: string, limit?: number) => Promise<HistorySearchResult>
    commitFileStats: (cwd: string, ref: string) => Promise<CommitFileStat[]>
    commitRange: (cwd: string, head: string, base: string | null, limit?: number) => Promise<CommitRange>
    refsContaining: (cwd: string, ref: string) => Promise<CommitRef[]>
    fileBlame: (cwd: string, path: string, rev?: string) => Promise<FileBlame>
    fileTimeline: (cwd: string, path: string, limit?: number) => Promise<FileTimelineEntry[]>
    listTags: (cwd: string) => Promise<TagInfo[]>
    createTag: (cwd: string, name: string, ref?: string, message?: string) => Promise<TagInfo>
    pushTag: (cwd: string, name: string) => Promise<void>
    latestTag: (cwd: string, ref?: string, strict?: boolean) => Promise<string | null>
    localRebaseInfo: (cwd: string) => Promise<LocalRebaseInfo>
    workingTreeStats: (cwd: string) => Promise<WorkingTreeStats>
    branchOverview: (cwd: string) => Promise<BranchOverview[]>
    repoChurn: (cwd: string, sinceDays: number | null, limit?: number) => Promise<RepoChurn>
    runLocalRebase: (cwd: string, steps: RebaseStep[], expectedHead: string) => Promise<LocalRebaseResult>

    /** `strict`: a folder git could not read rejects instead of answering null (no remote). */
    remoteUrl: (cwd: string, remoteName?: string, strict?: boolean) => Promise<string | null>

    getIdentity: (cwd: string) => Promise<{ local: GitIdentity; global: GitIdentity }>
    setIdentity: (cwd: string, scope: 'local' | 'global', values: { name?: string; email?: string }) => Promise<void>

    /** `literal`: `pattern` is a path, not a glob (file[1].txt does not match file1.txt). */
    listFiles: (cwd: string, pattern?: string, literal?: boolean) => Promise<string[]>
    readFileForAgent: (cwd: string, path: string) => Promise<string>

    fetch: (cwd: string) => Promise<void>
    fetchDryRun: (cwd: string) => Promise<GitResult>
    pull: (cwd: string) => Promise<GitResult>
    push: (cwd: string, branch: string, setUpstream: boolean) => Promise<void>
    forcePush: (cwd: string, branch: string) => Promise<void>
    stashPatch: (cwd: string, ref: string) => Promise<string>
    revertCommit: (hash: string, cwd: string) => Promise<GitResult>
    remoteBranches: (cwd: string) => Promise<string[]>
    branchIntegration: (cwd: string, base?: string) => Promise<BranchIntegrationReport>
    deleteIntegratedBranches: (cwd: string, names: string[], base?: string) => Promise<BranchDeletionResult[]>
    checkoutRemoteBranch: (remoteBranch: string, cwd: string) => Promise<SwitchBranchResult>
    deleteBranch: (name: string, cwd: string, force: boolean) => Promise<void>
    branchDeleteCheck: (cwd: string, name: string) => Promise<BranchDeleteCheck>
    deleteCheckedBranch: (cwd: string, name: string, expectedTip: string, merged: boolean) => Promise<void>
    renameBranch: (oldName: string, newName: string, cwd: string) => Promise<void>
    deleteRemoteBranch: (name: string, cwd: string, expectedTip?: string) => Promise<void>

    repoUpdateStatus: (cwd: string, options?: { fetch?: boolean }) => Promise<RepoUpdateStatus>
    /** Of these repositories, the ones a fetch could change (GitHub answers for the rest in one request). */
    reposNeedingFetch: (paths: string[]) => Promise<string[]>
    updateToDefaultBranch: (cwd: string) => Promise<RepoUpdateResult>

    merge: (branchName: string, cwd: string) => Promise<GitResult>
    abortOperation: (cwd: string) => Promise<void>
    operationInProgress: (cwd: string) => Promise<GitOperation | null>
    continueOperation: (cwd: string, skip?: boolean) => Promise<GitResult>
    conflictSides: (cwd: string, path: string) => Promise<ConflictSides>
    resolveConflictWithSide: (cwd: string, path: string, side: ConflictSide) => Promise<void>
    /** The conflicted file re-merged with each block's merge-base lines (diff3); null without a base. */
    conflictDiff3: (cwd: string, path: string) => Promise<string | null>

    stashList: (cwd: string) => Promise<StashEntry[]>
    stashPush: (cwd: string, message: string) => Promise<void>
    /** hash: the stash commit chosen; refused if ref no longer names it. */
    stashApply: (cwd: string, ref: string, hash?: string) => Promise<void>
    stashPop: (cwd: string, ref: string, hash?: string) => Promise<void>
    stashDrop: (cwd: string, ref: string, hash?: string) => Promise<void>
    addToGitIgnore: (cwd: string, patterns: string[]) => Promise<{ success: boolean; message: string }>
    stopTracking: (cwd: string, paths: string[]) => Promise<{ success: boolean; message: string }>
    /** Keeps one path of a case collision; `source` is a version's path or CASE_COLLISION_DISK_SOURCE. */
    resolveCaseCollision: (cwd: string, keepPath: string, source: string) => Promise<void>
    locateFileInHistory: (cwd: string, path: string) => Promise<FileHistoryLocation>
    isPathIgnored: (cwd: string, path: string) => Promise<boolean>
    isCommitPublished: (cwd: string, ref?: string) => Promise<boolean>
    undoUnpublishedCommit: (cwd: string, expectedHash: string) => Promise<void>
  }
  fs: {
    /** `maxBytes`: only the head of the file, for a preview. */
    readRepoFile: (cwd: string, path: string, maxBytes?: number) => Promise<string>
    writeRepoFile: (cwd: string, path: string, content: string) => Promise<void>
    resolveRepoPath: (cwd: string, path: string) => Promise<string>
    pathExists: (fullPath: string) => Promise<boolean>
  }
  /** The welcome screen's folder for repositories: a suggestion, its checks, and creating it. */
  baseFolder: {
    suggest: () => Promise<string>
    inspect: (path: string) => Promise<BaseFolderCheck>
    create: (path: string) => Promise<void>
  }
  shell: {
    showItemInFolder: (cwd: string, relativePath: string) => Promise<void>
    openPath: (cwd: string, relativePath: string) => Promise<string>
  }
  dialogs: {
    openDirectory: () => Promise<string | null>
  }
  /** AI provider keys only — main rejects any other key prefix. */
  secrets: {
    save: (key: string, value: string) => Promise<void>
    get: (key: string) => Promise<string | null>
    delete: (key: string) => Promise<void>
  }
  /** Proxied through main, which owns the GitHub token. Never returns one. */
  github: {
    getOAuthAppInfo: () => Promise<OAuthAppInfo>
    deviceFlowStart: (host: string) => Promise<DeviceFlowStart>
    deviceFlowPoll: (flowId: string) => Promise<DeviceFlowPollResult>
    deviceFlowCancel: (flowId: string) => Promise<void>

    getSession: (host: string) => Promise<GitHubUser | null>
    loginWithPat: (host: string, token: string) => Promise<GitHubUser>
    logout: (host: string) => Promise<void>

    listUserRepos: (host: string) => Promise<GitHubRepoSummary[]>
    listRepositoryOwners: (host: string) => Promise<RepositoryOwner[]>
    /** The repository to fork, with a fork the account already has (if any). */
    getForkSource: (host: string, owner: string, repo: string) => Promise<ForkSource>
    /** Creates the fork and resolves once GitHub has copied it, so it can be cloned. */
    forkRepository: (host: string, owner: string, repo: string, input: ForkInput) => Promise<ForkResult>
    /** Creates the repo on github.com, adds it as origin and pushes the current branch. */
    publishRepository: (cwd: string, input: PublishRepositoryInput) => Promise<PublishRepositoryResult>
    listUserReposWithToken: (host: string, token: string) => Promise<GitHubRepoSummary[]>

    getRepositoryCollaborators: (host: string, owner: string, repo: string) => Promise<RepositoryCollaborators>
    /** Invitations this account received; null when it isn't signed in on that host. */
    getReceivedInvitations: (host: string) => Promise<ReceivedInvitation[] | null>
    acceptInvitation: (host: string, invitationId: number) => Promise<void>
    declineInvitation: (host: string, invitationId: number) => Promise<void>
    /** Unread GitHub notifications; null when not signed in on that host. */
    getNotifications: (host: string) => Promise<GitHubNotification[] | null>
    getNotificationMessage: (host: string, threadId: string) => Promise<NotificationMessage | null>
    markNotificationRead: (host: string, threadId: string) => Promise<void>
    markAllNotificationsRead: (host: string, lastReadAt: string) => Promise<void>
    /** Recent stars on this account's repositories; null when not signed in on that host. */
    getRecentStars: (host: string) => Promise<RepositoryStar[] | null>
    /** Accounts matching a login or profile name, for suggesting who to invite. */
    /** The accounts GitHub links to the e-mails of the latest commits. */
    getCommitAuthors: (host: string, owner: string, repo: string) => Promise<CommitAuthor[]>
    searchUsers: (host: string, query: string) => Promise<GitHubUserSearchResult>
    getUser: (host: string, login: string) => Promise<GitHubUserSuggestion | null>
    /** Public repositories anywhere on the host; the query takes GitHub's search qualifiers. */
    searchRepositories: (host: string, query: string, sort: RepositorySearchSort, limit: number) => Promise<RepositorySearchResult>
    /** Invites a person, or changes the role of one already there. */
    addCollaborator: (host: string, owner: string, repo: string, username: string, role?: RepositoryRole) => Promise<AddCollaboratorResult>
    removeCollaborator: (host: string, owner: string, repo: string, username: string) => Promise<void>
    cancelRepositoryInvitation: (host: string, owner: string, repo: string, invitationId: number) => Promise<void>

    listPullRequests: (host: string, owner: string, repo: string, state: PullRequestState, headBranch?: string) => Promise<PullRequest[]>
    searchPullRequests: (
      host: string,
      owner: string,
      repo: string,
      terms: string[],
      author?: string,
      state?: PullRequestState
    ) => Promise<PullRequestSearchHit[]>
    /** Issues only (pull requests left out), newest first; with terms, GitHub's search. */
    listIssues: (host: string, owner: string, repo: string, filters: IssueFilters) => Promise<IssueList>
    /** With `lastComments`, up to that many of the newest comments; without, none. */
    getIssue: (host: string, owner: string, repo: string, number: number, lastComments?: number) => Promise<{ issue: Issue; comments: PullRequestComment[] }>
    createIssue: (host: string, owner: string, repo: string, input: CreateIssueInput) => Promise<Issue>
    setIssueState: (host: string, owner: string, repo: string, number: number, state: IssueState, reason?: IssueCloseReason) => Promise<void>
    /** What failed on a commit or branch and why, with the log around the error for GitHub Actions. */
    getCiFailures: (host: string, owner: string, repo: string, ref: string) => Promise<CiFailureReport>
    listWorkflowRuns: (host: string, owner: string, repo: string, filter: WorkflowRunFilter, branch: string | null, page: number) => Promise<WorkflowRunPage>
    getWorkflowRun: (host: string, owner: string, repo: string, runId: number) => Promise<WorkflowRun>
    listWorkflowJobs: (host: string, owner: string, repo: string, runId: number) => Promise<WorkflowJob[]>
    getJobLog: (host: string, owner: string, repo: string, jobId: number) => Promise<string>
    rerunWorkflowRun: (host: string, owner: string, repo: string, runId: number, onlyFailed: boolean) => Promise<void>
    cancelWorkflowRun: (host: string, owner: string, repo: string, runId: number) => Promise<void>
    listWorkflows: (host: string, owner: string, repo: string) => Promise<Workflow[]>
    getWorkflowDispatch: (host: string, owner: string, repo: string, path: string, ref: string) => Promise<WorkflowDispatchForm>
    dispatchWorkflow: (host: string, owner: string, repo: string, workflowId: number, ref: string, inputs: Record<string, string>) => Promise<void>
    setWorkflowEnabled: (host: string, owner: string, repo: string, workflowId: number, enabled: boolean) => Promise<void>
    /** Whether a workflow file would load on GitHub; checked in main, where the YAML parser lives. */
    checkWorkflowFile: (text: string) => Promise<WorkflowCheck>
    getActionVersions: (host: string, action: string) => Promise<ActionVersions>
    pullRequestsForCommit: (host: string, owner: string, repo: string, sha: string) => Promise<PullRequest[]>
    getPullRequest: (host: string, owner: string, repo: string, number: number) => Promise<PullRequest>
    getBranchRules: (host: string, owner: string, repo: string, branch: string) => Promise<BranchRules>
    getPullRequestStatus: (host: string, owner: string, repo: string, number: number) => Promise<PullRequestStatus>
    createPullRequest: (
      host: string,
      owner: string,
      repo: string,
      input: CreatePullRequestInput
    ) => Promise<PullRequest>
    listPullRequestFiles: (host: string, owner: string, repo: string, number: number) => Promise<PullRequestFile[]>
    listPullRequestComments: (
      host: string,
      owner: string,
      repo: string,
      number: number
    ) => Promise<PullRequestComment[]>
    addPullRequestComment: (host: string, owner: string, repo: string, number: number, body: string) => Promise<PullRequestComment>
    mergePullRequest: (
      host: string,
      owner: string,
      repo: string,
      number: number,
      method: MergeMethod,
      title?: string,
      message?: string,
      sha?: string
    ) => Promise<void>
    setPullRequestState: (
      host: string,
      owner: string,
      repo: string,
      number: number,
      state: 'open' | 'closed'
    ) => Promise<void>
    addPullRequestReviewComment: (
      host: string,
      owner: string,
      repo: string,
      number: number,
      body: string,
      commitId: string,
      path: string,
      line: number
    ) => Promise<PullRequestComment>
    submitPullRequestReview: (
      host: string,
      owner: string,
      repo: string,
      number: number,
      event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
      body: string,
      commitId: string,
      comments?: { path: string; body: string; line: number }[]
    ) => Promise<void>
  }
  repoOrganize: {
    /** Works out where each repository under the folder would go. Moves nothing. */
    plan: (rootPath: string) => Promise<ReorganizePlan>
    /** Only moves repositories whose source and destination still match the confirmed preview. */
    apply: (rootPath: string, confirmedMoves: RepoMove[]) => Promise<ReorganizeResult>
    /** Each folder as it starts moving and when it is done. Returns the unsubscribe. */
    onProgress: (callback: (progress: RepoMoveProgress) => void) => () => void
  }
  recentRepos: {
    list: () => Promise<RecentReposData>
    add: (path: string) => Promise<RecentReposData>
    addMany: (paths: string[]) => Promise<RecentReposData>
    remove: (path: string) => Promise<RecentReposData>

    createGroup: (name: string) => Promise<RecentReposData>
    renameGroup: (id: string, name: string) => Promise<RecentReposData>
    deleteGroup: (id: string) => Promise<RecentReposData>
    setRepoGroup: (path: string, groupId: string | null) => Promise<RecentReposData>
    setGroupCollapsed: (id: string, collapsed: boolean) => Promise<RecentReposData>
  }
  identity: {
    getOverview: (cwd: string | null) => Promise<IdentityOverview>
    setGlobal: (values: { name: string; email: string }) => Promise<IdentityOverview>
    saveProfiles: (profiles: IdentityProfile[]) => Promise<IdentityOverview>
    applyProfile: (cwd: string, profileId: string) => Promise<RepoIdentity>
    githubSuggestion: (host: string) => Promise<GithubIdentitySuggestion>
  }
  aiLog: {
    list: () => Promise<AiActionEntry[]>
    record: (entry: NewAiActionEntry) => Promise<AiActionEntry | null>
    clear: () => Promise<void>
  }
  diagnostics: {
    run: (cwd: string | null) => Promise<DiagnosticCheck[]>
    fix: (id: DiagnosticFixId, cwd: string | null) => Promise<DiagnosticCheck[]>
  }
  settings: {
    get: () => Promise<AppSettings>
    setLastRepositoryPath: (path: string | null) => Promise<void>
    setAppSettings: (partial: Partial<AppSettings>) => Promise<AppSettings>
    getSystemLocale: () => Promise<Locale>
  }
  ai: {
    getSettings: () => Promise<AiSettings>
    setSettings: (settings: AiSettings) => Promise<void>
    sendChatRequest: (
      config: ResolvedAiConfig,
      apiKey: string,
      messages: ChatMessage[],
      tools?: ToolDefinition[],
      requestId?: string
    ) => Promise<ChatResponse>
    listModels: (config: ResolvedAiConfig, apiKey: string) => Promise<string[]>
    abortChatRequest: (requestId: string) => Promise<void>
    /** Agent CLIs (Claude Code, Codex, opencode, Cursor, Grok, GitHub Copilot, Antigravity) installed on this machine. */
    detectHarnesses: () => Promise<DetectedHarness[]>
    sendToolAwareChatRequest: (
      config: ResolvedAiConfig,
      apiKey: string,
      messages: ChatMessage[],
      tools?: ToolDefinition[],
      requestId?: string
    ) => Promise<ChatRequestOutcome>
  }
}

declare global {
  interface Window {
    api: Api
    /** `api` for the assistant's tools: the backend refuses what the user's AI rules forbid. */
    assistantApi: Api
  }
}
