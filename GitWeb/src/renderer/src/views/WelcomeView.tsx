import { useEffect, useState } from 'react'
import {
  Bell,
  Check,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderDown,
  GitBranch,
  GitPullRequest,
  Info,
  KeyRound,
  LoaderCircle,
  SquareTerminal,
  X
} from 'lucide-react'
import { GitinFace } from '../components/Gitin'
import GithubAccountSection from '../components/settings/GithubAccountSection'
import { useGithubAuthStore } from '../store/githubAuthStore'
import { AiChoiceTile, GitinLookPicker, LanguagePicker, ThemePicker } from '../components/settings/ChoicePickers'
import { useAppSettingsStore } from '../store/appSettingsStore'
import { useRepoStore } from '../store/repoStore'
import { credentialKey, isAiConfigured, KEYLESS_PROVIDERS, useAiStore } from '../store/aiStore'
import { apiProviderOptions, providerName } from '../lib/ai/providerOptions'
import { rememberCloneBaseFolder } from '../lib/cloneDestination'
import { useLocale, useT } from '../lib/i18n'
import { DEFAULT_APP_SETTINGS } from '../../../shared/settings'
import { HARNESS_NAMES, type AiProvider, type AiSettings, type DetectedHarness } from '../../../shared/ai'
import { LOCALE_NATIVE_NAMES } from '../../../shared/i18n/locales'
import type { BaseFolderCheck } from '../../../shared/baseFolder'

type Step = 'language' | 'theme' | 'folder' | 'github' | 'ai' | 'gitin' | 'done'
type AiTest = { state: 'idle' } | { state: 'testing' } | { state: 'ok' } | { state: 'failed'; message: string }

function CheckLine({ tone, children }: { tone: 'ok' | 'bad' | 'info'; children: string }): JSX.Element {
  const Icon = tone === 'ok' ? Check : tone === 'bad' ? X : Info
  return (
    <div className="welcome-check">
      <span className={`welcome-dot is-${tone}`}>
        <Icon size={13} strokeWidth={2.5} aria-hidden />
      </span>
      {children}
    </div>
  )
}

