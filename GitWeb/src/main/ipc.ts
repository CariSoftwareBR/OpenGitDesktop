import { ipcMain, app, BrowserWindow, Notification, type WebContents, type WebFrameMain } from 'electron'
import {
  abortOperation,
  getOperationInProgress,
  continueOperation,
  getConflictSides,
  resolveConflictWithSide,
  getConflictDiff3,
  applyPatch,
  applyStash,
  addUpstreamRemote,
  fetchUpstream,
  getUpstreamStatus,
  syncWithUpstream,
  cancelClone,
  cloneRepository,
  commit,
  commitAmend,
  readCommitTarget,
  createBranch,
  checkoutRemoteBranch,
  deleteBranch,
  deleteIntegratedBranches,
  deleteRemoteBranch,
  forcePushBranch,
  getRemoteBranches,
  renameBranch,
  getStashPatch,
  revertCommit,
  discardFiles,
  dropStash,
  fetchDryRun,
  fetchRemote,
  getBranchDiff,
  getBranches,
  listWorktrees,
  pruneWorktrees,
  getBranchIntegration,
  getBranchDeleteCheck,
  deleteCheckedBranch,
  getCommitDetails,
  getCommitDiff,
  getCommitFiles,
  getCommitPatch,
  getDiff,
  getGitIdentity,
  getLog,
  getRemoteUrl,
  getRepoUpdateStatus,
  getStagedDiffAll,
  listRepoFiles,
  readFileForAgent,
  realRepoRelativePath,
  getStatus,
  getUnstagedDiffAll,
  initRepository,
  isGitRepository,
  listStashes,
  mergeBranch,
  popStash,
  pull,
  pushBranch,
  pushStash,
  readRepoFile,
  resetSoftHead,
  stageFiles,
  switchBranch,
  unstageFiles,
  updateToDefaultBranch,
  writeRepoFile,
  addToGitIgnore,
  stopTracking,
  resolveCaseCollision,
  locateFileInHistory,
  isCommitPublished,
  undoUnpublishedCommit,
  isPathIgnored,
  resolveRepoPath,
  getGraphLog,
  getLogWithStats,
  searchHistory,
  getCommitFileStats,
  getCommitRange,
  getRefsContaining,
  getFileBlame,
  getFileTimeline,
  listTags,
  createTag,
  pushTag,
  getLatestTag,
  getLocalRebaseInfo,
  runLocalRebase,
  getWorkingTreeStats,
  getBranchOverview,
  getRepoChurn
} from './gitProcess'
import { openPath, pathExists, showItemInFolder } from './shell'
import { saveSecret, getSecret, deleteSecret } from './credentials'
import { startDeviceFlow, pollDeviceFlow, cancelDeviceFlow, getOAuthAppInfo } from './githubDeviceFlow'
import * as githubApi from './githubApi'
import { reposNeedingFetch } from './remoteTips'
import { checkWorkflowFile } from './workflowFile'
import { isAppOrigin } from './security'
import type {
  CreateIssueInput,
  CreatePullRequestInput,
  ForkInput,
  IssueCloseReason,
  IssueFilters,
  IssueState,
  MergeMethod,
  PublishRepositoryInput,
  PullRequestState,
  RepositoryRole,
  RepositorySearchSort,
  WorkflowRunFilter
} from '../shared/github'
import { openDirectoryDialog } from './dialogs'
import {
  addRecentRepositories,
  addRecentRepository,
  createRepoGroup,
  deleteRepoGroup,
  listRecentRepositories,
  removeRecentRepository,
  renameRepoGroup,
  setRepoGroup,
  setRepoGroupCollapsed
} from './recentRepositories'
import { scanForRepositories } from './repoScan'
import { createBaseFolder, inspectBaseFolder, suggestBaseFolder } from './baseFolder'
import { planReorganization, reorganizeRepositories } from './repoOrganize'
import type { RepoMove } from '../shared/repoOrganize'
import { assertNoBlockedSensitive, scanHistory, scanSensitive, type SensitiveScanScope } from './sensitiveScan'
import { createInitialCommit, publishRepository } from './publishRepository'
import { assertAgentMayRead, redactForAi } from './aiRedaction'
import { sensitiveFileKind } from '../shared/sensitiveFiles'
import { getAiSettings, getSettings, setAiSettings, setAppSettings, setLastRepositoryPath } from './settings'
import { applyLanguagePreference, systemLocale } from './language'
import { sendChatRequest, sendToolAwareChatRequest, listModels, abortChatRequest } from './aiProxy'
import { detectHarnesses } from './harness'
import type { AiSettings, ResolvedAiConfig } from '../shared/ai'
import type { AiRequestOptions, ChatMessage, ToolDefinition } from '../shared/aiChat'
import type { CommitTarget, ConflictSide, RebaseStep } from '../shared/git'
import { withProjectCoAuthor, type AppSettings } from '../shared/settings'
import { checkForUpdates, getUpdateStatus, quitAndInstall } from './updater'
import { applyProfileToRepo, getIdentityOverview, saveIdentityProfiles, setGlobalIdentity, setIdentityKeepingProfiles } from './gitIdentity'
import { clearAiActions, listAiActions, recordAiAction } from './aiActionLog'
import { applyDiagnosticFix, runDiagnostics } from './diagnostics'
import type { IdentityProfile } from '../shared/identity'
import type { NewAiActionEntry } from '../shared/aiActionLog'
import type { DiagnosticFixId } from '../shared/diagnostics'

