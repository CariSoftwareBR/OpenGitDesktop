import { create } from 'zustand'
import type { GitHubUser } from '../lib/github'
import type { DeviceFlowPollStatus } from '../../../shared/githubAuth'

const DEFAULT_HOST = 'github.com'

interface DeviceFlowUiState {
  host: string
  flowId: string
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
  status: 'polling' | DeviceFlowPollStatus
  errorMessage?: string
}

interface GithubAuthStoreState {
  user: GitHubUser | null
  userHost: string | null
  userLoading: boolean
  deviceFlow: DeviceFlowUiState | null

  loadCurrentUser: (host?: string) => Promise<void>
  setCurrentUser: (user: GitHubUser | null, host?: string) => void
  startDeviceFlowLogin: (host: string) => Promise<GitHubUser | null>
  cancelDeviceFlowLogin: () => void
  clearDeviceFlow: () => void
  loginWithPat: (host: string, token: string) => Promise<GitHubUser>
  logout: (host: string) => Promise<void>
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// Bumped by every load and every login/logout: a session read that started
// before them must not put back the user they replaced.
let userGeneration = 0

export const useGithubAuthStore = create<GithubAuthStoreState>((set, get) => ({
  user: null,
  userHost: null,
  userLoading: false,
  deviceFlow: null,

  loadCurrentUser: async (host = DEFAULT_HOST) => {
    const generation = ++userGeneration
    set({ userLoading: true })
    try {
      // main validates the stored token and returns only the identity —
      // a null here means "no session", not an error.
      const user = await window.api.github.getSession(host)
      if (generation !== userGeneration) return
      set({ user, userHost: user ? host : null, userLoading: false })
    } catch {
      // GitHub could not be asked (offline, 5xx, rate limit): the token is
      // still stored, so whoever was signed in stays signed in.
      if (generation !== userGeneration) return
      set({ userLoading: false })
    }
  },

  setCurrentUser: (user, host = DEFAULT_HOST) => {
    userGeneration++
    set({ user, userHost: user ? host : null, userLoading: false })
  },

  startDeviceFlowLogin: async (host: string) => {
    let flowId: string | null = null
    try {
      const start = await window.api.github.deviceFlowStart(host)
      flowId = start.flowId
      set({
        deviceFlow: {
          host,
          flowId: start.flowId,
          userCode: start.userCode,
          verificationUri: start.verificationUri,
          verificationUriComplete: start.verificationUriComplete,
          status: 'polling'
        }
      })

      // On success main has already stored the token; all we get is the user.
      const result = await window.api.github.deviceFlowPoll(start.flowId)
      // Closed (and maybe reopened on a new flow) while polling: this flow's
      // outcome belongs to no dialog any more.
      if (get().deviceFlow?.flowId !== flowId) return null

      if (result.status === 'success' && result.user) {
        userGeneration++
        set((state) => ({
          deviceFlow: state.deviceFlow ? { ...state.deviceFlow, status: 'success' } : null,
          user: result.user ?? null,
          userHost: host,
          userLoading: false
        }))
        return result.user
      }

      set((state) => ({
        deviceFlow: state.deviceFlow ? { ...state.deviceFlow, status: result.status, errorMessage: result.errorMessage } : null
      }))
      return null
    } catch (err) {
      const failed = { status: 'error' as const, errorMessage: describeError(err) }
      const { deviceFlow } = get()
      if (flowId === null) {
        // Never started: there is no code to show, only why. A newer flow keeps its own.
        if (!deviceFlow) set({ deviceFlow: { host, flowId: '', userCode: '', verificationUri: '', ...failed } })
      } else if (deviceFlow?.flowId === flowId) {
        set({ deviceFlow: { ...deviceFlow, ...failed } })
      }
      return null
    }
  },

  cancelDeviceFlowLogin: () => {
    const { deviceFlow } = get()
    if (!deviceFlow) return
    void window.api.github.deviceFlowCancel(deviceFlow.flowId)
  },

  clearDeviceFlow: () => set({ deviceFlow: null }),

  loginWithPat: async (host: string, token: string) => {
    // Write-only direction: the token the user typed goes to main, which
    // validates and stores it. It is never readable from the renderer again.
    const user = await window.api.github.loginWithPat(host, token)
    userGeneration++
    set({ user, userHost: host, userLoading: false })
    return user
  },

  logout: async (host: string) => {
    await window.api.github.logout(host)
    const { userHost } = get()
    if (!userHost || userHost === host) {
      userGeneration++
      set({ user: null, userHost: null, userLoading: false })
    }
  }
}))
