import { useEffect, useId, useRef, useState } from 'react'
import {
  Bot,
  Check,
  ChevronRight,
  FileKey,
  FolderSync,
  FolderTree,
  GitPullRequest,
  HeartHandshake,
  IdCard,
  ListChecks,
  Stethoscope,
  Info,
  Languages,
  Monitor,
  Palette,
  ScanSearch,
  ShieldBan,
  ShieldCheck,
  SlidersHorizontal,
  Smile,
  TriangleAlert,
  UploadCloud
} from 'lucide-react'
import { useAppSettingsStore } from '../store/appSettingsStore'
import { useRepoStore } from '../store/repoStore'
import { DEFAULT_APP_SETTINGS, PROJECT_CO_AUTHOR_TRAILER } from '../../../shared/settings'
import type { SensitiveCheckMode, SensitiveKind } from '../../../shared/sensitiveFiles'
import SettingRow from '../components/settings/SettingRow'
import IdentityPanel from '../components/settings/IdentityPanel'
import AiRulesPanel from '../components/settings/AiRulesPanel'
import GitinPanel from '../components/settings/GitinPanel'
import GithubAccountSection from '../components/settings/GithubAccountSection'
import { LanguagePicker, PullRequestLayoutPicker, ThemePicker } from '../components/settings/ChoicePickers'
import DiagnosticsPanel from '../components/settings/DiagnosticsPanel'
import ReorganizeReposDialog from '../components/ReorganizeReposDialog'
import AiSettingsForm from '../components/AiSettingsForm'
import SegmentThumb from '../components/SegmentThumb'
import { AI_SETTINGS_SECTION_ID, useSettingsTabStore, type SettingsTab } from '../lib/openAiSettings'
import { NARROW_LAYOUT_QUERY, useMediaQuery } from '../lib/useMediaQuery'
import { loadPullRequestLayout, savePullRequestLayout } from '../lib/pullRequestList'
import { useT } from '../lib/i18n'



function GeneralPanel(): JSX.Element {
  const settings = useAppSettingsStore((s) => s.settings)
  const updateSettings = useAppSettingsStore((s) => s.updateSettings)
  const setView = useRepoStore((s) => s.setView)
  const t = useT().settings
  const [reorganizeOpen, setReorganizeOpen] = useState(false)

  return (
    <>
      <GithubAccountSection />

      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">{t.commit.heading}</h2>
        <div className="settings-group">
        <SettingRow
          icon={UploadCloud}
          tone="blue"
          label={t.commit.autoPush}
          description={t.commit.autoPushHint}
          checked={settings?.commitAndPush ?? false}
          onChange={(checked) => updateSettings({ commitAndPush: checked })}
        />
        <SettingRow
          icon={HeartHandshake}
          tone="orange"
          label={t.commit.coAuthor}
          description={t.commit.coAuthorHint}
          checked={settings?.coAuthorProject ?? false}
          onChange={(checked) => updateSettings({ coAuthorProject: checked })}
        >
          {/* The exact trailer, so nobody has to guess what goes into their commits. */}
          <p className="mt-2 text-label font-normal text-tertiary-text">{t.commit.coAuthorPreview}</p>
          <code
            className={`mt-1 block truncate rounded-md border border-default-border bg-midnight-base px-2.5 py-1.5 font-mono text-caption transition-opacity duration-200 ${
              (settings?.coAuthorProject ?? false) ? 'text-primary-text' : 'text-tertiary-text line-through'
            }`}
            title={PROJECT_CO_AUTHOR_TRAILER}
          >
            {PROJECT_CO_AUTHOR_TRAILER}
          </code>
        </SettingRow>
        </div>
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">{t.clone.heading}</h2>
        <div className="settings-group">
          <SettingRow
            icon={FolderTree}
            tone="green"
            label={t.clone.organizeByOwner}
            description={t.clone.organizeByOwnerHint}
            checked={settings?.cloneOrganizeByOwner ?? false}
            onChange={(checked) => updateSettings({ cloneOrganizeByOwner: checked })}
          />
          <div className="settings-row flex items-center gap-3.5">
            <span className="settings-icon is-blue">
              <FolderSync size={16} aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-body font-semibold text-primary-text">{t.reorganize.rowLabel}</div>
              <p className="mt-0.5 text-caption text-secondary-text">{t.reorganize.rowHint}</p>
            </div>
            <button type="button" onClick={() => setReorganizeOpen(true)} className="btn-secondary shrink-0">
              {t.reorganize.open}
            </button>
          </div>
        </div>
        <ReorganizeReposDialog open={reorganizeOpen} onClose={() => setReorganizeOpen(false)} />
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">{t.app.heading}</h2>
        <div className="settings-group">
          <button type="button" onClick={() => setView('about')} className="settings-row settings-link flex w-full items-center gap-3.5 text-left">
            <span className="settings-icon is-neutral">
              <Info size={16} aria-hidden />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-body font-semibold text-primary-text">{t.app.about}</span>
              <span className="text-caption text-secondary-text">{t.app.aboutHint}</span>
            </span>
            <ChevronRight size={16} className="shrink-0 text-tertiary-text" aria-hidden />
          </button>
        </div>
      </section>
    </>
  )
}

