import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, Archive, CheckCircle2, X } from 'lucide-react'
import { useRepoStore } from './store/repoStore'
import { usePullRequestStore } from './store/pullRequestStore'
import { useAppSettingsStore } from './store/appSettingsStore'
import { isAiConfigured, useAiStore } from './store/aiStore'
import { useGithubAuthStore } from './store/githubAuthStore'
import { useInboxStore } from './store/inboxStore'
import { useResolvedTheme } from './lib/theme'
import { loadSideMenuOpen, saveSideMenuOpen } from './lib/sideMenu'
import { COMPACT_SHELL_QUERY, DOCKED_CHAT_TIGHT_QUERY, useMediaQuery } from './lib/useMediaQuery'
import InitialView from './views/InitialView'
import WelcomeView from './views/WelcomeView'
import ChangesView from './views/ChangesView'
import HistoryView from './views/HistoryView'
import FileInsightPanel from './components/FileInsightPanel'
import RebasePlannerDialog from './components/RebasePlannerDialog'
import StashesView from './views/StashesView'
import PullRequestsView from './views/PullRequestsView'
import CollaboratorsView from './views/CollaboratorsView'
import ActionsView from './views/ActionsView'
import DashboardView from './views/DashboardView'
import MessagesView from './views/MessagesView'
import AiChatView from './views/AiChatView'
import AssistantEdge from './components/AssistantEdge'
import SettingsView from './views/SettingsView'
import AboutView from './views/AboutView'
import SideMenu from './components/SideMenu'
import TopBar from './components/TopBar'
import ErrorExplainButton from './components/ErrorExplainButton'
import { useDocumentLanguage, useT } from './lib/i18n'
import { AI_CHAT_MIN_WIDTH } from './lib/chatLayout'

// Shown after switching onto a branch whose changes were parked in a stash
// (typically by the blocked-switch dialog), so getting them back is one click.
function BranchStashBanner(): JSX.Element | null {
  const hint = useRepoStore((s) => s.branchStashHint)
  const currentRepoPath = useRepoStore((s) => s.currentRepoPath)
  const isBusy = useRepoStore((s) => s.isBusy)
  const restore = useRepoStore((s) => s.restoreBranchStash)
  const dismiss = useRepoStore((s) => s.dismissBranchStashHint)
  const t = useT().topBar
  if (!hint || hint.repoPath !== currentRepoPath) return null

  return (
    <div
      role="status"
      className="flex items-center gap-2 border-b border-command-blue/30 bg-command-blue-soft px-4 py-2 text-body text-command-blue"
    >
      <Archive size={14} className="shrink-0" aria-hidden />
      <span className="flex-1 break-words">{t.branchStashHint(hint.branch)}</span>
      <button type="button" className="btn-secondary h-7 px-3 text-caption" disabled={isBusy} onClick={() => void restore()}>
        {t.restoreStash}
      </button>
      <button
        type="button"
        className="hit-area rounded-sm p-1 text-command-blue transition-colors hover:bg-hover-overlay"
        onClick={dismiss}
        aria-label={t.dismissStashHint}
      >
        <X size={14} />
      </button>
    </div>
  )
}

const MIN_CHAT_WIDTH = AI_CHAT_MIN_WIDTH
const MAX_CHAT_WIDTH = 720
const DEFAULT_CHAT_WIDTH = 400
const INBOX_POLL_MS = 5 * 60 * 1000

