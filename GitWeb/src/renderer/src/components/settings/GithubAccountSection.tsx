import { useEffect, useState } from 'react'
import Github from '../icons/Github'
import GithubLoginModal from '../GithubLoginModal'
import { useGithubAuthStore } from '../../store/githubAuthStore'
import { usePullRequestStore } from '../../store/pullRequestStore'
import { useT } from '../../lib/i18n'

const GITHUB_HOST = 'github.com'

/** The github.com account: who is signed in, with sign-in (device flow) and sign-out. Settings and the welcome screen. */
export default function GithubAccountSection({ heading = true }: { heading?: boolean }): JSX.Element {
  const tAll = useT().settings
  const t = tAll.github
  const user = useGithubAuthStore((s) => s.user)
  const userLoading = useGithubAuthStore((s) => s.userLoading)
  const logout = useGithubAuthStore((s) => s.logout)
  const loadCurrentUser = useGithubAuthStore((s) => s.loadCurrentUser)
  const setCurrentUser = useGithubAuthStore((s) => s.setCurrentUser)
  const [loginModalOpen, setLoginModalOpen] = useState(false)
  const [revokeUrl, setRevokeUrl] = useState<string | null>(null)
  const [showRevokeHint, setShowRevokeHint] = useState(false)

  useEffect(() => {
    void loadCurrentUser(GITHUB_HOST)
    void window.api.github.getOAuthAppInfo().then((info) => setRevokeUrl(info.revokeUrl))
  }, [loadCurrentUser])

  async function handleLogout(): Promise<void> {
    await logout(GITHUB_HOST)
    // The PR view caches its own session for the current remote's host.
    const { remote, detectRemote } = usePullRequestStore.getState()
    if (remote?.host === GITHUB_HOST) void detectRemote()
    // Deleting the local token does not revoke the authorization on GitHub —
    // revoking needs a client secret, which a public Device Flow client can't
    // have. Point the user at the page where they can do it themselves.
    setShowRevokeHint(true)
  }

  return (
    <section className="flex flex-col gap-2.5">
      {heading && <h2 className="settings-heading">GitHub</h2>}
      <div className="settings-group">
        {user ? (
          <div className="flex items-center gap-4 px-4 py-4">
            <span className="relative shrink-0">
              <img src={user.avatarUrl} alt="" className="size-11 rounded-full shadow-[0_0_0_2px_var(--color-obsidian-panel),0_0_0_3.5px_var(--color-success-green)]" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-title font-semibold text-primary-text">{user.name ?? user.login}</div>
              <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-caption text-secondary-text">
                <span className="truncate">@{user.login}</span>
                <span aria-hidden>·</span>
                <span className="flex shrink-0 items-center gap-1 text-success-green">
                  <span className="size-1.5 rounded-full bg-success-green" aria-hidden />
                  {tAll.connectedTo(GITHUB_HOST)}
                </span>
              </p>
            </div>
            <button onClick={handleLogout} className="btn-secondary shrink-0">
              {t.signOut}
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-4 px-4 py-4">
            <span className="settings-icon is-neutral size-11 rounded-full">
              <Github size={19} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-title font-semibold text-primary-text">{t.account}</div>
              <p className="mt-0.5 text-caption text-secondary-text">{userLoading ? t.checkingSession : t.signInHint}</p>
            </div>
            {!userLoading && (
              <button onClick={() => setLoginModalOpen(true)} className="btn-primary shrink-0">
                <Github size={15} aria-hidden /> {t.signIn}
              </button>
            )}
          </div>
        )}

        {showRevokeHint && !user && revokeUrl && (
          <p className="settings-row text-caption text-secondary-text">
            {t.revokeHintBefore}
            <a href={revokeUrl} target="_blank" rel="noreferrer" className="text-command-blue underline hover:opacity-80">
              {t.revokeHintLink}
            </a>
            {t.revokeHintAfter}
          </p>
        )}
      </div>

      <GithubLoginModal
        open={loginModalOpen}
        onClose={() => setLoginModalOpen(false)}
        host={GITHUB_HOST}
        onSuccess={(loggedInUser) => {
          setCurrentUser(loggedInUser, GITHUB_HOST)
          const { remote, loginSuccess } = usePullRequestStore.getState()
          if (remote?.host === GITHUB_HOST) loginSuccess(loggedInUser)
          setLoginModalOpen(false)
        }}
      />
    </section>
  )
}
