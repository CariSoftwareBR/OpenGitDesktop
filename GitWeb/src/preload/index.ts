import { contextBridge, ipcRenderer, type IpcRendererEvent } from '../tauri/bridge'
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

// ipcRenderer.invoke rejects with "Error invoking remote method '<channel>': Error: <msg>".
// That prefix is transport noise that every error banner would otherwise show,
// so it is stripped once here; the message main threw is what the user reads.
const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Invoke = (channel: string, ...args: unknown[]) => Promise<any>

const withoutPrefix =
  (send: Invoke): Invoke =>
  (channel, ...args) =>
    send(channel, ...args).catch((err: unknown) => {
      if (err instanceof Error) err.message = err.message.replace(IPC_ERROR_PREFIX, '')
      throw err
    })

const createApi = (invoke: Invoke) => ({
  app: {
    getVersion: (): Promise<string> => invoke('app:getVersion'),
    getUpdateStatus: (): Promise<UpdateStatus> => invoke('app:getUpdateStatus'),
    checkForUpdates: (): Promise<UpdateStatus> => invoke('app:checkForUpdates'),
    quitAndInstall: (): Promise<void> => invoke('app:quitAndInstall'),
    capturePage: (rect: { x: number; y: number; width: number; height: number }): Promise<string> =>
      invoke('app:capturePage', rect),
    showNotification: (title: string, body: string): Promise<void> => invoke('app:showNotification', title, body),
    onNotificationClicked: (callback: () => void): (() => void) => {
      const listener = (): void => callback()
      ipcRenderer.on('app:notification-clicked', listener)
      return () => {
        ipcRenderer.removeListener('app:notification-clicked', listener)
      }
    },
    onUpdateStatus: (callback: (status: UpdateStatus) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, status: UpdateStatus): void => {
        callback(status)
      }
      ipcRenderer.on('app:update-status', listener)
      return () => {
        ipcRenderer.removeListener('app:update-status', listener)
      }
    }
  },
  git: {
    repositoryRoot: (cwd: string): Promise<string | null> => invoke('git:repositoryRoot', cwd),
    scanForRepositories: (rootPath: string): Promise<string[]> =>
      invoke('git:scanForRepositories', rootPath),
    init: (cwd: string): Promise<void> => invoke('git:init', cwd),
    initialCommit: (cwd: string): Promise<void> => invoke('git:initialCommit', cwd),
    clone: (url: string, destination: string): Promise<CloneOutcome> =>
      invoke('git:clone', url, destination),
    cancelClone: (destination: string): Promise<void> =>
      invoke('git:cancelClone', destination),
    addUpstreamRemote: (cwd: string, url: string, branch?: string): Promise<void> => invoke('git:addUpstreamRemote', cwd, url, branch),
    upstreamStatus: (cwd: string): Promise<UpstreamStatus | null> => invoke('git:upstreamStatus', cwd),
    fetchUpstream: (cwd: string): Promise<void> => invoke('git:fetchUpstream', cwd),
    syncWithUpstream: (cwd: string): Promise<UpstreamSyncResult> => invoke('git:syncWithUpstream', cwd),
    onCloneProgress: (callback: (progress: CloneProgress) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, progress: CloneProgress): void => {
        callback(progress)
      }
      ipcRenderer.on('git:clone-progress', listener)
      return () => {
        ipcRenderer.removeListener('git:clone-progress', listener)
      }
    },
    status: (cwd: string): Promise<RepoStatus> => invoke('git:status', cwd),
    stage: (paths: string[], cwd: string): Promise<void> => invoke('git:stage', paths, cwd),
    unstage: (paths: string[], cwd: string): Promise<void> => invoke('git:unstage', paths, cwd),
    discard: (paths: string[], cwd: string): Promise<void> => invoke('git:discard', paths, cwd),
    diff: (path: string, cwd: string, staged: boolean): Promise<string> =>
      invoke('git:diff', path, cwd, staged),
    diffStagedAll: (cwd: string): Promise<string> => invoke('git:diffStagedAll', cwd),
    diffUnstagedAll: (cwd: string): Promise<string> => invoke('git:diffUnstagedAll', cwd),
    branchDiff: (cwd: string, base: string, head: string): Promise<string> =>
      invoke('git:branchDiff', cwd, base, head),
    commit: (summary: string, description: string, cwd: string, expected?: CommitTarget): Promise<void> =>
      invoke('git:commit', summary, description, cwd, expected),
    commitTarget: (cwd: string, paths: string[]): Promise<CommitTarget> => invoke('git:commitTarget', cwd, paths),
    applyPatch: (cwd: string, patch: string, cached: boolean, reverse: boolean): Promise<void> =>
      invoke('git:applyPatch', cwd, patch, cached, reverse),
    resetSoftHead: (cwd: string): Promise<void> => invoke('git:resetSoftHead', cwd),
    commitAmend: (cwd: string, summary?: string, description?: string): Promise<void> =>
      invoke('git:commitAmend', cwd, summary, description),
    scanSensitive: (cwd: string, scope: 'staged' | 'all'): Promise<SensitiveScanResult> =>
      invoke('git:scanSensitive', cwd, scope),
    scanSensitiveHistory: (cwd: string): Promise<SensitiveScanResult> => invoke('git:scanSensitiveHistory', cwd),
    branches: (cwd: string): Promise<BranchInfo[]> => invoke('git:branches', cwd),
    worktrees: (cwd: string): Promise<WorktreeInfo[]> => invoke('git:worktrees', cwd),
    pruneWorktrees: (cwd: string): Promise<string[]> => invoke('git:pruneWorktrees', cwd),
    createBranch: (name: string, cwd: string, checkout: boolean, from?: string): Promise<void> =>
      invoke('git:createBranch', name, cwd, checkout, from),
    switchBranch: (name: string, cwd: string): Promise<SwitchBranchResult> =>
      invoke('git:switchBranch', name, cwd),
    log: (cwd: string, limit?: number, path?: string): Promise<CommitSummary[]> =>
      invoke('git:log', cwd, limit, path),
    commitFiles: (hash: string, cwd: string): Promise<CommitFile[]> =>
      invoke('git:commitFiles', hash, cwd),
    commitDiff: (hash: string, path: string, cwd: string): Promise<string> =>
      invoke('git:commitDiff', hash, path, cwd),
    commitDetails: (cwd: string, ref: string): Promise<CommitDetails | null> =>
      invoke('git:commitDetails', cwd, ref),
    commitPatch: (cwd: string, ref: string): Promise<string> => invoke('git:commitPatch', cwd, ref),
    graphLog: (cwd: string, limit?: number, path?: string, allBranches?: boolean): Promise<GraphCommit[]> =>
      invoke('git:graphLog', cwd, limit, path, allBranches),
    logWithStats: (cwd: string, limit?: number): Promise<CommitSummaryWithStats[]> => invoke('git:logWithStats', cwd, limit),
    searchHistory: (cwd: string, query: string, limit?: number): Promise<HistorySearchResult> =>
      invoke('git:searchHistory', cwd, query, limit),
    commitFileStats: (cwd: string, ref: string): Promise<CommitFileStat[]> => invoke('git:commitFileStats', cwd, ref),
    commitRange: (cwd: string, head: string, base: string | null, limit?: number): Promise<CommitRange> =>
      invoke('git:commitRange', cwd, head, base, limit),
    refsContaining: (cwd: string, ref: string): Promise<CommitRef[]> => invoke('git:refsContaining', cwd, ref),
    fileBlame: (cwd: string, path: string, rev?: string): Promise<FileBlame> => invoke('git:fileBlame', cwd, path, rev),
    fileTimeline: (cwd: string, path: string, limit?: number): Promise<FileTimelineEntry[]> =>
      invoke('git:fileTimeline', cwd, path, limit),
    listTags: (cwd: string): Promise<TagInfo[]> => invoke('git:listTags', cwd),
    createTag: (cwd: string, name: string, ref?: string, message?: string): Promise<TagInfo> =>
      invoke('git:createTag', cwd, name, ref, message),
    pushTag: (cwd: string, name: string): Promise<void> => invoke('git:pushTag', cwd, name),
    latestTag: (cwd: string, ref?: string, strict?: boolean): Promise<string | null> => invoke('git:latestTag', cwd, ref, strict),
    localRebaseInfo: (cwd: string): Promise<LocalRebaseInfo> => invoke('git:localRebaseInfo', cwd),
    workingTreeStats: (cwd: string): Promise<WorkingTreeStats> => invoke('git:workingTreeStats', cwd),
    branchOverview: (cwd: string): Promise<BranchOverview[]> => invoke('git:branchOverview', cwd),
    repoChurn: (cwd: string, sinceDays: number | null, limit?: number): Promise<RepoChurn> =>
      invoke('git:repoChurn', cwd, sinceDays, limit),
    runLocalRebase: (cwd: string, steps: RebaseStep[], expectedHead: string): Promise<LocalRebaseResult> =>
      invoke('git:runLocalRebase', cwd, steps, expectedHead),

    remoteUrl: (cwd: string, remoteName?: string, strict?: boolean): Promise<string | null> =>
      invoke('git:remoteUrl', cwd, remoteName, strict),

    getIdentity: (cwd: string): Promise<{ local: GitIdentity; global: GitIdentity }> =>
      invoke('git:getIdentity', cwd),
    setIdentity: (cwd: string, scope: 'local' | 'global', values: { name?: string; email?: string }): Promise<void> =>
      invoke('git:setIdentity', cwd, scope, values),

    /** `literal`: `pattern` is a path, not a glob (file[1].txt does not match file1.txt). */
    listFiles: (cwd: string, pattern?: string, literal?: boolean): Promise<string[]> =>
      invoke('git:listFiles', cwd, pattern, literal),
    readFileForAgent: (cwd: string, path: string): Promise<string> =>
      invoke('git:readFileForAgent', cwd, path),

    fetch: (cwd: string): Promise<void> => invoke('git:fetch', cwd),
    fetchDryRun: (cwd: string): Promise<GitResult> => invoke('git:fetchDryRun', cwd),
    pull: (cwd: string): Promise<GitResult> => invoke('git:pull', cwd),
    push: (cwd: string, branch: string, setUpstream: boolean): Promise<void> =>
      invoke('git:push', cwd, branch, setUpstream),
    forcePush: (cwd: string, branch: string): Promise<void> => invoke('git:forcePush', cwd, branch),
    stashPatch: (cwd: string, ref: string): Promise<string> => invoke('git:stashPatch', cwd, ref),
    revertCommit: (hash: string, cwd: string): Promise<GitResult> => invoke('git:revertCommit', hash, cwd),
    remoteBranches: (cwd: string): Promise<string[]> => invoke('git:remoteBranches', cwd),
    branchIntegration: (cwd: string, base?: string): Promise<BranchIntegrationReport> =>
      invoke('git:branchIntegration', cwd, base),
    deleteIntegratedBranches: (cwd: string, names: string[], base?: string): Promise<BranchDeletionResult[]> =>
      invoke('git:deleteIntegratedBranches', cwd, names, base),
    checkoutRemoteBranch: (remoteBranch: string, cwd: string): Promise<SwitchBranchResult> =>
      invoke('git:checkoutRemoteBranch', remoteBranch, cwd),
    deleteBranch: (name: string, cwd: string, force: boolean): Promise<void> =>
      invoke('git:deleteBranch', name, cwd, force),
    branchDeleteCheck: (cwd: string, name: string): Promise<BranchDeleteCheck> => invoke('git:branchDeleteCheck', cwd, name),
    deleteCheckedBranch: (cwd: string, name: string, expectedTip: string, merged: boolean): Promise<void> =>
      invoke('git:deleteCheckedBranch', cwd, name, expectedTip, merged),
    renameBranch: (oldName: string, newName: string, cwd: string): Promise<void> =>
      invoke('git:renameBranch', oldName, newName, cwd),
    deleteRemoteBranch: (name: string, cwd: string, expectedTip?: string): Promise<void> =>
      invoke('git:deleteRemoteBranch', name, cwd, expectedTip),

    repoUpdateStatus: (cwd: string, options?: { fetch?: boolean }): Promise<RepoUpdateStatus> =>
      invoke('git:repoUpdateStatus', cwd, options),
    reposNeedingFetch: (paths: string[]): Promise<string[]> => invoke('git:reposNeedingFetch', paths),
    updateToDefaultBranch: (cwd: string): Promise<RepoUpdateResult> =>
      invoke('git:updateToDefaultBranch', cwd),

    merge: (branchName: string, cwd: string): Promise<GitResult> => invoke('git:merge', branchName, cwd),
    abortOperation: (cwd: string): Promise<void> => invoke('git:abortOperation', cwd),
    operationInProgress: (cwd: string): Promise<GitOperation | null> => invoke('git:operationInProgress', cwd),
    continueOperation: (cwd: string, skip?: boolean): Promise<GitResult> => invoke('git:continueOperation', cwd, skip),
    conflictSides: (cwd: string, path: string): Promise<ConflictSides> => invoke('git:conflictSides', cwd, path),
    resolveConflictWithSide: (cwd: string, path: string, side: ConflictSide): Promise<void> =>
      invoke('git:resolveConflictWithSide', cwd, path, side),
    conflictDiff3: (cwd: string, path: string): Promise<string | null> => invoke('git:conflictDiff3', cwd, path),

    stashList: (cwd: string): Promise<StashEntry[]> => invoke('git:stashList', cwd),
    stashPush: (cwd: string, message: string): Promise<void> => invoke('git:stashPush', cwd, message),
    stashApply: (cwd: string, ref: string, hash?: string): Promise<void> => invoke('git:stashApply', cwd, ref, hash),
    stashPop: (cwd: string, ref: string, hash?: string): Promise<void> => invoke('git:stashPop', cwd, ref, hash),
    stashDrop: (cwd: string, ref: string, hash?: string): Promise<void> => invoke('git:stashDrop', cwd, ref, hash),
    addToGitIgnore: (
      cwd: string,
      patterns: string[]
    ): Promise<{ success: boolean; message: string }> => invoke('git:addToGitIgnore', cwd, patterns),
    stopTracking: (
      cwd: string,
      paths: string[]
    ): Promise<{ success: boolean; message: string }> => invoke('git:stopTracking', cwd, paths),
    resolveCaseCollision: (cwd: string, keepPath: string, source: string): Promise<void> =>
      invoke('git:resolveCaseCollision', cwd, keepPath, source),
    locateFileInHistory: (cwd: string, path: string): Promise<FileHistoryLocation> =>
      invoke('git:locateFileInHistory', cwd, path),
    isPathIgnored: (cwd: string, path: string): Promise<boolean> => invoke('git:isPathIgnored', cwd, path),
    isCommitPublished: (cwd: string, ref?: string): Promise<boolean> => invoke('git:isCommitPublished', cwd, ref),
    undoUnpublishedCommit: (cwd: string, expectedHash: string): Promise<void> =>
      invoke('git:undoUnpublishedCommit', cwd, expectedHash)
  },
  fs: {
    /** `maxBytes`: only the head of the file, for a preview. */
    readRepoFile: (cwd: string, path: string, maxBytes?: number): Promise<string> =>
      invoke('fs:readRepoFile', cwd, path, maxBytes),
    writeRepoFile: (cwd: string, path: string, content: string): Promise<void> =>
      invoke('fs:writeRepoFile', cwd, path, content),
    resolveRepoPath: (cwd: string, path: string): Promise<string> =>
      invoke('fs:resolveRepoPath', cwd, path),
    pathExists: (fullPath: string): Promise<boolean> => invoke('fs:pathExists', fullPath)
  },
  baseFolder: {
    suggest: (): Promise<string> => invoke('baseFolder:suggest'),
    inspect: (path: string): Promise<BaseFolderCheck> => invoke('baseFolder:inspect', path),
    create: (path: string): Promise<void> => invoke('baseFolder:create', path)
  },
  shell: {
    showItemInFolder: (cwd: string, relativePath: string): Promise<void> =>
      invoke('shell:showItemInFolder', cwd, relativePath),
    openPath: (cwd: string, relativePath: string): Promise<string> =>
      invoke('shell:openPath', cwd, relativePath)
  },
  dialogs: {
    openDirectory: (): Promise<string | null> => invoke('dialog:openDirectory')
  },
  // Only AI provider keys are reachable from here; main rejects any other key.
  // GitHub tokens are deliberately absent — see the `github` namespace below.
  secrets: {
    save: (key: string, value: string): Promise<void> => invoke('secrets:save', key, value),
    get: (key: string): Promise<string | null> => invoke('secrets:get', key),
    delete: (key: string): Promise<void> => invoke('secrets:delete', key)
  },
  // Every call is proxied through main, which holds the token. Nothing in this
  // namespace hands an access token back to the renderer.
  github: {
    getOAuthAppInfo: (): Promise<OAuthAppInfo> => invoke('github:getOAuthAppInfo'),
    deviceFlowStart: (host: string): Promise<DeviceFlowStart> => invoke('github:deviceFlowStart', host),
    deviceFlowPoll: (flowId: string): Promise<DeviceFlowPollResult> =>
      invoke('github:deviceFlowPoll', flowId),
    deviceFlowCancel: (flowId: string): Promise<void> => invoke('github:deviceFlowCancel', flowId),

    getSession: (host: string): Promise<GitHubUser | null> => invoke('github:getSession', host),
    loginWithPat: (host: string, token: string): Promise<GitHubUser> =>
      invoke('github:loginWithPat', host, token),
    logout: (host: string): Promise<void> => invoke('github:logout', host),

    listUserRepos: (host: string): Promise<GitHubRepoSummary[]> =>
      invoke('github:listUserRepos', host),
    listRepositoryOwners: (host: string): Promise<RepositoryOwner[]> => invoke('github:listRepositoryOwners', host),
    getForkSource: (host: string, owner: string, repo: string): Promise<ForkSource> =>
      invoke('github:getForkSource', host, owner, repo),
    forkRepository: (host: string, owner: string, repo: string, input: ForkInput): Promise<ForkResult> =>
      invoke('github:forkRepository', host, owner, repo, input),
    publishRepository: (cwd: string, input: PublishRepositoryInput): Promise<PublishRepositoryResult> =>
      invoke('github:publishRepository', cwd, input),
    listUserReposWithToken: (host: string, token: string): Promise<GitHubRepoSummary[]> =>
      invoke('github:listUserReposWithToken', host, token),

    getRepositoryCollaborators: (host: string, owner: string, repo: string): Promise<RepositoryCollaborators> =>
      invoke('github:getRepositoryCollaborators', host, owner, repo),
    getReceivedInvitations: (host: string): Promise<ReceivedInvitation[] | null> => invoke('github:getReceivedInvitations', host),
    acceptInvitation: (host: string, invitationId: number): Promise<void> => invoke('github:acceptInvitation', host, invitationId),
    declineInvitation: (host: string, invitationId: number): Promise<void> => invoke('github:declineInvitation', host, invitationId),
    getNotifications: (host: string): Promise<GitHubNotification[] | null> => invoke('github:getNotifications', host),
    getNotificationMessage: (host: string, threadId: string): Promise<NotificationMessage | null> => invoke('github:getNotificationMessage', host, threadId),
    markNotificationRead: (host: string, threadId: string): Promise<void> => invoke('github:markNotificationRead', host, threadId),
    markAllNotificationsRead: (host: string, lastReadAt: string): Promise<void> => invoke('github:markAllNotificationsRead', host, lastReadAt),
    getRecentStars: (host: string): Promise<RepositoryStar[] | null> => invoke('github:getRecentStars', host),
    getCommitAuthors: (host: string, owner: string, repo: string): Promise<CommitAuthor[]> => invoke('github:getCommitAuthors', host, owner, repo),
    searchUsers: (host: string, query: string): Promise<GitHubUserSearchResult> => invoke('github:searchUsers', host, query),
    getUser: (host: string, login: string): Promise<GitHubUserSuggestion | null> => invoke('github:getUser', host, login),
    searchRepositories: (host: string, query: string, sort: RepositorySearchSort, limit: number): Promise<RepositorySearchResult> =>
      invoke('github:searchRepositories', host, query, sort, limit),
    addCollaborator: (host: string, owner: string, repo: string, username: string, role?: RepositoryRole): Promise<AddCollaboratorResult> =>
      invoke('github:addCollaborator', host, owner, repo, username, role),
    removeCollaborator: (host: string, owner: string, repo: string, username: string): Promise<void> =>
      invoke('github:removeCollaborator', host, owner, repo, username),
    cancelRepositoryInvitation: (host: string, owner: string, repo: string, invitationId: number): Promise<void> =>
      invoke('github:cancelRepositoryInvitation', host, owner, repo, invitationId),

    listPullRequests: (host: string, owner: string, repo: string, state: PullRequestState, headBranch?: string): Promise<PullRequest[]> =>
      invoke('github:listPullRequests', host, owner, repo, state, headBranch),
    searchPullRequests: (
      host: string,
      owner: string,
      repo: string,
      terms: string[],
      author?: string,
      state?: PullRequestState
    ): Promise<PullRequestSearchHit[]> => invoke('github:searchPullRequests', host, owner, repo, terms, author, state),
    listIssues: (host: string, owner: string, repo: string, filters: IssueFilters): Promise<IssueList> =>
      invoke('github:listIssues', host, owner, repo, filters),
    getIssue: (host: string, owner: string, repo: string, number: number, lastComments?: number): Promise<{ issue: Issue; comments: PullRequestComment[] }> =>
      invoke('github:getIssue', host, owner, repo, number, lastComments),
    createIssue: (host: string, owner: string, repo: string, input: CreateIssueInput): Promise<Issue> =>
      invoke('github:createIssue', host, owner, repo, input),
    setIssueState: (host: string, owner: string, repo: string, number: number, state: IssueState, reason?: IssueCloseReason): Promise<void> =>
      invoke('github:setIssueState', host, owner, repo, number, state, reason),
    getCiFailures: (host: string, owner: string, repo: string, ref: string): Promise<CiFailureReport> =>
      invoke('github:getCiFailures', host, owner, repo, ref),
    listWorkflowRuns: (host: string, owner: string, repo: string, filter: WorkflowRunFilter, branch: string | null, page: number): Promise<WorkflowRunPage> =>
      invoke('github:listWorkflowRuns', host, owner, repo, filter, branch, page),
    getWorkflowRun: (host: string, owner: string, repo: string, runId: number): Promise<WorkflowRun> =>
      invoke('github:getWorkflowRun', host, owner, repo, runId),
    listWorkflowJobs: (host: string, owner: string, repo: string, runId: number): Promise<WorkflowJob[]> =>
      invoke('github:listWorkflowJobs', host, owner, repo, runId),
    getJobLog: (host: string, owner: string, repo: string, jobId: number): Promise<string> => invoke('github:getJobLog', host, owner, repo, jobId),
    rerunWorkflowRun: (host: string, owner: string, repo: string, runId: number, onlyFailed: boolean): Promise<void> =>
      invoke('github:rerunWorkflowRun', host, owner, repo, runId, onlyFailed),
    cancelWorkflowRun: (host: string, owner: string, repo: string, runId: number): Promise<void> =>
      invoke('github:cancelWorkflowRun', host, owner, repo, runId),
    listWorkflows: (host: string, owner: string, repo: string): Promise<Workflow[]> => invoke('github:listWorkflows', host, owner, repo),
    getWorkflowDispatch: (host: string, owner: string, repo: string, path: string, ref: string): Promise<WorkflowDispatchForm> =>
      invoke('github:getWorkflowDispatch', host, owner, repo, path, ref),
    dispatchWorkflow: (host: string, owner: string, repo: string, workflowId: number, ref: string, inputs: Record<string, string>): Promise<void> =>
      invoke('github:dispatchWorkflow', host, owner, repo, workflowId, ref, inputs),
    setWorkflowEnabled: (host: string, owner: string, repo: string, workflowId: number, enabled: boolean): Promise<void> =>
      invoke('github:setWorkflowEnabled', host, owner, repo, workflowId, enabled),
    checkWorkflowFile: (text: string): Promise<WorkflowCheck> => invoke('github:checkWorkflowFile', text),
    getActionVersions: (host: string, action: string): Promise<ActionVersions> => invoke('github:getActionVersions', host, action),
    pullRequestsForCommit: (host: string, owner: string, repo: string, sha: string): Promise<PullRequest[]> =>
      invoke('github:pullRequestsForCommit', host, owner, repo, sha),
    getPullRequest: (host: string, owner: string, repo: string, number: number): Promise<PullRequest> =>
      invoke('github:getPullRequest', host, owner, repo, number),
    getBranchRules: (host: string, owner: string, repo: string, branch: string): Promise<BranchRules> =>
      invoke('github:getBranchRules', host, owner, repo, branch),
    getPullRequestStatus: (host: string, owner: string, repo: string, number: number): Promise<PullRequestStatus> =>
      invoke('github:getPullRequestStatus', host, owner, repo, number),
    createPullRequest: (
      host: string,
      owner: string,
      repo: string,
      input: CreatePullRequestInput
    ): Promise<PullRequest> => invoke('github:createPullRequest', host, owner, repo, input),
    listPullRequestFiles: (host: string, owner: string, repo: string, number: number): Promise<PullRequestFile[]> =>
      invoke('github:listPullRequestFiles', host, owner, repo, number),
    listPullRequestComments: (
      host: string,
      owner: string,
      repo: string,
      number: number
    ): Promise<PullRequestComment[]> =>
      invoke('github:listPullRequestComments', host, owner, repo, number),
    addPullRequestComment: (host: string, owner: string, repo: string, number: number, body: string): Promise<PullRequestComment> =>
      invoke('github:addPullRequestComment', host, owner, repo, number, body),
    mergePullRequest: (
      host: string,
      owner: string,
      repo: string,
      number: number,
      method: MergeMethod,
      title?: string,
      message?: string,
      sha?: string
    ): Promise<void> =>
      invoke('github:mergePullRequest', host, owner, repo, number, method, title, message, sha),
    setPullRequestState: (
      host: string,
      owner: string,
      repo: string,
      number: number,
      state: 'open' | 'closed'
    ): Promise<void> => invoke('github:setPullRequestState', host, owner, repo, number, state),
    addPullRequestReviewComment: (
      host: string,
      owner: string,
      repo: string,
      number: number,
      body: string,
      commitId: string,
      path: string,
      line: number
    ): Promise<PullRequestComment> =>
      invoke('github:addPullRequestReviewComment', host, owner, repo, number, body, commitId, path, line),
    submitPullRequestReview: (
      host: string,
      owner: string,
      repo: string,
      number: number,
      event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
      body: string,
      commitId: string,
      comments: { path: string; body: string; line: number }[] = []
    ): Promise<void> =>
      invoke('github:submitPullRequestReview', host, owner, repo, number, event, body, commitId, comments)
  },
  repoOrganize: {
    plan: (rootPath: string): Promise<ReorganizePlan> => invoke('repoOrganize:plan', rootPath),
    apply: (rootPath: string, confirmedMoves: RepoMove[]): Promise<ReorganizeResult> =>
      invoke('repoOrganize:apply', rootPath, confirmedMoves),
    onProgress: (callback: (progress: RepoMoveProgress) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, progress: RepoMoveProgress): void => {
        callback(progress)
      }
      ipcRenderer.on('repoOrganize:progress', listener)
      return () => {
        ipcRenderer.removeListener('repoOrganize:progress', listener)
      }
    }
  },
  recentRepos: {
    list: (): Promise<RecentReposData> => invoke('recentRepos:list'),
    add: (path: string): Promise<RecentReposData> => invoke('recentRepos:add', path),
    addMany: (paths: string[]): Promise<RecentReposData> => invoke('recentRepos:addMany', paths),
    remove: (path: string): Promise<RecentReposData> => invoke('recentRepos:remove', path),

    createGroup: (name: string): Promise<RecentReposData> =>
      invoke('recentRepos:createGroup', name),
    renameGroup: (id: string, name: string): Promise<RecentReposData> =>
      invoke('recentRepos:renameGroup', id, name),
    deleteGroup: (id: string): Promise<RecentReposData> =>
      invoke('recentRepos:deleteGroup', id),
    setRepoGroup: (path: string, groupId: string | null): Promise<RecentReposData> =>
      invoke('recentRepos:setRepoGroup', path, groupId),
    setGroupCollapsed: (id: string, collapsed: boolean): Promise<RecentReposData> =>
      invoke('recentRepos:setGroupCollapsed', id, collapsed)
  },
  identity: {
    getOverview: (cwd: string | null): Promise<IdentityOverview> => invoke('identity:getOverview', cwd),
    setGlobal: (values: { name: string; email: string }): Promise<IdentityOverview> => invoke('identity:setGlobal', values),
    saveProfiles: (profiles: IdentityProfile[]): Promise<IdentityOverview> => invoke('identity:saveProfiles', profiles),
    applyProfile: (cwd: string, profileId: string): Promise<RepoIdentity> => invoke('identity:applyProfile', cwd, profileId),
    githubSuggestion: (host: string): Promise<GithubIdentitySuggestion> => invoke('identity:githubSuggestion', host)
  },
  aiLog: {
    list: (): Promise<AiActionEntry[]> => invoke('aiLog:list'),
    record: (entry: NewAiActionEntry): Promise<AiActionEntry | null> => invoke('aiLog:record', entry),
    clear: (): Promise<void> => invoke('aiLog:clear')
  },
  diagnostics: {
    run: (cwd: string | null): Promise<DiagnosticCheck[]> => invoke('diagnostics:run', cwd),
    fix: (id: DiagnosticFixId, cwd: string | null): Promise<DiagnosticCheck[]> => invoke('diagnostics:fix', id, cwd)
  },
  settings: {
    get: (): Promise<AppSettings> => invoke('settings:get'),
    setLastRepositoryPath: (path: string | null): Promise<void> =>
      invoke('settings:setLastRepositoryPath', path),
    setAppSettings: (partial: Partial<AppSettings>): Promise<AppSettings> =>
      invoke('settings:setAppSettings', partial),
    getSystemLocale: (): Promise<Locale> => invoke('settings:getSystemLocale')
  },
  ai: {
    getSettings: (): Promise<AiSettings> => invoke('ai:getSettings'),
    setSettings: (settings: AiSettings): Promise<void> => invoke('ai:setSettings', settings),
    sendChatRequest: (
      config: ResolvedAiConfig,
      apiKey: string,
      messages: ChatMessage[],
      tools?: ToolDefinition[],
      requestId?: string
    ): Promise<ChatResponse> => invoke('ai:sendChatRequest', config, apiKey, messages, tools, requestId),
    listModels: (config: ResolvedAiConfig, apiKey: string): Promise<string[]> =>
      invoke('ai:listModels', config, apiKey),
    abortChatRequest: (requestId: string): Promise<void> => invoke('ai:abortChatRequest', requestId),
    detectHarnesses: (): Promise<DetectedHarness[]> => invoke('ai:detectHarnesses'),
    sendToolAwareChatRequest: (
      config: ResolvedAiConfig,
      apiKey: string,
      messages: ChatMessage[],
      tools?: ToolDefinition[],
      requestId?: string
    ): Promise<ChatRequestOutcome> =>
      invoke('ai:sendToolAwareChatRequest', config, apiKey, messages, tools, requestId)
  }
})

contextBridge.exposeInMainWorld('api', createApi(withoutPrefix(ipcRenderer.invoke)))
// The same calls, made by the assistant's tools: the backend holds them to the user's rules.
contextBridge.exposeInMainWorld('assistantApi', createApi(withoutPrefix(ipcRenderer.invokeAsAssistant)))