function App(): JSX.Element {
  const currentRepoPath = useRepoStore((s) => s.currentRepoPath)
  const view = useRepoStore((s) => s.view)
  const openRepository = useRepoStore((s) => s.openRepository)
  const error = useRepoStore((s) => s.error)
  const clearError = useRepoStore((s) => s.clearError)
  const prError = usePullRequestStore((s) => s.error)
  const clearPrError = usePullRequestStore((s) => s.clearError)
  const prSuccessMessage = usePullRequestStore((s) => s.successMessage)
  const clearPrSuccessMessage = usePullRequestStore((s) => s.clearSuccessMessage)
  const detectRemote = usePullRequestStore((s) => s.detectRemote)
  const loadAppSettings = useAppSettingsStore((s) => s.loadSettings)
  const colorScheme = useAppSettingsStore((s) => s.settings?.colorScheme ?? 'system')
  const welcomePending = useAppSettingsStore((s) => s.settings?.welcomePending ?? false)
  useResolvedTheme(colorScheme)
  useDocumentLanguage()
  const t = useT().common
  const compactShell = useMediaQuery(COMPACT_SHELL_QUERY)
  const tightWithChat = useMediaQuery(DOCKED_CHAT_TIGHT_QUERY)
  const panelOpen = useAiStore((s) => s.panelOpen)
  const floating = useAiStore((s) => s.floating)
  const aiConfigured = useAiStore((s) => isAiConfigured(s.settings, s.apiKey))

  const [menuOpen, setMenuOpen] = useState(loadSideMenuOpen)
  // Over the work (a small window) the menu only opens for a moment: that says
  // nothing about how the user keeps it when there is room.
  const [menuPeek, setMenuPeek] = useState(false)

  const [chatWidth, setChatWidth] = useState(DEFAULT_CHAT_WIDTH)
  const draggingRef = useRef(false)

  const handleChatResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      draggingRef.current = true
      const startX = e.clientX
      const startWidth = chatWidth
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'

      function onMouseMove(moveEvent: MouseEvent): void {
        if (!draggingRef.current) return
        // Dragging the left edge of the chat: moving left grows the panel.
        const next = startWidth - (moveEvent.clientX - startX)
        setChatWidth(Math.min(MAX_CHAT_WIDTH, Math.max(MIN_CHAT_WIDTH, next)))
      }
      function onMouseUp(): void {
        draggingRef.current = false
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        document.removeEventListener('pointermove', onMouseMove)
        document.removeEventListener('pointerup', onMouseUp)
        document.removeEventListener('pointercancel', onMouseUp)
      }
      document.addEventListener('pointermove', onMouseMove)
      document.addEventListener('pointerup', onMouseUp)
      document.addEventListener('pointercancel', onMouseUp)
    },
    [chatWidth]
  )

  useEffect(() => {
    loadAppSettings()
    void useAiStore.getState().loadSettings()
    window.api.settings.get().then(async ({ lastRepositoryPath }) => {
      if (lastRepositoryPath) await openRepository(lastRepositoryPath)
    })
    // Runs once on startup to restore the last-opened repository, mirroring
    // RepositoryService's behavior in the WinUI app. The dependencies are store
    // actions, whose references never change.
  }, [loadAppSettings, openRepository])

  useEffect(() => {
    if (currentRepoPath) detectRemote()
    else usePullRequestStore.getState().reset()
  }, [currentRepoPath, detectRemote])

  // Pull Requests follow the checked-out branch: switching branches (here or
  // from a terminal) brings up that branch's open PR.
  const checkedOutBranch = useRepoStore((s) => s.status?.branch ?? null)
  const prSessionUser = usePullRequestStore((s) => s.user?.login ?? null)
  useEffect(() => {
    if (checkedOutBranch && prSessionUser) void usePullRequestStore.getState().syncWithBranch(checkedOutBranch)
  }, [checkedOutBranch, prSessionUser])

  // A switch made outside the app (terminal, editor) only shows up through the
  // status poll; History and the branch list have to follow it too. Switches
  // made here already refresh both while the store is busy.
  const lastBranchRef = useRef<{ repo: string | null; branch: string | null } | null>(null)
  useEffect(() => {
    const previous = lastBranchRef.current
    lastBranchRef.current = { repo: currentRepoPath, branch: checkedOutBranch }
    if (!previous || previous.repo !== currentRepoPath || !previous.branch || !checkedOutBranch) return
    if (previous.branch === checkedOutBranch) return
    const repo = useRepoStore.getState()
    if (repo.isBusy) return
    void repo.refreshLog()
    void repo.refreshBranches()
  }, [currentRepoPath, checkedOutBranch])

  // Below the compact width the docked chat would turn into an overlay over
  // the work area. Narrowing the window steps it aside instead, and widening
  // brings it back — unless the assistant is mid-turn or waiting on an
  // approval, which must stay in view. A chat the user floats on purpose, or
  // opens while compact, is left alone.
  const chatAutoCollapsedRef = useRef(false)
  useEffect(() => {
    const ai = useAiStore.getState()
    if (compactShell) {
      const waitingOnUser = ai.messages.some((m) => m.toolCalls?.some((c) => c.status === 'pending'))
      if (ai.panelOpen && !ai.floating && !ai.isBusy && !waitingOnUser) {
        chatAutoCollapsedRef.current = true
        ai.setPanelOpen(false)
      }
    } else if (chatAutoCollapsedRef.current) {
      chatAutoCollapsedRef.current = false
      if (!ai.panelOpen) ai.setPanelOpen(true)
    }
  }, [compactShell])

  useEffect(() => {
    if (!prSuccessMessage) return
    const id = setTimeout(() => clearPrSuccessMessage(), 5000)
    return () => clearTimeout(id)
  }, [prSuccessMessage, clearPrSuccessMessage])

  // External editors change files on disk — refresh when the window is focused
  // again, and lightly poll while visible so Changes stays in sync without
  // having to leave/re-open the repository.
  useEffect(() => {
    if (!currentRepoPath) return

    const STATUS_POLL_MS = 8000
    let pollId: ReturnType<typeof setInterval> | null = null
    let reading = 0

    function refreshFromDisk(): void {
      const { currentRepoPath: path, isBusy, refreshStatus } = useRepoStore.getState()
      if (!path || isBusy) return
      // Skip background polls while the document is hidden — focus handler
      // refreshes immediately when the window returns.
      if (document.visibilityState !== 'visible') return
      reading++
      void refreshStatus().finally(() => reading--)
    }

    // A status slower than the interval must not pile up on the previous one.
    function poll(): void {
      if (reading === 0) refreshFromDisk()
    }

    function startPolling(): void {
      if (pollId !== null) return
      pollId = setInterval(poll, STATUS_POLL_MS)
    }

    function stopPolling(): void {
      if (pollId === null) return
      clearInterval(pollId)
      pollId = null
    }

    function onFocus(): void {
      refreshFromDisk()
      void usePullRequestStore.getState().retrySession()
      startPolling()
    }

    function onBlur(): void {
      stopPolling()
    }

    function onVisibility(): void {
      if (document.visibilityState === 'visible') onFocus()
      else onBlur()
    }

    if (document.visibilityState === 'visible') startPolling()

    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      stopPolling()
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [currentRepoPath])

  // Lives here, not in the Messages view, so the program checks and warns from
  // the moment it starts: with no repository open, and on any tab. Signing in or
  // out changes whose invitations these are, so that checks again too.
  const prLogin = usePullRequestStore((s) => s.user?.login)
  const startScreenLogin = useGithubAuthStore((s) => s.user?.login)
  const refreshInbox = useInboxStore((s) => s.refresh)
  useEffect(() => {
    void refreshInbox()
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- prLogin and startScreenLogin are the triggers: signing in or out changes whose invitations these are
  }, [prLogin, startScreenLogin, refreshInbox])
  useEffect(() => {
    const id = setInterval(() => void refreshInbox(), INBOX_POLL_MS)
    const stopListening = window.api.app.onNotificationClicked(() => useRepoStore.getState().setView('messages'))
    return () => {
      clearInterval(id)
      stopListening()
    }
  }, [refreshInbox])

  if (welcomePending) return <WelcomeView />

  if (view === 'about') {
    return <AboutView />
  }

  // The chat's left edge resizes it, docked or out over the work.
  const resizeHandle = (className: string): JSX.Element => (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t.resizeAiChat}
      aria-valuemin={MIN_CHAT_WIDTH}
      aria-valuemax={MAX_CHAT_WIDTH}
      aria-valuenow={chatWidth}
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- an ARIA window splitter (separator with a value): focusable on purpose
      tabIndex={0}
      onPointerDown={handleChatResizeStart}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          setChatWidth((w) => Math.min(MAX_CHAT_WIDTH, w + 16))
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          setChatWidth((w) => Math.max(MIN_CHAT_WIDTH, w - 16))
        }
      }}
      // No divider: the panel's own surface sets it apart, and the grip only lights up under the pointer.
      className={`touch-none w-1 cursor-col-resize bg-transparent transition-colors hover:bg-command-blue/40 active:bg-command-blue/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-command-blue ${className}`}
    />
  )

  // Closed, the assistant waits on this edge; unpinned, the chat grows out of it over the work.
  const assistantEdge = (open: boolean): JSX.Element => (
    <AssistantEdge open={open} width={Math.min(Math.max(MIN_CHAT_WIDTH, chatWidth), window.innerWidth - 16)} label={t.aiChat}>
      {resizeHandle('absolute inset-y-0 left-0 z-10')}
      <AiChatView />
    </AssistantEdge>
  )

  const dockedChat = currentRepoPath !== null && panelOpen && !floating && !compactShell
  const overlayChat = panelOpen && (floating || compactShell)
  const menuFloats = compactShell || (dockedChat && tightWithChat)
  const menuShown = menuFloats ? menuPeek : menuOpen

  function toggleMenu(): void {
    if (menuFloats) {
      setMenuPeek(!menuPeek)
      return
    }
    setMenuOpen(!menuOpen)
    saveSideMenuOpen(!menuOpen)
  }

  const sideMenu = <SideMenu open={menuShown} floating={menuFloats} onToggle={toggleMenu} />

  if (!currentRepoPath) {
    return (
      <div className="app-frame">
        {sideMenu}
        <div className="app-panel">
          <main key={view} className="view-enter relative min-h-0 flex-1 overflow-hidden">
            {view === 'settings' ? <SettingsView /> : view === 'messages' ? <MessagesView /> : <InitialView />}
          </main>
          {/* Without a repository Gitin can still clone one or change the theme, but only with an AI that works. */}
          {aiConfigured && assistantEdge(panelOpen)}
        </div>
      </div>
    )
  }

  const errors = [error, prError].filter(Boolean) as string[]

  return (
    <div className="app-frame">
      {sideMenu}
      <div className="app-panel">
        <TopBar menuOpen={menuShown} onToggleMenu={toggleMenu} />
        {errors.map((message, index) => (
          <div
            key={`${index}-${message}`}
            role="alert"
            className="flex items-center gap-2 border-b border-danger-red/30 bg-danger-red-soft px-4 py-2 text-body text-danger-red"
          >
            <AlertCircle size={14} className="shrink-0" aria-hidden />
            <span className="flex-1 break-words">
              {message}
              <ErrorExplainButton error={message} />
            </span>
            <button
              type="button"
              className="hit-area rounded-sm p-1 text-danger-red transition-colors hover:bg-hover-overlay"
              onClick={() => {
                if (message === error) clearError()
                if (message === prError) clearPrError()
              }}
              aria-label={t.dismissError}
            >
              <X size={14} />
            </button>
          </div>
        ))}
        {prSuccessMessage && (
          <div
            role="status"
            className="flex items-center gap-2 border-b border-success-green/30 bg-success-green-soft px-4 py-2 text-body text-success-green"
          >
            <CheckCircle2 size={14} className="shrink-0" aria-hidden />
            <span className="flex-1 break-words">{prSuccessMessage}</span>
            <button
              type="button"
              className="hit-area rounded-sm p-1 text-success-green transition-colors hover:bg-hover-overlay"
              onClick={clearPrSuccessMessage}
              aria-label={t.dismissSuccess}
            >
              <X size={14} />
            </button>
          </div>
        )}
        <BranchStashBanner />
        {/* The chat and its island live on this area's right edge, below the top bar. */}
        <div className="relative flex min-h-0 flex-1">
          <main className="view-enter relative min-w-0 flex-1 overflow-hidden">
            <FileInsightPanel />
            {/* Keyed: a commit still running in one repository must not hold the button of the next. */}
            {view === 'changes' && <ChangesView key={currentRepoPath} />}
            {view === 'history' && <HistoryView />}
            {view === 'stash' && <StashesView />}
            {view === 'pullRequests' && <PullRequestsView />}
            {view === 'actions' && <ActionsView />}
            {view === 'collaborators' && <CollaboratorsView />}
            {view === 'dashboard' && <DashboardView />}
            {view === 'messages' && <MessagesView />}
            {view === 'settings' && <SettingsView />}
          </main>

          {dockedChat && (
            <>
              {resizeHandle('shrink-0')}
              <aside
                className="assistant-dock flex h-full shrink-0 flex-col overflow-hidden bg-obsidian-panel"
                style={{ width: Math.max(MIN_CHAT_WIDTH, chatWidth), minWidth: MIN_CHAT_WIDTH }}
                aria-label={t.aiChat}
              >
                <AiChatView />
              </aside>
            </>
          )}

          {assistantEdge(overlayChat)}
        </div>
      </div>

      <RebasePlannerDialog />
    </div>
  )
}

export default App
