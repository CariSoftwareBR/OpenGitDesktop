import { create } from 'zustand'
import type { RemoteInfo } from '../lib/github'
import {
  normalizeGitHubUsername,
  type RepositoryCollaborator,
  type RepositoryCollaborators,
  type RepositoryRole
} from '../../../shared/github'
import { usePullRequestStore } from './pullRequestStore'
import { getT } from '../lib/i18n'

interface CollaboratorStoreState {
  /** The repository and account `data` belongs to, so the view never shows it to anyone else. */
  sessionKey: string | null
  data: RepositoryCollaborators | null
  isLoading: boolean
  isSaving: boolean
  /** Only when there is nothing to show; a failed refresh keeps the list and goes to the banner. */
  loadError: string | null
  /** Why the username in the form can't be invited; shown next to the field. */
  fieldError: string | null

  /** true when the list of the repository on screen was read now (by this read or a newer one that took over); false when it could not be. */
  load: () => Promise<boolean>
  /** A refused username sets fieldError and resolves null; the view clears the field once it is done. */
  add: (input: string, role?: RepositoryRole) => Promise<WriteOutcome>
  remove: (login: string) => Promise<WriteOutcome>
  cancelInvitation: (id: number, login: string) => Promise<WriteOutcome>
  changeRole: (login: string, role: RepositoryRole) => Promise<WriteOutcome>
  clearFieldError: () => void
}

/**
 * What one write did, as its own result rather than the shared banner another write may have changed:
 * done with its message, failed with why, or null when it never started (no repository, or another write running).
 */
export type WriteOutcome = { done: string } | { failed: string } | null

/** What one write needs: where it goes, and how to record its outcome once it lands. */
interface WriteScope {
  remote: RemoteInfo
  patch: (change: (data: RepositoryCollaborators) => Partial<RepositoryCollaborators>) => void
  reportSuccess: (message: string) => void
}