// Secrets the renderer may still read back: AI provider keys, which the
// settings form shows so the user can edit them. Deliberately a prefix
// allowlist and not a free-form key — `GitWeb/GitHub/<host>` must stay
// unreachable from the renderer, otherwise moving the access token into main
// would buy nothing.
const RENDERER_SECRET_PREFIX = 'GitWeb/AI/'

function assertRendererSecretKey(key: string): void {
  if (!key.startsWith(RENDERER_SECRET_PREFIX)) {
    throw new Error(`Chave de segredo não permitida: "${key}".`)
  }
}

function isTrustedFrame(frame: WebFrameMain | null): boolean {
  return frame !== null && isAppOrigin(frame.url)
}

/**
 * Wrapper around ipcMain.handle that refuses calls from any frame that is not
 * our own UI. Every channel below goes through it — a handler registered
 * directly on ipcMain would silently skip the check.
 */
function handle(channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error(`IPC "${channel}" recusado: origem não confiável.`)
    }
    return listener(event, ...args)
  })
}

// Held until dismissed: Electron drops the click handler of a notification that gets garbage collected.
const liveNotifications = new Set<Notification>()

/** Lives here because the session's permission handler refuses the renderer's own Notification API. */
function showDesktopNotification(sender: WebContents, title: string, body: string): void {
  if (!Notification.isSupported()) return
  const notification = new Notification({ title, body })
  liveNotifications.add(notification)
  notification.on('close', () => liveNotifications.delete(notification))
  notification.on('failed', (_event, error) => {
    liveNotifications.delete(notification)
    console.error('Desktop notification failed:', error)
  })
  notification.on('click', () => {
    liveNotifications.delete(notification)
    if (sender.isDestroyed()) return
    const window = BrowserWindow.fromWebContents(sender)
    if (window?.isMinimized()) window.restore()
    window?.show()
    window?.focus()
    sender.send('app:notification-clicked')
  })
  notification.show()
}