function AppearancePanel(): JSX.Element {
  const settings = useAppSettingsStore((s) => s.settings)
  const updateSettings = useAppSettingsStore((s) => s.updateSettings)
  const [prLayout, setPrLayout] = useState(loadPullRequestLayout)
  const t = useT().settings.appearance

  return (
    <>
      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">
          <Monitor size={14} aria-hidden /> {t.theme}
        </h2>
        <ThemePicker value={settings?.colorScheme ?? 'system'} onChange={(colorScheme) => void updateSettings({ colorScheme })} />
        <p className="text-caption text-tertiary-text">{t.themeHint}</p>
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">
          <Languages size={14} aria-hidden /> {t.language}
        </h2>
        <LanguagePicker value={settings?.language ?? 'system'} onChange={(language) => void updateSettings({ language })} />
        <p className="text-caption text-tertiary-text">{t.languageHint}</p>
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">
          <GitPullRequest size={14} aria-hidden /> {t.prLayout}
        </h2>
        <PullRequestLayoutPicker
          value={prLayout}
          onChange={(layout) => {
            savePullRequestLayout(layout)
            setPrLayout(layout)
          }}
        />
      </section>
    </>
  )
}

const CHECKED_NAMES = ['.env', '.env.*', '*.pem', '*.key', '*.ppk', 'id_rsa', 'id_ed25519', '*.p12', '*.pfx', '*.jks', 'credentials.json', 'secrets.yml', '.git-credentials', '.netrc']
const CHECKED_CONTENT: SensitiveKind[] = [
  'privateKey',
  'githubToken',
  'gitlabToken',
  'awsKey',
  'openaiKey',
  'anthropicKey',
  'googleKey',
  'slackToken',
  'stripeKey',
  'npmToken',
  'genericSecret'
]

