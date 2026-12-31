import { create } from 'zustand'
import {
  parseGitHubRemote,
  type GitHubUser,
  type PullRequest,
  type PullRequestComment,
  type PullRequestFile,
  type PullRequestState,
  type RemoteInfo
} from '../lib/github'
import { useRepoStore } from './repoStore'
import { useGithubAuthStore } from './githubAuthStore'
import { getT } from '../lib/i18n'

interface PullRequestDetail {
  pr: PullRequest
  files: PullRequestFile[]
  comments: PullRequestComment[]
  selectedFile: string | null
}

interface PullRequestStoreState {
  remote: RemoteInfo | null
  // No token here: main holds it. `user` non-null means "we have a working
  // session for remote.host" and is what gates every call below.
  user: GitHubUser | null
  stateFilter: PullRequestState
  pullRequests: PullRequest[]
  detail: PullRequestDetail | null
  /** Something is loading or being sent. */
  isBusy: boolean
  /** Something is being sent: a load that ends meanwhile must not free the buttons that would send it again. */
  isActing: boolean
  isMerging: boolean
  error: string | null
  successMessage: string | null
  /** The PR merged from this screen, for the follow-up actions (switch to base, delete branch). */
  lastMerged: { number: number; headRef: string; baseRef: string; headSha: string; fromFork: boolean } | null
  /** Comments being written, by pull request: the field is open on the ones that have an entry. */
  drafts: Partial<Record<number, string>>
  /** What was typed in a review or a line comment that was not published, offered again in the same place. */
  unsentReview: { number: number; body: string } | null
  unsentLineComment: { number: number; path: string; line: number; body: string } | null
  /** Title and description of the pull request being created. */
  newPullRequest: { title: string; body: string }