/** First run only (settings.welcomePending): language, theme, the repositories folder, the AI and Gitin's look. */
export default function WelcomeView(): JSX.Element {
  const t = useT().welcome
  const tAi = useT().aiSettings
  // A server address is a job for Settings: here, only the providers a key is enough for.
  const keyProviders = apiProviderOptions(tAi).filter((p) => !KEYLESS_PROVIDERS.has(p.value))
  const tAppearance = useT().settings.appearance
  const locale = useLocale()
  const settings = useAppSettingsStore((s) => s.settings) ?? DEFAULT_APP_SETTINGS
  const updateSettings = useAppSettingsStore((s) => s.updateSettings)
  const addRecentRepositories = useRepoStore((s) => s.addRecentRepositories)
  const githubUser = useGithubAuthStore((s) => s.user)

  const [index, setIndex] = useState(0)
  const [direction, setDirection] = useState<1 | -1>(1)
  const [aiTest, setAiTest] = useState<AiTest>({ state: 'idle' })
  const aiReady = aiTest.state === 'ok'
  const steps: Step[] = ['language', 'theme', 'folder', 'github', 'ai', ...(aiReady ? (['gitin'] as const) : []), 'done']
  const step = steps[index]

  // Folder
  const [folder, setFolder] = useState<string | null>(settings.lastCloneBaseFolder)
  const [check, setCheck] = useState<BaseFolderCheck | null>(null)
  // Shown only while the folder it was about is still the one chosen.
  const [folderError, setFolderError] = useState<{ folder: string; message: string } | null>(null)
  const [savingFolder, setSavingFolder] = useState(false)
  useEffect(() => {
    if (folder === null) void window.api.baseFolder.suggest().then(setFolder)
  }, [folder])
  // Checked again each time the step opens: the folder may have changed meanwhile.
  const onFolderStep = step === 'folder'
  useEffect(() => {
    if (folder === null || !onFolderStep) return
    let stale = false
    // oxlint-disable-next-line react/set-state-in-effect -- clears the previous folder's checks while the new ones run
    setCheck(null)
    void window.api.baseFolder.inspect(folder).then((result) => {
      if (!stale) setCheck(result)
    })
    return () => {
      stale = true
    }
  }, [folder, onFolderStep])
  const folderOk = Boolean(check && check.writable && !check.notFolder && !check.isRepository)

  // AI
  const [harnesses, setHarnesses] = useState<DetectedHarness[] | null>(null)
  const [choice, setChoice] = useState<AiProvider | 'key' | null>(null)
  const [keyProvider, setKeyProvider] = useState<AiProvider>('openai')
  const [keyDraft, setKeyDraft] = useState('')
  // What the AI settings were before this screen, put back if the user leaves it for later.
  const [original, setOriginal] = useState<AiSettings | null>(null)
  const activeProvider = useAiStore((s) => s.settings?.activeProvider)
  useEffect(() => {
    void window.api.ai
      .detectHarnesses()
      .then(setHarnesses)
      .catch(() => setHarnesses([]))
    void (async () => {
      if (!useAiStore.getState().settings) await useAiStore.getState().loadSettings()
      setOriginal(useAiStore.getState().settings)
    })()
  }, [])

  /**
   * The test reads the saved settings and key, so the choice is saved first. One
   * that doesn't work is undone (`undoKey` puts the key back first), so a closed
   * app never keeps a half-set AI that looks ready.
   */
  async function testAi(provider: AiProvider, undoKey?: () => Promise<void>): Promise<void> {
    const base = useAiStore.getState().settings ?? original
    if (!base) return
    setAiTest({ state: 'testing' })
    let ready = false
    try {
      await useAiStore.getState().saveSettings({ ...base, activeProvider: provider })
      await useAiStore.getState().testConnection()
      const { testResult: result, settings, apiKey } = useAiStore.getState()
      // Ready means Gitin can use it: a provider with no model (OpenRouter) answers the test but not the chat.
      ready = Boolean(result?.ok) && isAiConfigured(settings, apiKey)
      setAiTest(
        result?.ok
          ? ready
            ? { state: 'ok' }
            : { state: 'failed', message: t.needsModel }
          : {
              state: 'failed',
              message: result && !result.ok ? result.message : ''
            }
      )
    } catch (err) {
      setAiTest({
        state: 'failed',
        message: err instanceof Error ? err.message : String(err)
      })
    }
    if (ready) return
    await undoKey?.()
    if (original) await useAiStore.getState().saveSettings(original)
  }

  function pickHarness(id: AiProvider): void {
    setChoice(id)
    void testAi(id)
  }

  async function testKey(): Promise<void> {
    const key = credentialKey(keyProvider)
    // One that can no longer be read is as good as none.
    const previous = await window.api.secrets.get(key).catch(() => null)
    await window.api.secrets.save(key, keyDraft.trim())
    await testAi(keyProvider, () => (previous ? window.api.secrets.save(key, previous) : window.api.secrets.delete(key)))
  }

  async function leaveAiForLater(): Promise<void> {
    if (original) await useAiStore.getState().saveSettings(original)
    setChoice(null)
    setAiTest({ state: 'idle' })
    go(1)
  }

  function go(delta: 1 | -1): void {
    setDirection(delta)
    setIndex((i) => Math.max(0, Math.min(steps.length - 1, i + delta)))
  }

  async function next(): Promise<void> {
    if (step === 'language' && settings.language === 'system') await updateSettings({ language: locale })
    if (step === 'folder' && check && folder) {
      setSavingFolder(true)
      try {
        if (!check.exists) await window.api.baseFolder.create(check.path)
        await updateSettings(rememberCloneBaseFolder(check.path, settings.cloneBaseFolders))
        if (check.repositories.length > 0) await addRecentRepositories(check.repositories)
      } catch (err) {
        setFolderError({ folder, message: err instanceof Error ? err.message : String(err) })
        return
      } finally {
        setSavingFolder(false)
      }
    }
    go(1)
  }

  async function chooseFolder(): Promise<void> {
    const picked = await window.api.dialogs.openDirectory()
    if (picked) setFolder(picked)
  }

  const status = (id: AiProvider | 'key'): JSX.Element | null => {
    if (choice !== id || aiTest.state === 'idle') return null
    if (aiTest.state === 'testing')
      return (
        <span className="welcome-status">
          <LoaderCircle size={13} className="animate-spin" aria-hidden /> {t.testing}
        </span>
      )
    if (aiTest.state === 'ok')
      return (
        <span className="welcome-status is-ok">
          <Check size={13} strokeWidth={2.5} aria-hidden /> {t.works}
        </span>
      )
    return (
      <span className="welcome-status is-bad" title={aiTest.message}>
        <X size={13} strokeWidth={2.5} aria-hidden /> {aiTest.message}
      </span>
    )
  }

  const aiTile = (id: AiProvider | 'key', icon: JSX.Element, name: string, detail: string, onPick: () => void): JSX.Element => (
    <AiChoiceTile
      key={id}
      checked={choice === id}
      icon={icon}
      name={name}
      detail={status(id) ?? detail}
      disabled={aiTest.state === 'testing'}
      onPick={onPick}
    />
  )

  let body: JSX.Element
  if (step === 'language') {
    body = (
      <>
        <h1 className="welcome-title">{t.languageTitle}</h1>
        <p className="welcome-hint">{t.languageHint}</p>
        <div className="welcome-body welcome-language">
          <LanguagePicker
            withSystem={false}
            value={settings.language === 'system' ? locale : settings.language}
            onChange={(language) => void updateSettings({ language })}
          />
        </div>
      </>
    )
  } else if (step === 'theme') {
    body = (
      <>
        <h1 className="welcome-title">{t.themeTitle}</h1>
        <p className="welcome-hint">{t.themeHint}</p>
        <div className="welcome-body">
          <ThemePicker value={settings.colorScheme} onChange={(colorScheme) => void updateSettings({ colorScheme })} />
        </div>
      </>
    )
  } else if (step === 'folder') {
    body = (
      <>
        <h1 className="welcome-title">{t.folderTitle}</h1>
        <p className="welcome-hint">{t.folderHint}</p>
        <div className="welcome-body">
          <div className="welcome-path">
            <Folder size={16} aria-hidden />
            <span className="min-w-0 flex-1 truncate" title={folder ?? ''}>
              {folder ?? ''}
            </span>
            <button type="button" className="btn-secondary" onClick={() => void chooseFolder()}>
              {t.choose}
            </button>
          </div>
          <div className="welcome-checks" aria-live="polite">
            {!check ? (
              <div className="welcome-check">
                <span className="welcome-dot">
                  <LoaderCircle size={13} className="animate-spin" aria-hidden />
                </span>
                {t.checking}
              </div>
            ) : check.notFolder ? (
              <CheckLine tone="bad">{t.notFolder}</CheckLine>
            ) : (
              <>
                {check.exists ? <CheckLine tone="ok">{t.exists}</CheckLine> : <CheckLine tone="info">{t.willCreate}</CheckLine>}
                {check.writable ? (
                  <CheckLine tone="ok">{t.writable}</CheckLine>
                ) : (
                  <CheckLine tone="bad">{t.notWritable}</CheckLine>
                )}
                {check.isRepository ? (
                  <CheckLine tone="bad">{t.isRepository}</CheckLine>
                ) : check.exists && check.writable ? (
                  <CheckLine tone="info">
                    {check.repositories.length > 0 ? t.found(check.repositories.length) : t.empty}
                  </CheckLine>
                ) : null}
                {folderError?.folder === folder && <CheckLine tone="bad">{folderError.message}</CheckLine>}
              </>
            )}
          </div>
        </div>
      </>
    )
  } else if (step === 'github') {
    const perkIcons = [FolderDown, GitPullRequest, Bell]
    body = (
      <>
        <h1 className="welcome-title">{t.githubTitle}</h1>
        <p className="welcome-hint">{t.githubHint}</p>
        <div className="welcome-body">
          <ul className="welcome-perks">
            {t.githubPerks.map((perk, i) => {
              const Icon = perkIcons[i]
              return (
                <li key={perk}>
                  <Icon size={15} aria-hidden /> {perk}
                </li>
              )
            })}
          </ul>
          <GithubAccountSection heading={false} />
        </div>
      </>
    )
  } else if (step === 'ai') {
    body = (
      <>
        <h1 className="welcome-title">{t.aiTitle}</h1>
        <p className="welcome-hint">{t.aiHint}</p>
        <div className="welcome-body flex flex-col gap-3" role="radiogroup" aria-label={t.aiTitle}>
          {harnesses === null ? (
            <div className="welcome-check">
              <span className="welcome-dot">
                <LoaderCircle size={13} className="animate-spin" aria-hidden />
              </span>
              {tAi.detecting}
            </div>
          ) : (
            harnesses.length > 0 && (
              <>
                <p className="welcome-section">{tAi.detected}</p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {harnesses.map((h) =>
                    aiTile(h.id, <SquareTerminal size={18} aria-hidden />, HARNESS_NAMES[h.id], h.version, () =>
                      pickHarness(h.id)
                    )
                  )}
                </div>
              </>
            )
          )}
          {aiTile('key', <KeyRound size={18} aria-hidden />, tAi.useApiKey, t.apiKeyHint, () => {
            setChoice('key')
            setAiTest({ state: 'idle' })
          })}
          {choice === 'key' && (
            <form
              className="welcome-key"
              onSubmit={(e) => {
                e.preventDefault()
                void testKey()
              }}
            >
              <select
                aria-label={t.providerAria}
                value={keyProvider}
                onChange={(e) => setKeyProvider(e.target.value as AiProvider)}
                className="field"
              >
                {keyProviders.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <input
                type="password"
                aria-label={t.keyAria}
                placeholder={t.keyPlaceholder}
                value={keyDraft}
                onChange={(e) => setKeyDraft(e.target.value)}
                className="field"
              />
              <button type="submit" className="btn-secondary" disabled={!keyDraft.trim() || aiTest.state === 'testing'}>
                {t.test}
              </button>
            </form>
          )}
        </div>
      </>
    )
  } else if (step === 'gitin') {
    body = (
      <div className="welcome-center">
        <div className="welcome-hero">
          <GitinFace size={96} gaze live />
        </div>
        <h1 className="welcome-title">{t.gitinTitle}</h1>
        <p className="welcome-hint">{t.gitinHint}</p>
        <div className="welcome-body w-full">
          <GitinLookPicker value={settings.gitinLook} onChange={(gitinLook) => void updateSettings({ gitinLook })} />
        </div>
      </div>
    )
  } else {
    const theme = {
      system: tAppearance.themeSystem,
      dark: tAppearance.themeDark,
      light: tAppearance.themeLight
    }[settings.colorScheme]
    body = (
      <div className="welcome-center">
        <div className="welcome-hero">
          {aiReady ? (
            <GitinFace size={96} gaze live happy />
          ) : (
            <span className="welcome-done-mark">
              <Check size={30} strokeWidth={2.5} aria-hidden />
            </span>
          )}
        </div>
        <h1 className="welcome-title">{t.doneTitle}</h1>
        <p className="welcome-hint">{aiReady ? t.doneWithAi : t.doneWithoutAi}</p>
        <div className="welcome-summary">
          <span>{LOCALE_NATIVE_NAMES[settings.language === 'system' ? locale : settings.language]}</span>
          <span>{theme}</span>
          {githubUser && <span>@{githubUser.login}</span>}
          {settings.lastCloneBaseFolder && <span>{settings.lastCloneBaseFolder}</span>}
          {aiReady && activeProvider && <span>{providerName(tAi, activeProvider)}</span>}
        </div>
      </div>
    )
  }

  const last = step === 'done'
  const canGoOn = step === 'folder' ? folderOk && !savingFolder : step === 'ai' ? aiReady : true

  return (
    <div className="welcome">
      <span className="welcome-brand">
        <span className="welcome-logo">
          <GitBranch size={13} aria-hidden />
        </span>
        OpenGitDesktop
      </span>

      <div className="welcome-frame">
        <span
          className="welcome-rail"
          role="progressbar"
          aria-valuemin={1}
          aria-valuemax={steps.length}
          aria-valuenow={index + 1}
          aria-label={t.progressAria(index + 1, steps.length)}
        >
          {steps.map((s, i) => (
            <i key={s} className={i === index ? 'is-on' : i < index ? 'is-done' : undefined} />
          ))}
        </span>

        <main className="welcome-stage">
          <div key={step} className={`welcome-card ${direction < 0 ? 'is-back' : ''}`}>
            {body}
          </div>
        </main>

        <footer className={`welcome-foot ${index > 0 && !last ? '' : 'is-single'}`}>
          {index > 0 && !last && (
            <>
              <button type="button" className="btn-ghost" onClick={() => go(-1)}>
                <ChevronLeft size={15} aria-hidden /> {t.back}
              </button>
              <span className="flex-1" />
            </>
          )}
          {step === 'github' && !githubUser ? (
            <button type="button" className="btn-ghost" onClick={() => go(1)}>
              {t.later}
            </button>
          ) : step === 'ai' && !aiReady ? (
            <button
              type="button"
              className="btn-ghost"
              disabled={aiTest.state === 'testing'}
              onClick={() => void leaveAiForLater()}
            >
              {t.later}
            </button>
          ) : last ? (
            <button type="button" className="btn-primary" onClick={() => void updateSettings({ welcomePending: false })}>
              {t.start}
            </button>
          ) : (
            <button type="button" className="btn-primary" disabled={!canGoOn} onClick={() => void next()}>
              {t.next} <ChevronRight size={15} aria-hidden />
            </button>
          )}
        </footer>
      </div>
    </div>
  )
}