function SecurityPanel(): JSX.Element {
  const settings = useAppSettingsStore((s) => s.settings)
  const updateSettings = useAppSettingsStore((s) => s.updateSettings)
  const all = useT()
  const t = all.settings.security
  const enabled = settings?.sensitiveCheck ?? DEFAULT_APP_SETTINGS.sensitiveCheck
  const mode = settings?.sensitiveCheckMode ?? DEFAULT_APP_SETTINGS.sensitiveCheckMode

  const modes: { value: SensitiveCheckMode; icon: typeof UploadCloud; label: string; hint: string; tone: string }[] = [
    { value: 'warn', icon: TriangleAlert, label: t.warn, hint: t.warnHint, tone: 'text-warning-amber' },
    { value: 'block', icon: ShieldBan, label: t.block, hint: t.blockHint, tone: 'text-danger-red' }
  ]

  return (
    <>
      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">{t.heading}</h2>
        <div className="settings-group">
          <SettingRow
            icon={ShieldCheck}
            tone="green"
            label={t.check}
            description={t.checkHint}
            checked={enabled}
            onChange={(checked) => updateSettings({ sensitiveCheck: checked })}
          />
        </div>
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">{t.modeHeading}</h2>
        <div role="radiogroup" aria-label={t.modeAria} aria-disabled={!enabled} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {modes.map((option) => {
            const Icon = option.icon
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={mode === option.value}
                disabled={!enabled}
                onClick={() => updateSettings({ sensitiveCheckMode: option.value })}
                className="choice-tile is-compact text-left"
              >
                <span className="flex items-start justify-between gap-2">
                  <Icon size={20} className={option.tone} aria-hidden />
                  <span className="choice-check" aria-hidden>
                    <Check size={11} strokeWidth={3} />
                  </span>
                </span>
                <span className="mt-3 block text-body font-semibold text-primary-text">{option.label}</span>
                <span className="mt-0.5 block text-caption text-secondary-text">{option.hint}</span>
              </button>
            )
          })}
        </div>
        {!enabled && <p className="text-caption text-tertiary-text">{t.offHint}</p>}
      </section>

      <section className="flex flex-col gap-2.5">
        <h2 className="settings-heading">{t.coverageHeading}</h2>
        <div className="settings-group">
          <div className="settings-row flex items-start gap-3.5">
            <span className="settings-icon is-neutral">
              <FileKey size={16} aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-body font-semibold text-primary-text">{t.byName}</div>
              <ul className="mt-2 flex flex-wrap gap-1.5">
                {CHECKED_NAMES.map((name) => (
                  <li key={name} className="rounded-sm border border-default-border bg-midnight-base px-2 py-0.5 font-mono text-caption text-primary-text">
                    {name}
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <div className="settings-row flex items-start gap-3.5">
            <span className="settings-icon is-neutral">
              <ScanSearch size={16} aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-body font-semibold text-primary-text">{t.byContent}</div>
              <ul className="mt-2 flex flex-wrap gap-1.5">
                {CHECKED_CONTENT.map((kind) => (
                  <li key={kind} className="rounded-sm border border-default-border bg-coal-raised px-2 py-0.5 text-caption text-secondary-text">
                    {all.security.kinds[kind]}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
        <p className="text-caption text-tertiary-text">{t.exempt}</p>
      </section>
    </>
  )
}

const TABS: { id: SettingsTab; icon: typeof UploadCloud }[] = [
  { id: 'general', icon: SlidersHorizontal },
  { id: 'identity', icon: IdCard },
  { id: 'ai', icon: Bot },
  { id: 'aiRules', icon: ListChecks },
  { id: 'gitin', icon: Smile },
  { id: 'appearance', icon: Palette },
  { id: 'security', icon: ShieldCheck },
  { id: 'diagnostics', icon: Stethoscope }
]

function SettingsView(): JSX.Element {
  const loadSettings = useAppSettingsStore((s) => s.loadSettings)
  const tab = useSettingsTabStore((s) => s.tab)
  const setTab = useSettingsTabStore((s) => s.setTab)
  const narrow = useMediaQuery(NARROW_LAYOUT_QUERY)
  const baseId = useId()
  const tabRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({})
  const t = useT().settings

  // `hint` is the short line under each tab; `description` heads the panel
  // only when the narrow tab strip has no room for hints.
  const tabText: Record<SettingsTab, { label: string; hint: string; description: string }> = {
    general: { label: t.tabs.general, hint: t.tabs.generalHint, description: t.tabs.generalHint },
    ai: { label: t.tabs.ai, hint: t.tabs.aiHint, description: t.ai.hint },
    appearance: { label: t.tabs.appearance, hint: t.tabs.appearanceHint, description: t.tabs.appearanceHint },
    security: { label: t.tabs.security, hint: t.tabs.securityHint, description: t.tabs.securityHint },
    identity: { label: t.tabs.identity, hint: t.tabs.identityHint, description: t.tabs.identityHint },
    aiRules: { label: t.tabs.aiRules, hint: t.tabs.aiRulesHint, description: t.tabs.aiRulesHint },
    gitin: { label: t.tabs.gitin, hint: t.tabs.gitinHint, description: t.tabs.gitinHint },
    diagnostics: { label: t.tabs.diagnostics, hint: t.tabs.diagnosticsHint, description: t.tabs.diagnosticsHint }
  }

  useEffect(() => {
    loadSettings()
  }, [loadSettings])

  // Arrow keys move between tabs and select them (automatic activation);
  // Home/End jump to the ends.
  function handleTabKeyDown(e: React.KeyboardEvent): void {
    const prev = narrow ? 'ArrowLeft' : 'ArrowUp'
    const next = narrow ? 'ArrowRight' : 'ArrowDown'
    const index = TABS.findIndex((x) => x.id === tab)
    let target: number | null = null
    if (e.key === prev) target = (index - 1 + TABS.length) % TABS.length
    else if (e.key === next) target = (index + 1) % TABS.length
    else if (e.key === 'Home') target = 0
    else if (e.key === 'End') target = TABS.length - 1
    if (target === null) return
    e.preventDefault()
    const id = TABS[target].id
    setTab(id)
    tabRefs.current[id]?.focus()
  }

  const tabId = (id: SettingsTab): string => `${baseId}-tab-${id}`
  const panelId = `${baseId}-panel`

  return (
    <div className="h-full overflow-y-auto [scrollbar-gutter:stable]">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-7 px-8 pb-24 pt-6">
        <h1 className="flex items-center gap-2.5 text-headline font-semibold text-primary-text">
          {t.title}
        </h1>

        {/* Tabs on the left with the panel beside them, so the page uses the
            window's width instead of one long column; a top strip when narrow. */}
        <div className={narrow ? 'flex flex-col gap-6' : 'grid grid-cols-[264px_minmax(0,1fr)] items-start gap-8'}>
          <div
            role="tablist"
            tabIndex={-1}
            aria-label={t.tabs.label}
            aria-orientation={narrow ? 'horizontal' : 'vertical'}
            onKeyDown={handleTabKeyDown}
            className={narrow ? 'flex flex-wrap gap-1.5' : 'sticky top-0 flex flex-col gap-1'}
          >
            {!narrow && <SegmentThumb activeKey={tab} vertical />}
            {TABS.map(({ id, icon: Icon }) => {
              const selected = tab === id
              const tabProps = {
                ref: (el: HTMLButtonElement | null) => {
                  tabRefs.current[id] = el
                },
                id: tabId(id),
                type: 'button' as const,
                role: 'tab',
                'aria-selected': selected,
                'aria-controls': panelId,
                tabIndex: selected ? 0 : -1,
                onClick: () => setTab(id)
              }
              return narrow ? (
                <button
                  key={id}
                  {...tabProps}
                  aria-current={selected ? 'page' : undefined}
                  className={`run-chip ${selected ? 'is-on' : ''}`}
                >
                  <Icon size={13} aria-hidden />
                  {tabText[id].label}
                </button>
              ) : (
                <button key={id} {...tabProps} className={`list-row w-full gap-3 py-2.5 pl-3 text-left ${selected ? 'is-selected' : ''}`}>
                  <span
                    className={`flex size-8 shrink-0 items-center justify-center rounded-md border transition-colors duration-200 ${
                      selected
                        ? 'border-command-blue/30 bg-command-blue-soft text-command-blue'
                        : 'border-default-border bg-coal-raised text-secondary-text'
                    }`}
                  >
                    <Icon size={16} aria-hidden />
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className={`text-body font-medium ${selected ? 'text-primary-text' : 'text-secondary-text'}`}>
                      {tabText[id].label}
                    </span>
                    <span className="truncate text-caption text-tertiary-text">{tabText[id].hint}</span>
                  </span>
                </button>
              )
            })}
          </div>

          {/* Remounted per tab so .view-enter replays its entrance. */}
          <div
            key={tab}
            id={panelId}
            role="tabpanel"
            aria-labelledby={tabId(tab)}
            className="view-enter flex min-w-0 max-w-2xl flex-col gap-6 [&_p]:max-w-[60ch]"
          >
            {/* Wide: the selected tab beside the panel already names it and says
                what it holds, so the panel starts straight with its content.
                Narrow: the tab strip shows names only, so the description stays. */}
            {narrow && <p className="text-caption text-secondary-text">{tabText[tab].description}</p>}

            {tab === 'general' && <GeneralPanel />}
            {tab === 'ai' && (
              <section id={AI_SETTINGS_SECTION_ID}>
                <AiSettingsForm />
              </section>
            )}
            {tab === 'gitin' && <GitinPanel />}
            {tab === 'appearance' && <AppearancePanel />}
            {tab === 'security' && <SecurityPanel />}
            {tab === 'identity' && <IdentityPanel />}
            {tab === 'aiRules' && <AiRulesPanel />}
            {tab === 'diagnostics' && <DiagnosticsPanel />}
          </div>
        </div>
      </div>
    </div>
  )
}

export default SettingsView