export function sessionKeyOf(remote: RemoteInfo, login: string): string {
  return `${remote.host}/${remote.owner}/${remote.repo}:${login}`.toLowerCase()
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function sameLogin(a: string | null, b: string): boolean {
  return a?.toLowerCase() === b.toLowerCase()
}

function byLogin(a: RepositoryCollaborator, b: RepositoryCollaborator): number {
  return a.login.localeCompare(b.login, undefined, { sensitivity: 'base' })
}

/** The login to invite from what was typed, or why this person can't be invited to `data`'s repository. */
export function checkNewCollaborator(input: string, data: RepositoryCollaborators | null): { login: string } | { error: string } {
  const t = getT().collaborators
  const login = normalizeGitHubUsername(input)
  if (!login) return { error: input.trim().replace(/^@/, '').includes('@') ? t.emailNotAccepted : t.invalidUsername }
  // Adding someone already here is a role change on GitHub's side, and the
  // default role would quietly demote an admin.
  if (data?.collaborators.some((c) => c.direct && sameLogin(c.login, login))) return { error: t.alreadyCollaborator(login) }
  if (data?.invitations.some((i) => !i.expired && sameLogin(i.login, login))) return { error: t.alreadyInvited(login) }
  return { login }
}

function currentSessionKey(): string | null {
  const { remote, user } = usePullRequestStore.getState()
  return remote && user ? sessionKeyOf(remote, user.login) : null
}

// A slower answer must not overwrite what came after it: a newer load, or a
// write, whose result the older list doesn't know about yet.
let loadGeneration = 0
// The last read started, so one it overtook can answer with its outcome.
let newestRead: { generation: number; read: Promise<boolean> } | null = null

export const useCollaboratorStore = create<CollaboratorStoreState>((set, get) => {
  /**
   * Runs a write against the repository on screen. Outcomes go through the pull
   * request store because that is what feeds the shell's GitHub banners. The
   * user may have moved on by the time it lands, so the list is only touched if
   * it is still this session's, and a banner about another repository names it.
   */
  async function save(write: (scope: WriteScope) => Promise<void>): Promise<WriteOutcome> {
    const { remote, user } = usePullRequestStore.getState()
    if (!remote || !user || get().isSaving) return null
    const key = sessionKeyOf(remote, user.login)
    const describe = (message: string): string =>
      currentSessionKey() === key ? message : `${remote.owner}/${remote.repo}: ${message}`

    loadGeneration++
    set({ isSaving: true, isLoading: false })
    usePullRequestStore.setState({ error: null, successMessage: null })
    let done = ''
    try {
      await write({
        remote,
        patch: (change) =>
          set((state) => (state.sessionKey === key && state.data ? { data: { ...state.data, ...change(state.data) } } : {})),
        reportSuccess: (message) => {
          done = describe(message)
          usePullRequestStore.setState({ successMessage: done })
        }
      })
      return { done }
    } catch (err) {
      const failed = describe(describeError(err))
      usePullRequestStore.setState({ error: failed })
      return { failed }
    } finally {
      set({ isSaving: false })
    }
  }

  return {
    sessionKey: null,
    data: null,
    isLoading: false,
    isSaving: false,
    loadError: null,
    fieldError: null,

    load: async () => {
      const { remote, user } = usePullRequestStore.getState()
      if (!remote || !user) return false
      const key = sessionKeyOf(remote, user.login)
      // Whatever a read returns now could predate the write in progress.
      if (get().isSaving && get().sessionKey === key) return false
      const generation = ++loadGeneration
      set((state) =>
        state.sessionKey === key
          ? { isLoading: true, loadError: null }
          : { sessionKey: key, data: null, isLoading: true, loadError: null, fieldError: null }
      )
      // Overtaken by a newer read (two tools in one turn), the answer is that one's, if it read this repository.
      // Overtaken by a write, the list it read may predate it.
      const overtaken = async (): Promise<boolean> => {
        const newer = newestRead
        return newer !== null && newer.generation > generation && (await newer.read) && get().sessionKey === key
      }
      const read = (async (): Promise<boolean> => {
        try {
          const data = await window.api.github.getRepositoryCollaborators(remote.host, remote.owner, remote.repo)
          if (generation !== loadGeneration) return overtaken()
          set({ data })
          return true
        } catch (err) {
          if (generation !== loadGeneration) return overtaken()
          if (get().data) usePullRequestStore.setState({ error: describeError(err) })
          else set({ loadError: describeError(err) })
          return false
        } finally {
          if (generation === loadGeneration) set({ isLoading: false })
        }
      })()
      newestRead = { generation, read }
      return read
    },

    add: async (input, role) => {
      const t = getT().collaborators
      const checked = checkNewCollaborator(input, get().data)
      if ('error' in checked) {
        set({ fieldError: checked.error })
        return null
      }
      const { login } = checked

      set({ fieldError: null })
      return save(async ({ remote, patch, reportSuccess }) => {
        const result = await window.api.github.addCollaborator(remote.host, remote.owner, remote.repo, login, role)
        if (result.kind === 'invited') {
          // Takes the place of an expired invitation for the same person.
          patch((current) => ({
            invitations: [result.invitation, ...current.invitations.filter((i) => i.id !== result.invitation.id && !sameLogin(i.login, login))]
          }))
          reportSuccess(t.invited(login))
          return
        }
        // Not read back: a list read right after the write can still show the old state.
        patch((current) => {
          const existing = current.collaborators.find((c) => sameLogin(c.login, login))
          const added: RepositoryCollaborator = {
            login: existing?.login ?? login,
            avatarUrl: existing?.avatarUrl ?? '',
            role: role ?? existing?.role ?? 'write',
            direct: true
          }
          return { collaborators: [...current.collaborators.filter((c) => c !== existing), added].sort(byLogin) }
        })
        reportSuccess(t.added(login))
      })
    },

    remove: async (login) => {
      const t = getT().collaborators
      // On an organization, a team or the org itself can still grant access this call can't see.
      const isOrg = get().data?.ownerKind === 'org'
      return save(async ({ remote, patch, reportSuccess }) => {
        await window.api.github.removeCollaborator(remote.host, remote.owner, remote.repo, login)
        patch((current) => ({ collaborators: current.collaborators.filter((c) => c.login !== login) }))
        reportSuccess(isOrg ? t.directAccessRemoved(login) : t.removed(login))
      })
    },

    cancelInvitation: async (id, login) => {
      return save(async ({ remote, patch, reportSuccess }) => {
        await window.api.github.cancelRepositoryInvitation(remote.host, remote.owner, remote.repo, id)
        patch((current) => ({ invitations: current.invitations.filter((i) => i.id !== id) }))
        reportSuccess(getT().collaborators.inviteCancelled(login))
      })
    },

    changeRole: async (login, role) => {
      return save(async ({ remote, patch, reportSuccess }) => {
        const t = getT().collaborators
        const result = await window.api.github.addCollaborator(remote.host, remote.owner, remote.repo, login, role)
        if (result.kind === 'invited') {
          patch((current) => ({
            collaborators: current.collaborators.filter((c) => c.login !== login),
            invitations: [result.invitation, ...current.invitations]
          }))
          reportSuccess(t.invited(login))
        } else {
          patch((current) => ({ collaborators: current.collaborators.map((c) => (c.login === login ? { ...c, role } : c)) }))
          reportSuccess(t.roleChanged(login, t.roles[role]))
        }
      })
    },

    clearFieldError: () => set({ fieldError: null })
  }
})