export function registerIpcHandlers(): void {
  handle('app:showNotification', (event, title: string, body: string) => showDesktopNotification(event.sender, title, body))
  handle('app:getVersion', () => app.getVersion())
  handle('app:getUpdateStatus', () => getUpdateStatus())
  handle('app:checkForUpdates', () => checkForUpdates())
  handle('app:quitAndInstall', () => {
    quitAndInstall()
  })
  // Snapshot of a region of the caller's own page (CSS px), for visual
  // effects like the chat's "turn to dust" on clear. Returns a PNG data URL.
  handle('app:capturePage', async (event, rect: { x: number; y: number; width: number; height: number }) => {
    const zoom = event.sender.getZoomFactor()
    const image = await event.sender.capturePage({
      x: Math.round(rect.x * zoom),
      y: Math.round(rect.y * zoom),
      width: Math.max(1, Math.round(rect.width * zoom)),
      height: Math.max(1, Math.round(rect.height * zoom))
    })
    return image.toDataURL()
  })

  handle('git:isRepository', (_e, cwd: string) => isGitRepository(cwd))
  handle('git:scanForRepositories', (_e, rootPath: string) => scanForRepositories(rootPath))
  handle('git:init', (_e, cwd: string) => initRepository(cwd))
  handle('git:initialCommit', (_e, cwd: string) => createInitialCommit(cwd))
  // Uses the event so progress goes only to the frame that asked for the clone.
  handle('git:clone', (event, url: string, destination: string) =>
    cloneRepository(url, destination, (progress) => {
      if (!event.sender.isDestroyed()) event.sender.send('git:clone-progress', progress)
    })
  )
  handle('git:cancelClone', (_e, destination: string) => cancelClone(destination))
  handle('git:addUpstreamRemote', (_e, cwd: string, url: string, branch?: string) => addUpstreamRemote(cwd, url, branch))
  handle('git:upstreamStatus', (_e, cwd: string) => getUpstreamStatus(cwd))
  handle('git:fetchUpstream', (_e, cwd: string) => fetchUpstream(cwd))
  handle('git:syncWithUpstream', (_e, cwd: string) => syncWithUpstream(cwd))
  handle('git:status', (_e, cwd: string) => getStatus(cwd))
  handle('git:stage', (_e, paths: string[], cwd: string) => stageFiles(paths, cwd))
  handle('git:unstage', (_e, paths: string[], cwd: string) => unstageFiles(paths, cwd))
  handle('git:discard', async (_e, paths: string[], cwd: string) => {
    const status = await getStatus(cwd)
    const statusByPath = new Map(status.entries.map((entry) => [entry.path, entry]))
    return discardFiles(paths, cwd, statusByPath)
  })
  handle('git:diff', (_e, path: string, cwd: string, staged: boolean) => getDiff(path, cwd, staged))
  handle('git:diffStagedAll', (_e, cwd: string) => getStagedDiffAll(cwd))
  handle('git:diffUnstagedAll', (_e, cwd: string) => getUnstagedDiffAll(cwd))
  handle('git:branchDiff', (_e, cwd: string, base: string, head: string) => getBranchDiff(cwd, base, head))
  // Applied here rather than in the renderer so every commit path — the
  // Changes view and the AI agent alike — honors the setting. A merge being
  // concluded (empty summary) keeps git's prepared message untouched.
  handle('git:commit', async (_e, summary: string, description: string, cwd: string, expected?: CommitTarget) => {
    const credit = summary.trim() && (await getSettings()).coAuthorProject
    // Run by commit on exactly what it is about to record (an approved card's
    // private index, before its files are staged).
    const guard = (indexEnv: Record<string, string>): Promise<void> => assertNoBlockedSensitive(cwd, indexEnv)
    return commit(summary, credit ? withProjectCoAuthor(description) : description, cwd, expected, guard)
  })
  handle('git:commitTarget', (_e, cwd: string, paths: string[]) => readCommitTarget(cwd, paths))
  handle('git:applyPatch', (_e, cwd: string, patch: string, cached: boolean, reverse: boolean) =>
    applyPatch(cwd, patch, { cached, reverse })
  )
  handle('git:resetSoftHead', (_e, cwd: string) => resetSoftHead(cwd))
  // Amending rewrites the message whenever a summary or a description is given
  // (see commitAmend), which would drop the project credit; --no-edit keeps the
  // message, trailer included, so it needs nothing.
  handle('git:commitAmend', async (_e, cwd: string, summary?: string, description?: string) => {
    await assertNoBlockedSensitive(cwd)
    const rewrites = Boolean(summary?.trim() || description?.trim())
    const credit = rewrites && (await getSettings()).coAuthorProject
    return commitAmend(cwd, summary, credit ? withProjectCoAuthor(description ?? '') : description)
  })
  handle('git:scanSensitiveHistory', (_e, cwd: string) => scanHistory(cwd))
  handle('git:scanSensitive', (_e, cwd: string, scope: SensitiveScanScope) =>
    scanSensitive(cwd, scope === 'all' ? 'all' : 'staged')
  )
  handle('git:branches', (_e, cwd: string) => getBranches(cwd))
  handle('git:worktrees', (_e, cwd: string) => listWorktrees(cwd))
  handle('git:pruneWorktrees', (_e, cwd: string) => pruneWorktrees(cwd))
  handle('git:createBranch', (_e, name: string, cwd: string, checkout: boolean, from?: string) =>
    createBranch(name, cwd, checkout, from)
  )
  handle('git:switchBranch', (_e, name: string, cwd: string) => switchBranch(name, cwd))
  handle('git:remoteBranches', (_e, cwd: string) => getRemoteBranches(cwd))
  handle('git:branchIntegration', (_e, cwd: string, base?: string) => getBranchIntegration(cwd, base))
  handle('git:deleteIntegratedBranches', (_e, cwd: string, names: string[], base?: string) =>
    deleteIntegratedBranches(cwd, names, base)
  )
  handle('git:checkoutRemoteBranch', (_e, remoteBranch: string, cwd: string) => checkoutRemoteBranch(remoteBranch, cwd))
  handle('git:deleteBranch', (_e, name: string, cwd: string, force: boolean) => deleteBranch(name, cwd, force))
  handle('git:branchDeleteCheck', (_e, cwd: string, name: string) => getBranchDeleteCheck(cwd, name))
  handle('git:deleteCheckedBranch', (_e, cwd: string, name: string, expectedTip: string) =>
    deleteCheckedBranch(cwd, name, expectedTip)
  )
  handle('git:renameBranch', (_e, oldName: string, newName: string, cwd: string) => renameBranch(oldName, newName, cwd))
  handle('git:deleteRemoteBranch', (_e, name: string, cwd: string, expectedTip?: string) => deleteRemoteBranch(name, cwd, expectedTip))
  handle('git:log', (_e, cwd: string, limit?: number, path?: string) => getLog(cwd, limit, path))
  handle('git:commitFiles', (_e, hash: string, cwd: string) => getCommitFiles(hash, cwd))
  handle('git:commitDiff', (_e, hash: string, path: string, cwd: string) => getCommitDiff(hash, path, cwd))
  handle('git:commitDetails', (_e, cwd: string, ref: string) => getCommitDetails(cwd, ref))
  handle('git:commitPatch', (_e, cwd: string, ref: string) => getCommitPatch(cwd, ref))
  handle('git:graphLog', (_e, cwd: string, limit?: number, path?: string, allBranches?: boolean) =>
    getGraphLog(cwd, limit, path, allBranches)
  )
  handle('git:logWithStats', (_e, cwd: string, limit?: number) => getLogWithStats(cwd, limit))
  handle('git:searchHistory', (_e, cwd: string, query: string, limit?: number) => searchHistory(cwd, query, limit))
  handle('git:commitFileStats', (_e, cwd: string, ref: string) => getCommitFileStats(cwd, ref))
  handle('git:commitRange', (_e, cwd: string, head: string, base: string | null, limit?: number) =>
    getCommitRange(cwd, head, base, limit)
  )
  handle('git:refsContaining', (_e, cwd: string, ref: string) => getRefsContaining(cwd, ref))
  handle('git:fileBlame', (_e, cwd: string, path: string, rev?: string) => getFileBlame(cwd, path, rev))
  handle('git:fileTimeline', (_e, cwd: string, path: string, limit?: number) => getFileTimeline(cwd, path, limit))
  handle('git:listTags', (_e, cwd: string) => listTags(cwd))
  handle('git:createTag', (_e, cwd: string, name: string, ref?: string, message?: string) => createTag(cwd, name, ref, message))
  handle('git:pushTag', (_e, cwd: string, name: string) => pushTag(cwd, name))
  handle('git:latestTag', (_e, cwd: string, ref?: string, strict?: boolean) => getLatestTag(cwd, ref, strict))
  handle('git:localRebaseInfo', (_e, cwd: string) => getLocalRebaseInfo(cwd))
  handle('git:workingTreeStats', (_e, cwd: string) => getWorkingTreeStats(cwd))
  handle('git:branchOverview', (_e, cwd: string) => getBranchOverview(cwd))
  handle('git:repoChurn', (_e, cwd: string, sinceDays: number | null, limit?: number) => getRepoChurn(cwd, sinceDays, limit))
  handle('git:runLocalRebase', (_e, cwd: string, steps: RebaseStep[], expectedHead: string) =>
    runLocalRebase(cwd, steps, expectedHead)
  )

  handle('git:remoteUrl', (_e, cwd: string, remoteName?: string, strict?: boolean) => getRemoteUrl(cwd, remoteName, strict))

  handle('git:getIdentity', (_e, cwd: string) => getGitIdentity(cwd))
  // Also what the AI's set_git_identity uses: a global write must keep the
  // folder profiles' includeIf lines after [user] (see setIdentityKeepingProfiles).
  handle('git:setIdentity', (_e, cwd: string, scope: 'local' | 'global', values: { name?: string; email?: string }) =>
    setIdentityKeepingProfiles(cwd, scope, values)
  )

  handle('identity:getOverview', (_e, cwd: string | null) => getIdentityOverview(cwd))
  handle('identity:setGlobal', (_e, values: { name: string; email: string }) => setGlobalIdentity(values))
  handle('identity:saveProfiles', (_e, profiles: IdentityProfile[]) => saveIdentityProfiles(profiles))
  handle('identity:applyProfile', (_e, cwd: string, profileId: string) => applyProfileToRepo(cwd, profileId))
  handle('identity:githubSuggestion', (_e, host: string) => githubApi.getIdentitySuggestion(host))

  handle('aiLog:list', () => listAiActions())
  handle('aiLog:record', (_e, entry: NewAiActionEntry) => recordAiAction(entry))
  handle('aiLog:clear', () => clearAiActions())

  handle('diagnostics:run', (_e, cwd: string | null) => runDiagnostics(cwd))
  handle('diagnostics:fix', (_e, id: DiagnosticFixId, cwd: string | null) => applyDiagnosticFix(id, cwd))

  handle('git:listFiles', (_e, cwd: string, pattern?: string) => listRepoFiles(cwd, pattern))
  handle('git:readFileForAgent', async (_e, cwd: string, path: string) => {
    // The name the model gave and the file it really reads (a link or a Windows short name).
    const real = await realRepoRelativePath(cwd, path)
    await assertAgentMayRead(path, sensitiveFileKind(path) !== null || sensitiveFileKind(real) !== null)
    return readFileForAgent(cwd, path)
  })

  handle('git:fetch', (_e, cwd: string) => fetchRemote(cwd))
  handle('git:fetchDryRun', (_e, cwd: string) => fetchDryRun(cwd))
  handle('git:pull', (_e, cwd: string) => pull(cwd))
  handle('git:push', (_e, cwd: string, branch: string, setUpstream: boolean) =>
    pushBranch(cwd, branch, setUpstream)
  )
  handle('git:forcePush', (_e, cwd: string) => forcePushBranch(cwd))

  handle('git:repoUpdateStatus', (_e, cwd: string, options?: { fetch?: boolean }) =>
    getRepoUpdateStatus(cwd, options)
  )
  handle('git:reposNeedingFetch', (_e, paths: string[]) => reposNeedingFetch(paths))
  handle('git:updateToDefaultBranch', (_e, cwd: string) => updateToDefaultBranch(cwd))

  handle('git:merge', (_e, branchName: string, cwd: string) => mergeBranch(branchName, cwd))
  handle('git:revertCommit', (_e, hash: string, cwd: string) => revertCommit(hash, cwd))
  handle('git:abortOperation', (_e, cwd: string) => abortOperation(cwd))
  handle('git:operationInProgress', (_e, cwd: string) => getOperationInProgress(cwd))
  handle('git:continueOperation', (_e, cwd: string, skip?: boolean) => continueOperation(cwd, skip))
  handle('git:conflictSides', (_e, cwd: string, path: string) => getConflictSides(cwd, path))
  handle('git:resolveConflictWithSide', (_e, cwd: string, path: string, side: ConflictSide) =>
    resolveConflictWithSide(cwd, path, side)
  )
  handle('git:conflictDiff3', (_e, cwd: string, path: string) => getConflictDiff3(cwd, path))

  handle('git:stashList', (_e, cwd: string) => listStashes(cwd))
  handle('git:stashPush', (_e, cwd: string, message: string) => pushStash(cwd, message))
  handle('git:stashPatch', (_e, cwd: string, ref: string) => getStashPatch(cwd, ref))
  handle('git:stashApply', (_e, cwd: string, ref: string, hash?: string) => applyStash(cwd, ref, hash))
  handle('git:stashPop', (_e, cwd: string, ref: string, hash?: string) => popStash(cwd, ref, hash))
  handle('git:stashDrop', (_e, cwd: string, ref: string, hash?: string) => dropStash(cwd, ref, hash))

  handle('fs:readRepoFile', (_e, cwd: string, path: string) => readRepoFile(cwd, path))
  handle('fs:writeRepoFile', (_e, cwd: string, path: string, content: string) =>
    writeRepoFile(cwd, path, content)
  )
  handle('fs:resolveRepoPath', (_e, cwd: string, path: string) => resolveRepoPath(cwd, path))
  handle('fs:pathExists', (_e, fullPath: string) => pathExists(fullPath))
  handle('baseFolder:suggest', () => suggestBaseFolder())
  handle('baseFolder:inspect', (_e, path: string) => inspectBaseFolder(path))
  handle('baseFolder:create', (_e, path: string) => createBaseFolder(path))

  handle('git:addToGitIgnore', (_e, cwd: string, patterns: string[]) => addToGitIgnore(cwd, patterns))
  handle('git:stopTracking', (_e, cwd: string, paths: string[]) => stopTracking(cwd, paths))
  handle('git:resolveCaseCollision', (_e, cwd: string, keepPath: string, source: string) =>
    resolveCaseCollision(cwd, keepPath, source)
  )
  handle('git:locateFileInHistory', (_e, cwd: string, path: string) => locateFileInHistory(cwd, path))
  handle('git:isPathIgnored', (_e, cwd: string, path: string) => isPathIgnored(cwd, path))
  handle('git:isCommitPublished', (_e, cwd: string, ref?: string) => isCommitPublished(cwd, ref))
  handle('git:undoUnpublishedCommit', (_e, cwd: string, expectedHash: string) =>
    undoUnpublishedCommit(cwd, expectedHash)
  )

  handle('shell:showItemInFolder', (_e, cwd: string, relativePath: string) =>
    showItemInFolder(cwd, relativePath)
  )
  handle('shell:openPath', (_e, cwd: string, relativePath: string) => openPath(cwd, relativePath))

  handle('dialog:openDirectory', (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return openDirectoryDialog(window)
  })

  handle('secrets:save', (_e, key: string, value: string) => {
    assertRendererSecretKey(key)
    return saveSecret(key, value)
  })
  handle('secrets:get', (_e, key: string) => {
    assertRendererSecretKey(key)
    return getSecret(key)
  })
  handle('secrets:delete', (_e, key: string) => {
    assertRendererSecretKey(key)
    return deleteSecret(key)
  })

  // GitHub: the renderer names a host and gets back mapped objects. No channel
  // here accepts or returns an access token, except `github:loginWithPat`,
  // which is write-only (the user typed it, main stores it, it never comes
  // back out).
  handle('github:getOAuthAppInfo', () => getOAuthAppInfo())
  handle('github:deviceFlowStart', (_e, host: string) => startDeviceFlow(host))
  handle('github:deviceFlowPoll', (_e, flowId: string) => pollDeviceFlow(flowId))
  handle('github:deviceFlowCancel', (_e, flowId: string) => cancelDeviceFlow(flowId))

  handle('github:getSession', (_e, host: string) => githubApi.getSession(host))
  handle('github:loginWithPat', (_e, host: string, token: string) => githubApi.saveToken(host, token))
  handle('github:logout', (_e, host: string) => githubApi.logout(host))

  handle('github:listUserRepos', (_e, host: string) => githubApi.listUserRepos(host))
  handle('github:listRepositoryOwners', (_e, host: string) => githubApi.listRepositoryOwners(host))
  handle('github:getForkSource', (_e, host: string, owner: string, repo: string) => githubApi.getForkSource(host, owner, repo))
  handle('github:forkRepository', (_e, host: string, owner: string, repo: string, input: ForkInput) =>
    githubApi.forkRepository(host, owner, repo, input)
  )
  handle('github:publishRepository', (_e, cwd: string, input: PublishRepositoryInput) => publishRepository(cwd, input))
  handle('github:listUserReposWithToken', (_e, host: string, token: string) =>
    githubApi.listUserReposWithToken(host, token)
  )

  handle('github:getRepositoryCollaborators', (_e, host: string, owner: string, repo: string) =>
    githubApi.getRepositoryCollaborators(host, owner, repo)
  )
  handle('github:getReceivedInvitations', (_e, host: string) => githubApi.getReceivedInvitations(host))
  handle('github:acceptInvitation', (_e, host: string, invitationId: number) => githubApi.acceptInvitation(host, invitationId))
  handle('github:declineInvitation', (_e, host: string, invitationId: number) => githubApi.declineInvitation(host, invitationId))
  handle('github:getNotifications', (_e, host: string) => githubApi.getNotifications(host))
  handle('github:markNotificationRead', (_e, host: string, threadId: string) => githubApi.markNotificationRead(host, threadId))
  handle('github:markAllNotificationsRead', (_e, host: string, lastReadAt: string) => githubApi.markAllNotificationsRead(host, lastReadAt))
  handle('github:getRecentStars', (_e, host: string) => githubApi.getRecentStars(host))
  handle('github:searchUsers', (_e, host: string, query: string) => githubApi.searchUsers(host, query))
  handle('github:getUser', (_e, host: string, login: string) => githubApi.getUser(host, login))
  handle('github:searchRepositories', (_e, host: string, query: string, sort: RepositorySearchSort, limit: number) =>
    githubApi.searchRepositories(host, query, sort, limit)
  )
  handle('github:addCollaborator', (_e, host: string, owner: string, repo: string, username: string, role?: RepositoryRole) =>
    githubApi.addCollaborator(host, owner, repo, username, role)
  )
  handle('github:removeCollaborator', (_e, host: string, owner: string, repo: string, username: string) =>
    githubApi.removeCollaborator(host, owner, repo, username)
  )
  handle('github:cancelRepositoryInvitation', (_e, host: string, owner: string, repo: string, invitationId: number) =>
    githubApi.cancelRepositoryInvitation(host, owner, repo, invitationId)
  )

  handle('github:listPullRequests', (_e, host: string, owner: string, repo: string, state: PullRequestState, headBranch?: string) =>
    githubApi.listPullRequests(host, owner, repo, state, headBranch)
  )
  handle(
    'github:searchPullRequests',
    (_e, host: string, owner: string, repo: string, terms: string[], author?: string, state?: PullRequestState) =>
      githubApi.searchPullRequests(host, owner, repo, terms, author, state)
  )
  handle('github:listIssues', (_e, host: string, owner: string, repo: string, filters: IssueFilters) =>
    githubApi.listIssues(host, owner, repo, filters)
  )
  handle('github:getIssue', (_e, host: string, owner: string, repo: string, number: number, lastComments?: number) =>
    githubApi.getIssue(host, owner, repo, number, lastComments)
  )
  handle('github:createIssue', (_e, host: string, owner: string, repo: string, input: CreateIssueInput) =>
    githubApi.createIssue(host, owner, repo, input)
  )
  handle(
    'github:setIssueState',
    (_e, host: string, owner: string, repo: string, number: number, state: IssueState, reason?: IssueCloseReason) =>
      githubApi.setIssueState(host, owner, repo, number, state, reason)
  )
  handle('github:getCiFailures', (_e, host: string, owner: string, repo: string, ref: string) => githubApi.getCiFailures(host, owner, repo, ref))
  handle('github:listWorkflowRuns', (_e, host: string, owner: string, repo: string, filter: WorkflowRunFilter, branch: string | null, page: number) =>
    githubApi.listWorkflowRuns(host, owner, repo, filter, branch, page)
  )
  handle('github:getWorkflowRun', (_e, host: string, owner: string, repo: string, runId: number) => githubApi.getWorkflowRun(host, owner, repo, runId))
  handle('github:listWorkflowJobs', (_e, host: string, owner: string, repo: string, runId: number) => githubApi.listWorkflowJobs(host, owner, repo, runId))
  handle('github:getJobLog', (_e, host: string, owner: string, repo: string, jobId: number) => githubApi.getJobLog(host, owner, repo, jobId))
  handle('github:rerunWorkflowRun', (_e, host: string, owner: string, repo: string, runId: number, onlyFailed: boolean) =>
    githubApi.rerunWorkflowRun(host, owner, repo, runId, onlyFailed)
  )
  handle('github:cancelWorkflowRun', (_e, host: string, owner: string, repo: string, runId: number) => githubApi.cancelWorkflowRun(host, owner, repo, runId))
  handle('github:listWorkflows', (_e, host: string, owner: string, repo: string) => githubApi.listWorkflows(host, owner, repo))
  handle('github:getWorkflowDispatch', (_e, host: string, owner: string, repo: string, path: string, ref: string) =>
    githubApi.getWorkflowDispatch(host, owner, repo, path, ref)
  )
  handle('github:dispatchWorkflow', (_e, host: string, owner: string, repo: string, workflowId: number, ref: string, inputs: Record<string, string>) =>
    githubApi.dispatchWorkflow(host, owner, repo, workflowId, ref, inputs)
  )
  handle('github:setWorkflowEnabled', (_e, host: string, owner: string, repo: string, workflowId: number, enabled: boolean) =>
    githubApi.setWorkflowEnabled(host, owner, repo, workflowId, enabled)
  )
  handle('github:checkWorkflowFile', (_e, text: string) => checkWorkflowFile(text))
  handle('github:getActionVersions', (_e, host: string, action: string) => githubApi.getActionVersions(host, action))
  handle('github:pullRequestsForCommit', (_e, host: string, owner: string, repo: string, sha: string) =>
    githubApi.pullRequestsForCommit(host, owner, repo, sha)
  )
  handle('github:getPullRequest', (_e, host: string, owner: string, repo: string, number: number) =>
    githubApi.getPullRequest(host, owner, repo, number)
  )
  handle('github:getBranchRules', (_e, host: string, owner: string, repo: string, branch: string) =>
    githubApi.getBranchRules(host, owner, repo, branch)
  )
  handle('github:getPullRequestStatus', (_e, host: string, owner: string, repo: string, number: number) =>
    githubApi.getPullRequestStatus(host, owner, repo, number)
  )
  handle('github:createPullRequest', (_e, host: string, owner: string, repo: string, input: CreatePullRequestInput) =>
    githubApi.createPullRequest(host, owner, repo, input)
  )
  handle('github:listPullRequestFiles', (_e, host: string, owner: string, repo: string, number: number) =>
    githubApi.listPullRequestFiles(host, owner, repo, number)
  )
  handle('github:listPullRequestComments', (_e, host: string, owner: string, repo: string, number: number) =>
    githubApi.listPullRequestComments(host, owner, repo, number)
  )
  handle('github:addPullRequestComment', (_e, host: string, owner: string, repo: string, number: number, body: string) =>
    githubApi.addPullRequestComment(host, owner, repo, number, body)
  )
  handle(
    'github:mergePullRequest',
    (_e, host: string, owner: string, repo: string, number: number, method: MergeMethod, title?: string, message?: string, sha?: string) =>
      githubApi.mergePullRequest(host, owner, repo, number, method, title, message, sha)
  )
  handle('github:setPullRequestState', (_e, host: string, owner: string, repo: string, number: number, state: 'open' | 'closed') =>
    githubApi.setPullRequestState(host, owner, repo, number, state)
  )
  handle(
    'github:addPullRequestReviewComment',
    (
      _e,
      host: string,
      owner: string,
      repo: string,
      number: number,
      body: string,
      commitId: string,
      path: string,
      line: number
    ) => githubApi.addPullRequestReviewComment(host, owner, repo, number, body, commitId, path, line)
  )
  handle(
    'github:submitPullRequestReview',
    (
      _e,
      host: string,
      owner: string,
      repo: string,
      number: number,
      event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
      body: string,
      commitId: string,
      comments: { path: string; body: string; line: number }[]
    ) => githubApi.submitPullRequestReview(host, owner, repo, number, event, body, commitId, comments)
  )

  handle('repoOrganize:plan', (_e, rootPath: string) => planReorganization(rootPath))
  // Like the clone, progress goes only to the frame that asked for the moves.
  handle('repoOrganize:apply', (event, rootPath: string, confirmedMoves: RepoMove[]) =>
    reorganizeRepositories(rootPath, confirmedMoves, (progress) => {
      if (!event.sender.isDestroyed()) event.sender.send('repoOrganize:progress', progress)
    })
  )
  handle('recentRepos:list', () => listRecentRepositories())
  handle('recentRepos:add', (_e, path: string) => addRecentRepository(path))
  handle('recentRepos:addMany', (_e, paths: string[]) => addRecentRepositories(paths))
  handle('recentRepos:remove', (_e, path: string) => removeRecentRepository(path))

  handle('recentRepos:createGroup', (_e, name: string) => createRepoGroup(name))
  handle('recentRepos:renameGroup', (_e, id: string, name: string) => renameRepoGroup(id, name))
  handle('recentRepos:deleteGroup', (_e, id: string) => deleteRepoGroup(id))
  handle('recentRepos:setRepoGroup', (_e, path: string, groupId: string | null) =>
    setRepoGroup(path, groupId)
  )
  handle('recentRepos:setGroupCollapsed', (_e, id: string, collapsed: boolean) =>
    setRepoGroupCollapsed(id, collapsed)
  )

  handle('settings:get', () => getSettings())
  handle('settings:setLastRepositoryPath', (_e, path: string | null) => setLastRepositoryPath(path))
  handle('settings:setAppSettings', async (_e, partial: Partial<AppSettings>) => {
    const next = await setAppSettings(partial)
    if (partial.language) applyLanguagePreference(next.language)
    return next
  })
  handle('settings:getSystemLocale', () => systemLocale())

  handle('ai:getSettings', () => getAiSettings())
  handle('ai:setSettings', (_e, settings: AiSettings) => setAiSettings(settings))

  // Run from the main process (Chromium net.fetch, no CORS) — a browser
  // fetch() from the renderer fails against local OpenAI-compatible servers
  // that don't answer CORS preflight requests correctly, which is common.
  handle(
    'ai:sendChatRequest',
    async (
      _e,
      config: ResolvedAiConfig,
      apiKey: string,
      messages: ChatMessage[],
      tools?: ToolDefinition[],
      requestId?: string,
      options?: AiRequestOptions
    ) =>
      // keepContent: flows whose answer is written back into the file
      // (conflict resolution, proposed fix) — a masked line would end up in it.
      // The redaction is handed over unresolved so the request is abortable while it runs.
      sendChatRequest(config, apiKey, options?.keepContent ? messages : redactForAi(messages), tools, requestId)
  )
  handle('ai:listModels', (_e, config: ResolvedAiConfig, apiKey: string) => listModels(config, apiKey))
  handle('ai:abortChatRequest', (_e, requestId: string) => abortChatRequest(requestId))
  handle('ai:detectHarnesses', () => detectHarnesses())

  // Structured outcome (never rejects) so the renderer can inspect the HTTP
  // status code and decide whether to retry with the textual tool-calling
  // fallback — see shared/aiChat.ts and aiStore.ts.
  handle(
    'ai:sendToolAwareChatRequest',
    async (_e, config: ResolvedAiConfig, apiKey: string, messages: ChatMessage[], tools?: ToolDefinition[], requestId?: string) =>
      sendToolAwareChatRequest(config, apiKey, redactForAi(messages), tools, requestId)
  )
}