  detectRemote: () => Promise<void>
  /** After a publish: the open repository may have just got its remote. */
  detectNewRemote: () => Promise<void>
  /** Asks again, quietly, for a session that could not be read; does nothing for someone signed out. */
  retrySession: () => Promise<void>
  /**
   * The current branch changed (or the session just became available): show
   * that branch's open pull request, or nothing when it has none.
   */
  syncWithBranch: (branch: string | null) => Promise<void>
  loginWithToken: (token: string) => Promise<void>
  loginSuccess: (user: GitHubUser) => void
  logout: () => Promise<void>
  reset: () => void
  setStateFilter: (state: PullRequestState) => void
  refreshPullRequests: () => Promise<void>
  createPullRequest: (input: {
    title: string
    body: string
    head: string
    base: string
    draft: boolean
  }) => Promise<boolean>
  /** `known`: the PR as just read from GitHub, when the list may not have it (another filter) or be behind. */
  selectPullRequest: (number: number, known?: PullRequest) => Promise<void>
  clearPullRequestDetail: () => void
  selectPullRequestFile: (filename: string) => void
  /** `text` undefined closes the field. */
  setDraft: (number: number, text: string | undefined) => void
  setNewPullRequest: (text: Partial<PullRequestStoreState['newPullRequest']>) => void
  /** False when it was not published, so the caller keeps the text. */
  addComment: (body: string) => Promise<boolean>
  addLineComment: (path: string, line: number, body: string) => Promise<void>
  /** False when it was not published, so the caller keeps the text. */
  submitReview: (
    event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
    body: string,
    comments?: { path: string; body: string; line: number }[]
  ) => Promise<boolean>
  merge: (method: 'merge' | 'squash' | 'rebase', title?: string, message?: string) => Promise<void>
  setState: (state: 'open' | 'closed') => Promise<void>
  clearError: () => void
  clearSuccessMessage: () => void
  dismissLastMerged: () => void
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function ensurePullRequestStillOpen(remote: RemoteInfo, pr: PullRequest): Promise<PullRequest> {
  const fresh = await window.api.github.getPullRequest(remote.host, remote.owner, remote.repo, pr.number)
  if (fresh.state !== 'open') {
    const t = getT().stores
    throw new Error(t.prNoLongerOpen(fresh.number, fresh.state === 'closed' ? t.prStateClosed : fresh.state))
  }
  return fresh
}

let detectRemoteGeneration = 0
/** The saved session could not be read (no network yet), which is not being signed out. */
let sessionUnread = false
let syncBranchGeneration = 0
// Overlapping list loads (filter switch, branch sync, login): only the latest one lands.
let refreshPullRequestsSeq = 0

/**
 * Whether the PR's head branch lives outside this repository. No owner means
 * its repository was deleted: a branch of the same name here is not the PR's.
 */
export function isFromFork(pr: PullRequest, owner: string): boolean {
  return pr.headOwner?.toLowerCase() !== owner.toLowerCase()
}

/**
 * The open pull request whose head is `branch` in this repository. A PR from a
 * fork can carry the same branch name, so the head's owner has to match too
 * (when GitHub reported it).
 */
export function pullRequestForBranch(
  pullRequests: PullRequest[],
  branch: string | null | undefined,
  owner: string | null | undefined
): PullRequest | null {
  if (!branch) return null
  return (
    pullRequests.find(
      (pr) =>
        pr.state === 'open' &&
        !pr.merged &&
        pr.headRef === branch &&
        (!pr.headOwner || !owner || !isFromFork(pr, owner))
    ) ?? null
  )
}
let selectPullRequestGeneration = 0

/** Text written on the pull requests of a repository or account that is no longer on screen. */
const NOTHING_WRITTEN = { drafts: {}, unsentReview: null, unsentLineComment: null, newPullRequest: { title: '', body: '' } }

const ACTING = { isBusy: true, isActing: true }
const IDLE = { isBusy: false, isActing: false }

// The screen shows the files of the head it was opened with: commits pushed
// since would be approved or merged unseen. Loads them and lets the user look.
async function reloadMovedHead(
  get: () => PullRequestStoreState,
  set: (partial: Partial<PullRequestStoreState>) => void,
  fresh: PullRequest,
  message: string
): Promise<void> {
  const generation = detectRemoteGeneration
  await get().refreshPullRequests()
  if (generation !== detectRemoteGeneration) return
  if (get().detail?.pr.number === fresh.number) await get().selectPullRequest(fresh.number, fresh)
  if (generation === detectRemoteGeneration) set({ error: message })
}

// A failed review/merge/state change refreshes the list first and only then
// records the error: refreshPullRequests starts by clearing `error`, so setting
// it earlier would wipe it before anyone saw it. The open PR view is kept (with
// whatever the user typed) unless the PR is gone from the list or changed state.
// `generation`: the repository the action ran in; another one's screen gets none of this.
async function reportActionFailure(
  get: () => PullRequestStoreState,
  set: (partial: Partial<PullRequestStoreState>) => void,
  pr: PullRequest,
  err: unknown,
  generation: number
): Promise<void> {
  if (generation !== detectRemoteGeneration) return
  const message = describeError(err)
  await get().refreshPullRequests()
  if (generation !== detectRemoteGeneration) return
  const fresh = get().pullRequests.find((p) => p.number === pr.number)
  const stillValid = !!fresh && fresh.state === pr.state
  set({ error: message, detail: stillValid ? get().detail : detailWithout(get, pr.number) })
}

/** The detail on screen, or null when it is that pull request's: another one may have been opened meanwhile. */
function detailWithout(get: () => PullRequestStoreState, number: number): PullRequestDetail | null {
  const { detail } = get()
  return detail?.pr.number === number ? null : detail
}

export const usePullRequestStore = create<PullRequestStoreState>((set, get) => ({
  remote: null,
  user: null,
  stateFilter: 'open',
  pullRequests: [],
  detail: null,
  ...IDLE,
  isMerging: false,
  error: null,
  successMessage: null,
  lastMerged: null,
  ...NOTHING_WRITTEN,

  detectRemote: async () => {
    const generation = ++detectRemoteGeneration
    sessionUnread = false
    // The previous repository's PR detail and branch sync must not land on this one.
    selectPullRequestGeneration++
    syncBranchGeneration++
    const repoPath = useRepoStore.getState().currentRepoPath
    // Its loads were just invalidated, so none of them will clear isBusy.
    set({
      remote: null,
      user: null,
      pullRequests: [],
      detail: null,
      error: null,
      ...IDLE,
      isMerging: false,
      successMessage: null,
      lastMerged: null,
      ...NOTHING_WRITTEN
    })
    if (!repoPath) return

    try {
      const url = await window.api.git.remoteUrl(repoPath)
      if (generation !== detectRemoteGeneration) return
      if (!url) return
      const remote = parseGitHubRemote(url)
      if (!remote) return
      if (generation !== detectRemoteGeneration) return
      set({ remote })

      // null when there is no stored token or it no longer works — either way
      // the user stays logged out and can re-enter credentials.
      const user = await window.api.github.getSession(remote.host)
      if (generation !== detectRemoteGeneration) return
      if (user) {
        set({ user })
        await get().refreshPullRequests()
      }
    } catch (err) {
      if (generation !== detectRemoteGeneration) return
      sessionUnread = true
      set({ error: describeError(err) })
    }
  },

  detectNewRemote: async () => {
    if (!get().remote) await get().detectRemote()
  },

  retrySession: async () => {
    const { remote, user: signedIn } = get()
    if (!sessionUnread || !remote || signedIn) return
    const generation = detectRemoteGeneration
    sessionUnread = false
    try {
      const user = await window.api.github.getSession(remote.host)
      if (user && generation === detectRemoteGeneration) get().loginSuccess(user)
    } catch {
      // Told once, when the repository opened: not again at each focus of the window.
      if (generation === detectRemoteGeneration) sessionUnread = true
    }
  },

  syncWithBranch: async (branch) => {
    const { remote, user } = get()
    if (!remote || !user || !branch) return
    const generation = ++syncBranchGeneration
    await get().refreshPullRequests()
    if (generation !== syncBranchGeneration) return
    const pr = pullRequestForBranch(get().pullRequests, branch, remote.owner)
    const detail = get().detail
    if (pr) {
      if (detail?.pr.number !== pr.number) await get().selectPullRequest(pr.number)
    } else if (detail && detail.pr.headRef !== branch) {
      // The PR on screen belongs to the branch we just left.
      set({ detail: null })
    }
  },

  loginWithToken: async (token: string) => {
    const { remote } = get()
    if (!remote) return
    const generation = detectRemoteGeneration
    set({ isBusy: true, error: null })
    try {
      const user = await useGithubAuthStore.getState().loginWithPat(remote.host, token)
      if (generation !== detectRemoteGeneration) return
      set({ user })
      await get().refreshPullRequests()
    } catch (err) {
      if (generation === detectRemoteGeneration) set({ error: describeError(err) })
    } finally {
      if (generation === detectRemoteGeneration) set({ isBusy: false })
    }
  },

  loginSuccess: (user: GitHubUser) => {
    set({ user })
    void get().refreshPullRequests()
  },

  logout: async () => {
    const { remote } = get()
    if (remote) await useGithubAuthStore.getState().logout(remote.host)
    set({ user: null, pullRequests: [], detail: null, ...NOTHING_WRITTEN })
  },

  reset: () => {
    detectRemoteGeneration++
    sessionUnread = false
    selectPullRequestGeneration++
    set({
      remote: null,
      user: null,
      pullRequests: [],
      detail: null,
      error: null,
      ...IDLE,
      isMerging: false,
      successMessage: null,
      lastMerged: null,
      ...NOTHING_WRITTEN
    })
  },

  setStateFilter: (stateFilter) => {
    set({ stateFilter })
    get().refreshPullRequests()
  },

  refreshPullRequests: async () => {
    const { remote, user, stateFilter } = get()
    if (!remote || !user) return
    const generation = detectRemoteGeneration
    const request = ++refreshPullRequestsSeq
    const stale = (): boolean => request !== refreshPullRequestsSeq || generation !== detectRemoteGeneration
    set({ isBusy: true, error: null })
    try {
      const pullRequests = await window.api.github.listPullRequests(
        remote.host,
        remote.owner,
        remote.repo,
        stateFilter
      )
      if (stale()) return
      set({ pullRequests })
    } catch (err) {
      if (stale()) return
      set({ error: describeError(err) })
    } finally {
      if (!stale()) set({ isBusy: get().isActing })
    }
  },

  createPullRequest: async (input) => {
    const { remote, user } = get()
    if (!remote || !user) return false
    // Another repository opened meanwhile: the PR exists, but its list and selection are not on screen.
    const generation = detectRemoteGeneration
    set({ ...ACTING, error: null })
    try {
      const created = await window.api.github.createPullRequest(remote.host, remote.owner, remote.repo, input)
      if (generation !== detectRemoteGeneration) return true
      await get().refreshPullRequests()
      if (generation !== detectRemoteGeneration) return true
      // A list that did not reload does not undo the PR that was created.
      // Land on what was just created instead of an empty "select a PR" pane.
      // The list can lag a moment behind the create, so the new PR is added
      // to it here when the refetch did not bring it yet.
      if (!get().pullRequests.some((p) => p.number === created.number)) {
        set((state) => ({ pullRequests: [created, ...state.pullRequests] }))
      }
      void get().selectPullRequest(created.number)
      return true
    } catch (err) {
      if (generation === detectRemoteGeneration) set({ error: describeError(err) })
      return false
    } finally {
      if (generation === detectRemoteGeneration) set(IDLE)
    }
  },

  selectPullRequest: async (number, known) => {
    const { remote, user, pullRequests } = get()
    if (!remote || !user) return
    const pr = known ?? pullRequests.find((p) => p.number === number)
    if (!pr) return
    const generation = ++selectPullRequestGeneration
    set({ isBusy: true, error: null })
    try {
      const [files, comments] = await Promise.all([
        window.api.github.listPullRequestFiles(remote.host, remote.owner, remote.repo, number),
        window.api.github.listPullRequestComments(remote.host, remote.owner, remote.repo, number)
      ])
      if (generation !== selectPullRequestGeneration) return
      set({ detail: { pr, files, comments, selectedFile: files[0]?.filename ?? null } })

      // The list endpoint never includes `mergeable`, so without this the
      // screen could not tell a conflicting PR apart from a clean one until
      // the merge itself failed. Loaded after the detail so it never delays it.
      if (pr.state === 'open' && !pr.merged) {
        void window.api.github
          .getPullRequest(remote.host, remote.owner, remote.repo, number)
          .then(async (fresh) => {
            // The list was behind: the files are read again, now that the head
            // is known, so the ones on screen are never older than it.
            const files =
              fresh.headSha === pr.headSha
                ? null
                : await window.api.github.listPullRequestFiles(remote.host, remote.owner, remote.repo, number)
            const current = get().detail
            if (generation !== selectPullRequestGeneration || current?.pr.number !== number) return
            const selectedFile =
              !files || files.some((f) => f.filename === current.selectedFile) ? current.selectedFile : (files[0]?.filename ?? null)
            set({ detail: { ...current, pr: { ...current.pr, ...fresh }, files: files ?? current.files, selectedFile } })
          })
          .catch(() => undefined)
      }
    } catch (err) {
      if (generation !== selectPullRequestGeneration) return
      set({ error: describeError(err) })
    } finally {
      if (generation === selectPullRequestGeneration) set({ isBusy: get().isActing })
    }
  },

  selectPullRequestFile: (filename: string) => {
    const { detail } = get()
    if (!detail) return
    set({ detail: { ...detail, selectedFile: filename || null } })
  },

  clearPullRequestDetail: () => {
    selectPullRequestGeneration++
    // The load just invalidated will not clear isBusy.
    set({ detail: null, isBusy: get().isActing })
  },

  setNewPullRequest: (text) => set((state) => ({ newPullRequest: { ...state.newPullRequest, ...text } })),

  setDraft: (number, text) => set((state) => ({ drafts: { ...state.drafts, [number]: text } })),

  addComment: async (body: string) => {
    const { remote, user, detail } = get()
    if (!remote || !user || !detail) return false
    // Another repository opened meanwhile can have a PR of the same number.
    const generation = detectRemoteGeneration
    let published = false
    set({ ...ACTING, error: null })
    try {
      const created = await window.api.github.addPullRequestComment(
        remote.host,
        remote.owner,
        remote.repo,
        detail.pr.number,
        body
      )
      published = true
      const listed = await window.api.github.listPullRequestComments(
        remote.host,
        remote.owner,
        remote.repo,
        detail.pr.number
      )
      if (generation !== detectRemoteGeneration) return published
      // GitHub's list can lag behind the write that just succeeded — keep the
      // new comment visible even when the refetch does not include it yet.
      const comments = listed.some((c) => c.id === created.id) ? listed : [...listed, created]
      const current = get().detail
      if (current?.pr.number === detail.pr.number) set({ detail: { ...current, comments } })
    } catch (err) {
      if (generation === detectRemoteGeneration) set({ error: describeError(err) })
    } finally {
      if (generation === detectRemoteGeneration) set(IDLE)
    }
    return published
  },

  addLineComment: async (path: string, line: number, body: string) => {
    const { remote, user, detail } = get()
    if (!remote || !user || !detail) return
    const generation = detectRemoteGeneration
    let published = false
    set({ ...ACTING, error: null })
    try {
      const pr = detail.pr.headSha
        ? detail.pr
        : await window.api.github.getPullRequest(remote.host, remote.owner, remote.repo, detail.pr.number)
      const created = await window.api.github.addPullRequestReviewComment(
        remote.host,
        remote.owner,
        remote.repo,
        detail.pr.number,
        body,
        pr.headSha,
        path,
        line
      )
      published = true
      const listed = await window.api.github.listPullRequestComments(
        remote.host,
        remote.owner,
        remote.repo,
        detail.pr.number
      )
      if (generation !== detectRemoteGeneration) return
      const comments = listed.some((c) => c.id === created.id) ? listed : [...listed, created]
      const current = get().detail
      if (current?.pr.number === detail.pr.number) {
        set({ detail: { ...current, pr: { ...current.pr, ...pr }, comments } })
      }
    } catch (err) {
      if (generation === detectRemoteGeneration) set({ error: describeError(err) })
    } finally {
      if (generation === detectRemoteGeneration) {
        // Published: only its own text goes, not one still unsent on another line.
        const kept = get().unsentLineComment
        const same = kept?.number === detail.pr.number && kept.path === path && kept.line === line
        set({ ...IDLE, unsentLineComment: published ? (same ? null : kept) : { number: detail.pr.number, path, line, body } })
      }
    }
  },

  submitReview: async (event, body, comments = []) => {
    const { remote, user, detail } = get()
    if (!remote || !user || !detail) return false
    // Another repository opened meanwhile can have a PR of the same number.
    const generation = detectRemoteGeneration
    let published = false
    set({ ...ACTING, error: null })
    try {
      const pr = await ensurePullRequestStillOpen(remote, detail.pr)
      if (pr.headSha !== detail.pr.headSha) {
        if (generation === detectRemoteGeneration) await reloadMovedHead(get, set, pr, getT().stores.prHeadMoved(pr.number))
        return published
      }
      await window.api.github.submitPullRequestReview(
        remote.host,
        remote.owner,
        remote.repo,
        detail.pr.number,
        event,
        body,
        pr.headSha,
        comments
      )
      published = true
      const nextComments = await window.api.github.listPullRequestComments(
        remote.host,
        remote.owner,
        remote.repo,
        detail.pr.number
      )
      if (generation !== detectRemoteGeneration) return published
      // Over the detail on screen now, not the copy taken before the awaits.
      const current = get().detail
      if (current?.pr.number === detail.pr.number) {
        set({ detail: { ...current, pr: { ...current.pr, ...pr }, comments: nextComments } })
      }
    } catch (err) {
      await reportActionFailure(get, set, detail.pr, err, generation)
    } finally {
      if (generation === detectRemoteGeneration) {
        const kept = get().unsentReview
        const left = kept?.number === detail.pr.number ? null : kept
        set({ ...IDLE, ...(event === 'REQUEST_CHANGES' && { unsentReview: published ? left : { number: detail.pr.number, body } }) })
      }
    }
    return published
  },

  merge: async (method, title, message) => {
    const { remote, user, detail } = get()
    if (!remote || !user || !detail) return
    const { number, title: prTitle } = detail.pr
    // Another repository opened meanwhile: its screen gets none of this.
    const generation = detectRemoteGeneration
    set({ ...ACTING, isMerging: true, error: null })
    try {
      const fresh = await ensurePullRequestStillOpen(remote, detail.pr)
      if (fresh.headSha !== detail.pr.headSha) {
        if (generation === detectRemoteGeneration) await reloadMovedHead(get, set, fresh, getT().stores.prHeadMoved(number))
        return
      }
      // GitHub moves it to another base by itself when the one it had is merged and deleted.
      if (fresh.baseRef !== detail.pr.baseRef) {
        if (generation === detectRemoteGeneration) await reloadMovedHead(get, set, fresh, getT().stores.prBaseMoved(number, fresh.baseRef))
        return
      }
      // And the same check of the head on GitHub's side, for a push in the meantime.
      await window.api.github.mergePullRequest(
        remote.host,
        remote.owner,
        remote.repo,
        number,
        method,
        title,
        message,
        detail.pr.headSha
      )
      if (generation !== detectRemoteGeneration) return
      await get().refreshPullRequests()
      if (generation !== detectRemoteGeneration) return
      set({
        detail: detailWithout(get, number),
        successMessage: getT().stores.prMerged(number, prTitle),
        lastMerged: {
          number,
          headRef: detail.pr.headRef,
          baseRef: detail.pr.baseRef,
          headSha: detail.pr.headSha,
          fromFork: isFromFork(detail.pr, remote.owner)
        }
      })
    } catch (err) {
      await reportActionFailure(get, set, detail.pr, err, generation)
    } finally {
      if (generation === detectRemoteGeneration) set({ ...IDLE, isMerging: false })
    }
  },

  setState: async (state) => {
    const { remote, user, detail } = get()
    if (!remote || !user || !detail) return
    const generation = detectRemoteGeneration
    set({ ...ACTING, error: null })
    try {
      if (state === 'closed') {
        await ensurePullRequestStillOpen(remote, detail.pr)
      }
      await window.api.github.setPullRequestState(remote.host, remote.owner, remote.repo, detail.pr.number, state)
      if (generation !== detectRemoteGeneration) return
      await get().refreshPullRequests()
      if (generation !== detectRemoteGeneration) return
      // Same feedback a merge gets — otherwise the PR just vanishes from the
      // filtered list with no sign that anything happened.
      set({
        detail: detailWithout(get, detail.pr.number),
        successMessage:
          state === 'closed'
            ? getT().stores.prClosed(detail.pr.number, detail.pr.title)
            : getT().stores.prReopened(detail.pr.number, detail.pr.title)
      })
    } catch (err) {
      await reportActionFailure(get, set, detail.pr, err, generation)
    } finally {
      if (generation === detectRemoteGeneration) set(IDLE)
    }
  },

  clearError: () => set({ error: null }),
  clearSuccessMessage: () => set({ successMessage: null }),
  dismissLastMerged: () => set({ lastMerged: null })
}))
