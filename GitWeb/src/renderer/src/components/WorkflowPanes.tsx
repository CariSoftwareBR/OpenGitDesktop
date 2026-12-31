import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { CircleCheck, CircleX, ExternalLink, FileCode2, Loader2, Pause, Pencil, Play, Plus, RefreshCw, Undo2 } from 'lucide-react'
import type { Workflow, WorkflowCheck, WorkflowDispatchForm } from '../../../shared/github'
import { useActionsStore, WORKFLOWS_DIR, type WorkflowEntry } from '../store/actionsStore'
import { usePullRequestStore } from '../store/pullRequestStore'
import { useRepoStore } from '../store/repoStore'
import { isAiConfigured, useAiStore } from '../store/aiStore'
import { useWorkflowDraftStore } from '../store/workflowDraftStore'
import { changedLineNumbers } from '../../../shared/patch'
import { usesCrlf, withLineEndings } from '../lib/lineEndings'
import { useT } from '../lib/i18n'
import { WORKFLOW_TEMPLATES, workflowFileName, type WorkflowTemplateId } from '../lib/workflowTemplates'
import { draftWorkflow } from '../lib/ai/workflowDraft'
import EmptyState from './EmptyState'
import Combobox from './Combobox'
import Switch from './Switch'
import ConfirmDialog from './ConfirmDialog'
import SegmentThumb from './SegmentThumb'
import { GitinFace } from './Gitin'

const ORIGIN_PREFIX = 'origin/'
const TEMPLATE_IDS: WorkflowTemplateId[] = ['node', 'manual', 'schedule', 'blank']
/** How long typing pauses before the file is checked again. */
const CHECK_DELAY_MS = 350
const EDITOR_LINE_HEIGHT = 20
/** The text area's top padding (py-2), where line 1 starts. */
const EDITOR_PAD_Y = 8

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Tone of a workflow, in the pull request colors: active green, disabled neutral, not on GitHub yet blue. */
function toneOf(entry: WorkflowEntry): string {
  if (!entry.workflow) return 'is-merged'
  return entry.workflow.state === 'active' ? 'is-open' : 'is-draft'
}

function StatePill({ entry }: { entry: WorkflowEntry }): JSX.Element {
  const t = useT().actions
  const label = !entry.workflow ? t.workflowLocalOnly : entry.workflow.state === 'active' ? t.workflowActive : t.workflowDisabledState
  return <span className={`pr-state ${toneOf(entry)}`}>{label}</span>
}

/** Why the list has nothing in it: still loading, failed, or no workflow yet. */
export function WorkflowsNotice({ onNew }: { onNew: () => void }): JSX.Element {
  const t = useT().actions
  const workflows = useActionsStore((s) => s.workflows)
  const error = useActionsStore((s) => s.workflowsError)
  const loadWorkflows = useActionsStore((s) => s.loadWorkflows)

  if (error && !workflows) {
    return (
      <EmptyState icon={CircleX} tone="danger" title={t.workflowsFailedTitle} hint={error}>
        <button type="button" onClick={() => void loadWorkflows()} className="btn-secondary mt-3">
          {t.retry}
        </button>
      </EmptyState>
    )
  }
  if (!workflows) {
    return (
      <p className="flex items-center justify-center gap-2 text-caption text-tertiary-text">
        <Loader2 size={14} className="animate-spin" aria-hidden /> {t.workflowsLoading}
      </p>
    )
  }
  return (
    <EmptyState icon={FileCode2} tone="command" title={t.noWorkflowsTitle} hint={t.noWorkflowsHint}>
      <button type="button" onClick={onNew} className="btn-secondary mt-3">
        <Plus size={14} aria-hidden /> {t.newWorkflow}
      </button>
    </EmptyState>
  )
}

export function WorkflowList({
  onSelect,
  onNew,
  showNotice
}: {
  onSelect: (path: string) => void
  onNew: () => void
  /** False while the pane beside it shows the notice. */
  showNotice: boolean
}): JSX.Element {
  const t = useT().actions
  const workflows = useActionsStore((s) => s.workflows)
  const loading = useActionsStore((s) => s.workflowsLoading)
  const selected = useActionsStore((s) => s.selectedWorkflowPath)
  const loadWorkflows = useActionsStore((s) => s.loadWorkflows)

  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-default-border px-4 py-2.5">
        <span className="text-caption text-tertiary-text">{workflows ? t.workflowCount(workflows.length) : ''}</span>
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => void loadWorkflows()} disabled={loading} className="btn-ghost size-8 px-0" aria-label={t.refreshWorkflows} title={t.refresh}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : undefined} aria-hidden />
          </button>
          <button type="button" onClick={onNew} className="btn-primary h-8 px-3 text-caption">
            <Plus size={14} aria-hidden /> {t.newWorkflowShort}
          </button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {!workflows?.length ? (
          showNotice && (
            <div className="py-10">
              <WorkflowsNotice onNew={onNew} />
            </div>
          )
        ) : (
          <ul className="flex flex-col gap-0.5">
            {workflows.map((entry) => (
              <li key={entry.path}>
                <button
                  type="button"
                  onClick={() => onSelect(entry.path)}
                  className={`list-row w-full items-start gap-3 px-3 py-2.5 text-left ${entry.path === selected ? 'is-selected' : ''}`}
                >
                  <span className={`pr-state-dot ${toneOf(entry)}`}>
                    <FileCode2 size={15} aria-hidden />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="truncate text-body font-medium text-primary-text">{entry.name}</span>
                    <span className="truncate font-mono text-meta text-tertiary-text">{entry.path.slice(WORKFLOWS_DIR.length + 1)}</span>
                    {(!entry.workflow || entry.workflow.state !== 'active') && (
                      <span className={`pr-count-chip w-fit ${entry.workflow ? '' : 'is-local'}`}>
                        {entry.workflow ? t.workflowDisabledState : t.workflowLocalOnly}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}

/** The form behind "Run workflow": the branch, then the fields the workflow asks for on that branch. */
function RunWorkflowForm({ workflow, path, local, onEdit }: { workflow: Workflow; path: string; local: boolean; onEdit: () => void }): JSX.Element {
  const t = useT().actions
  const remote = usePullRequestStore((s) => s.remote)
  const repoPath = useRepoStore((s) => s.currentRepoPath)
  const currentBranch = useRepoStore((s) => s.status?.branch ?? null)
  const isSaving = useActionsStore((s) => s.isSaving)
  const dispatchWorkflow = useActionsStore((s) => s.dispatchWorkflow)
  const baseId = useId()
  const [branches, setBranches] = useState<string[] | null>(null)
  const [ref, setRef] = useState('')
  // Tagged with the branch they were read from, so switching branches never shows the old one's fields.
  const [read, setRead] = useState<{ ref: string; form: WorkflowDispatchForm | null; error: string | null } | null>(null)
  const form = read?.ref === ref ? read.form : null
  const formError = read?.ref === ref ? read.error : null
  const [values, setValues] = useState<Record<string, string>>({})

  // Only branches on GitHub can run: GitHub runs the file as it is there.
  useEffect(() => {
    if (!repoPath) return
    let live = true
    void window.api.git
      .remoteBranches(repoPath)
      .catch(() => [] as string[])
      .then((names) => {
        if (!live) return
        const onOrigin = names.filter((n) => n.startsWith(ORIGIN_PREFIX)).map((n) => n.slice(ORIGIN_PREFIX.length))
        setBranches(onOrigin)
        setRef((current) => current || (currentBranch && onOrigin.includes(currentBranch) ? currentBranch : (onOrigin.find((b) => b === 'main' || b === 'master') ?? onOrigin[0] ?? '')))
      })
    return () => {
      live = false
    }
  }, [repoPath, currentBranch])

  useEffect(() => {
    if (!remote || !ref) return
    let live = true
    window.api.github
      .getWorkflowDispatch(remote.host, remote.owner, remote.repo, path, ref)
      .then((loaded) => {
        if (!live) return
        setRead({ ref, form: loaded, error: null })
        setValues(Object.fromEntries(loaded.inputs.map((input) => [input.name, input.default ?? (input.type === 'boolean' ? 'false' : '')])))
      })
      .catch((err) => live && setRead({ ref, form: null, error: errorText(err) }))
    return () => {
      live = false
    }
  }, [remote, path, ref])

  const missing = form?.inputs.some((input) => input.required && !values[input.name]?.trim()) ?? true
  const setValue = (name: string, value: string): void => setValues((current) => ({ ...current, [name]: value }))

  return (
    <section className="card flex flex-col gap-4" aria-labelledby={`${baseId}-title`}>
      <div>
        <h3 id={`${baseId}-title`} className="text-title font-semibold text-primary-text">
          {t.runTitle}
        </h3>
        <p className="mt-0.5 text-caption text-secondary-text">{t.runHint}</p>
      </div>

      <div className="flex flex-col gap-1.5">
        <span id={`${baseId}-ref`} className="text-caption text-secondary-text">
          {t.runBranch}
        </span>
        {branches === null ? (
          <Loader2 size={14} className="animate-spin text-tertiary-text" aria-hidden />
        ) : branches.length === 0 ? (
          <p className="text-caption text-tertiary-text">{t.runNoBranches}</p>
        ) : (
          <Combobox value={ref} onChange={setRef} options={branches.map((b) => ({ value: b, label: b }))} ariaLabel={t.runBranch} />
        )}
      </div>

      {formError ? (
        <p className="rounded-md bg-danger-red-soft px-3 py-2 text-caption text-danger-red">{formError}</p>
      ) : ref && !form ? (
        <p className="flex items-center gap-2 text-caption text-tertiary-text">
          <Loader2 size={13} className="animate-spin" aria-hidden /> {t.runReading}
        </p>
      ) : form && !form.dispatchable ? (
        <div className="flex flex-col items-start gap-2 rounded-md bg-warning-amber-soft px-3 py-2.5 text-caption text-warning-amber">
          <p>{t.runNotDispatchable(ref)}</p>
          {local && (
            <button type="button" onClick={onEdit} className="btn-secondary h-7 px-2.5 text-caption">
              <Pencil size={12} aria-hidden /> {t.editFile}
            </button>
          )}
        </div>
      ) : form ? (
        <>
          {form.inputs.map((input) => {
            const id = `${baseId}-${input.name}`
            const label = (
              <span className="flex items-baseline gap-1.5">
                <span className="font-mono text-caption text-primary-text">{input.name}</span>
                {input.required && <span className="text-meta text-danger-red">{t.runRequired}</span>}
              </span>
            )
            return (
              <div key={input.name} className="flex flex-col gap-1.5">
                {input.type === 'boolean' ? (
                  <div className="flex items-center justify-between gap-3">
                    <span id={id} className="flex flex-col gap-0.5">
                      {label}
                      {input.description && <span className="text-caption text-secondary-text">{input.description}</span>}
                    </span>
                    <Switch checked={values[input.name] === 'true'} onChange={(on) => setValue(input.name, String(on))} ariaLabelledBy={id} />
                  </div>
                ) : (
                  <>
                    <label htmlFor={id} className="flex flex-col gap-0.5">
                      {label}
                      {input.description && <span className="text-caption text-secondary-text">{input.description}</span>}
                    </label>
                    {input.type === 'choice' && input.options.length > 0 ? (
                      <Combobox
                        value={values[input.name] ?? ''}
                        onChange={(value) => setValue(input.name, value)}
                        options={input.options.map((o) => ({ value: o, label: o }))}
                        ariaLabel={input.name}
                      />
                    ) : (
                      <input
                        id={id}
                        type={input.type === 'number' ? 'number' : 'text'}
                        value={values[input.name] ?? ''}
                        onChange={(e) => setValue(input.name, e.target.value)}
                        className="field"
                      />
                    )}
                  </>
                )}
              </div>
            )
          })}
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={isSaving || missing || !ref}
              // An input left empty is left out, so GitHub uses its default instead of refusing "" for a choice or a number.
              onClick={() => void dispatchWorkflow(workflow, ref, Object.fromEntries(Object.entries(values).filter(([, value]) => value !== '')))}
              className="btn-primary"
            >
              {isSaving ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Play size={14} aria-hidden />} {t.runSubmit}
            </button>
            <span className="text-caption text-tertiary-text">{t.runOn(ref)}</span>
          </div>
        </>
      ) : null}
    </section>
  )
}

export function WorkflowDetail({ entry, onEdit }: { entry: WorkflowEntry; onEdit: () => void }): JSX.Element {
  const t = useT().actions
  const isSaving = useActionsStore((s) => s.isSaving)
  const setWorkflowEnabled = useActionsStore((s) => s.setWorkflowEnabled)
  const setView = useRepoStore((s) => s.setView)
  const [confirmDisable, setConfirmDisable] = useState(false)
  const workflow = entry.workflow
  const active = workflow?.state === 'active'

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <header className="flex shrink-0 flex-col gap-3 border-b border-default-border px-5 py-4">
        <div className="flex min-w-0 items-start gap-3">
          <StatePill entry={entry} />
          <h2 className="min-w-0 flex-1 text-headline font-semibold leading-tight text-primary-text [overflow-wrap:anywhere]">{entry.name}</h2>
        </div>
        <span className="inline-flex items-center gap-1.5 font-mono text-[12px] text-tertiary-text">
          <FileCode2 size={13} aria-hidden /> {entry.path}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {entry.local && (
            <button type="button" onClick={onEdit} className="btn-secondary h-8 px-3 text-caption">
              <Pencil size={13} aria-hidden /> {t.editFile}
            </button>
          )}
          {workflow &&
            (active ? (
              <button type="button" onClick={() => setConfirmDisable(true)} disabled={isSaving} className="btn-secondary h-8 px-3 text-caption">
                <Pause size={13} aria-hidden /> {t.disableWorkflow}
              </button>
            ) : (
              <button type="button" onClick={() => void setWorkflowEnabled(workflow, true)} disabled={isSaving} className="btn-secondary h-8 px-3 text-caption">
                <Play size={13} aria-hidden /> {t.enableWorkflow}
              </button>
            ))}
          {workflow && (
            <a href={workflow.url} target="_blank" rel="noreferrer" className="btn-ghost ml-auto inline-flex h-8 items-center gap-1.5 px-3 text-caption">
              <ExternalLink size={13} aria-hidden /> {t.openOnGithub}
            </a>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-2xl flex-col gap-4 p-5">
          {!workflow ? (
            <div className="card flex flex-col items-start gap-3">
              <p className="text-body text-secondary-text">{t.localOnlyHint}</p>
              <button type="button" onClick={() => setView('changes')} className="btn-secondary h-8 px-3 text-caption">
                {t.goToChanges}
              </button>
            </div>
          ) : !active ? (
            <div className="card flex flex-col items-start gap-3">
              <p className="text-body text-secondary-text">{t.disabledHint}</p>
            </div>
          ) : (
            <RunWorkflowForm key={entry.path} workflow={workflow} path={entry.path} local={entry.local} onEdit={onEdit} />
          )}
        </div>
      </div>

      {workflow && (
        <ConfirmDialog
          open={confirmDisable}
          title={t.disableDialogTitle}
          message={t.disableDialogMessage(workflow.name)}
          confirmLabel={t.disableWorkflow}
          onConfirm={() => {
            setConfirmDisable(false)
            void setWorkflowEnabled(workflow, false)
          }}
          onCancel={() => setConfirmDisable(false)}
        />
      )}
    </div>
  )
}

/**
 * A plain text area with line numbers: enough for a YAML file, and Tab indents instead of leaving the field.
 * `marked` lines (the ones Gitin changed) get a tinted number and a band behind the text.
 */
function CodeArea({
  value,
  onChange,
  errorLine,
  marked,
  label
}: {
  value: string
  onChange: (value: string) => void
  errorLine: number | null
  marked: ReadonlySet<number>
  label: string
}): JSX.Element {
  const gutterRef = useRef<HTMLDivElement>(null)
  const bandsRef = useRef<HTMLDivElement>(null)
  const lineCount = value.split('\n').length
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden rounded-md border border-default-border bg-midnight-base font-mono text-[13px] focus-within:border-command-blue">
      <div ref={gutterRef} className="shrink-0 overflow-hidden py-2 text-right" aria-hidden>
        {Array.from({ length: lineCount }, (_, i) => (
          <div
            key={i}
            className={`px-3 ${
              i + 1 === errorLine
                ? 'bg-danger-red-soft text-danger-red'
                : marked.has(i + 1)
                  ? 'bg-command-blue-soft text-command-blue'
                  : 'text-[var(--color-diff-gutter-ink)]'
            }`}
            style={{ height: EDITOR_LINE_HEIGHT, lineHeight: `${EDITOR_LINE_HEIGHT}px` }}
          >
            {i + 1}
          </div>
        ))}
      </div>
      <div className="relative flex min-h-0 min-w-0 flex-1">
      {/* Behind the text: a textarea cannot colour single lines, so the bands are drawn under it and scroll with it. */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
        <div ref={bandsRef}>
          {[...marked].map((line) => (
            <div
              key={line}
              className="absolute inset-x-0 border-l-2 border-command-blue bg-command-blue-soft"
              style={{ top: EDITOR_PAD_Y + (line - 1) * EDITOR_LINE_HEIGHT, height: EDITOR_LINE_HEIGHT }}
            />
          ))}
        </div>
      </div>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onScroll={(e) => {
          const top = e.currentTarget.scrollTop
          if (gutterRef.current) gutterRef.current.scrollTop = top
          if (bandsRef.current) bandsRef.current.style.transform = `translateY(${-top}px)`
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Tab' || e.shiftKey) return
          e.preventDefault()
          const el = e.currentTarget
          const { selectionStart, selectionEnd } = el
          if (selectionStart === selectionEnd) {
            onChange(`${value.slice(0, selectionStart)}  ${value.slice(selectionEnd)}`)
            requestAnimationFrame(() => el.setSelectionRange(selectionStart + 2, selectionStart + 2))
            return
          }
          // A selection is indented, line by line, as in a code editor; replacing it would lose it.
          const from = value.lastIndexOf('\n', selectionStart - 1) + 1
          const lines = value.slice(from, selectionEnd).split('\n')
          // A selection that ends at the start of a line does not take that line in.
          const indented = lines.map((line, i) => (i > 0 && i === lines.length - 1 && line === '' ? line : `  ${line}`)).join('\n')
          onChange(`${value.slice(0, from)}${indented}${value.slice(selectionEnd)}`)
          const added = indented.length - (selectionEnd - from)
          requestAnimationFrame(() => el.setSelectionRange(selectionStart + 2, selectionEnd + added))
        }}
        spellCheck={false}
        wrap="off"
        aria-label={label}
        className="relative min-h-0 min-w-0 flex-1 resize-none bg-transparent py-2 pr-3 text-primary-text outline-none"
        style={{ lineHeight: `${EDITOR_LINE_HEIGHT}px` }}
      />
      </div>
    </div>
  )
}

/**
 * Writes a workflow file into this folder. It reaches GitHub the way any other
 * change does: a commit and a push, from the Changes tab.
 */
export function WorkflowEditor({
  path,
  onClose,
  onDirtyChange
}: {
  /** The file to edit; null to create one. */
  path: string | null
  onClose: () => void
  onDirtyChange: (dirty: boolean) => void
}): JSX.Element {
  const t = useT().actions
  const repoPath = useRepoStore((s) => s.currentRepoPath)
  const setView = useRepoStore((s) => s.setView)
  const workflows = useActionsStore((s) => s.workflows)
  const loadWorkflows = useActionsStore((s) => s.loadWorkflows)
  const selectWorkflow = useActionsStore((s) => s.selectWorkflow)
  const aiSettings = useAiStore((s) => s.settings)
  const aiKey = useAiStore((s) => s.apiKey)
  const baseId = useId()
  const isNew = path === null
  const [name, setName] = useState('')
  const [template, setTemplate] = useState<WorkflowTemplateId>('node')
  /** Waiting for the user to agree to lose what was written over the current one. */
  const [pendingTemplate, setPendingTemplate] = useState<WorkflowTemplateId | null>(null)
  const setPanelOpen = useAiStore((s) => s.setPanelOpen)
  const clearChat = useAiStore((s) => s.clearChat)
  // The text lives in a store Gitin shares, so it can read and change it from the chat.
  const text = useWorkflowDraftStore((s) => s.draft?.text ?? '')
  const beforeGitin = useWorkflowDraftStore((s) => s.beforeGitin)
  const gitinChanged = beforeGitin !== null
  const gitinLines = useMemo(() => new Set(beforeGitin === null ? [] : changedLineNumbers(beforeGitin, text)), [beforeGitin, text])
  const updateDraft = useWorkflowDraftStore((s) => s.update)
  const undoGitin = useWorkflowDraftStore((s) => s.undoGitin)
  const [original, setOriginal] = useState<string | null>(isNew ? null : '')
  const [loaded, setLoaded] = useState(isNew)
  // The file's own line endings. The editor (and Gitin) work with \n, as a text
  // area does; the file is written back with what it had, so a Windows checkout
  // does not see every line change.
  const [crlf, setCrlf] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  // With the text it was run on: a result for older text says nothing about what Save would write.
  const [checked, setChecked] = useState<{ text: string; result: WorkflowCheck } | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [savedPath, setSavedPath] = useState<string | null>(null)
  const [description, setDescription] = useState('')
  const [drafting, setDrafting] = useState(false)
  const [draftError, setDraftError] = useState<string | null>(null)

  const fileName = isNew ? workflowFileName(name) : (path ?? '').slice(WORKFLOWS_DIR.length + 1)
  const targetPath = isNew ? (fileName ? `${WORKFLOWS_DIR}/${fileName}` : '') : (path ?? '')
  const taken = isNew && savedPath !== targetPath && !!targetPath && (workflows ?? []).some((w) => w.path.toLowerCase() === targetPath.toLowerCase())
  const dirty = original === null ? true : text !== original
  // Saved, and nothing changed since (by the user or by Gitin).
  const saved = savedPath !== null && !dirty

  useEffect(() => {
    const { open, close } = useWorkflowDraftStore.getState()
    open({ path: '', text: isNew ? WORKFLOW_TEMPLATES.node : '', dirty: isNew })
    return close
  }, [isNew])

  useEffect(() => {
    onDirtyChange(dirty)
    updateDraft({ path: targetPath, dirty })
  }, [dirty, targetPath, onDirtyChange, updateDraft])

  useEffect(() => {
    if (isNew || !repoPath || !path) return
    let live = true
    window.api.fs
      .readRepoFile(repoPath, path)
      .then((content) => {
        if (!live) return
        const text = withLineEndings(content, false)
        setCrlf(usesCrlf(content))
        updateDraft({ text })
        setOriginal(text)
        setLoaded(true)
      })
      .catch((err) => live && setLoadError(errorText(err)))
    return () => {
      live = false
    }
  }, [isNew, repoPath, path, updateDraft])

  const check = checked?.text === text ? checked.result : null
  // The editor may close while Gitin writes or a save lands: nothing is put in a draft or a selection that is no longer this one's.
  const mounted = useRef(true)
  useEffect(() => {
    // Set again on mount: React's development check unmounts and mounts once more.
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      void window.api.github.checkWorkflowFile(text).then((result) => live && setChecked({ text, result }))
    }, CHECK_DELAY_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [text])

  function edit(next: string): void {
    updateDraft({ text: next })
    setSaveError(null)
  }

  function applyTemplate(id: WorkflowTemplateId): void {
    setTemplate(id)
    edit(WORKFLOW_TEMPLATES[id])
  }

  async function writeWithGitin(): Promise<void> {
    if (!repoPath || !description.trim()) return
    setDrafting(true)
    setDraftError(null)
    const before = text
    try {
      // The root's files and folders, from the first two levels only (the glob's * does not cross "/"),
      // so a large repository is not listed whole for the names Gitin looks at.
      const levels = await Promise.all([':(glob)*', ':(glob)*/*'].map((pattern) => window.api.git.listFiles(repoPath, pattern).catch(() => [] as string[])))
      const files = levels.flat()
      const drafted = await draftWorkflow(description.trim(), files)
      if (!mounted.current) return
      // What the user typed meanwhile is theirs: it is not replaced.
      if (useWorkflowDraftStore.getState().draft?.text !== before) setDraftError(t.draftEditedMeanwhile)
      else edit(drafted)
    } catch (err) {
      if (mounted.current) setDraftError(errorText(err))
    } finally {
      if (mounted.current) setDrafting(false)
    }
  }

  async function save(): Promise<void> {
    if (!repoPath || !targetPath) return
    setSaving(true)
    setSaveError(null)
    try {
      // The file as it is now, not as it was when the editor opened: another branch, another editor
      // or a workflow created since would otherwise be overwritten without a word.
      // Only "no such file" means it is not there; any other read failure is said as itself.
      const onDisk = await window.api.fs.readRepoFile(repoPath, targetPath).then(
        (content) => withLineEndings(content, false),
        (err: unknown) => {
          if (/ENOENT/.test(errorText(err))) return null
          throw err
        }
      )
      const expected = savedPath === targetPath || !isNew ? original : null
      if (onDisk !== expected) throw new Error(onDisk === null ? t.fileGoneOnDisk : isNew && savedPath !== targetPath ? t.fileNameTaken : t.fileChangedOnDisk)
      await window.api.fs.writeRepoFile(repoPath, targetPath, withLineEndings(text, crlf))
      if (!mounted.current) return
      setOriginal(text)
      setSavedPath(targetPath)
      await loadWorkflows()
      if (mounted.current) selectWorkflow(targetPath)
    } catch (err) {
      if (mounted.current) setSaveError(errorText(err))
    } finally {
      if (mounted.current) setSaving(false)
    }
  }

  const canSave = loaded && !!repoPath && !!targetPath && !taken && dirty && check?.ok === true && !saving

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <header className="flex shrink-0 flex-col gap-3 border-b border-default-border px-5 py-4">
        <div className="flex items-center gap-3">
          <h2 className="min-w-0 flex-1 text-headline font-semibold leading-tight text-primary-text">{isNew ? t.newWorkflow : t.editTitle(fileName)}</h2>
          {isAiConfigured(aiSettings, aiKey) && (
            <button
              type="button"
              onClick={() => {
                // A fresh conversation, as "explain changes" does: an older one may talk about
                // a draft that was since undone or discarded, and Gitin trusts it over the screen.
                clearChat()
                setPanelOpen(true)
              }}
              title={t.askGitinEditorHint} className="btn-ghost h-8 shrink-0 gap-2 px-3 text-caption">
              <GitinFace size={20} /> {t.askGitinEditor}
            </button>
          )}
        </div>
        {isNew && (
          <>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${baseId}-name`} className="text-caption text-secondary-text">
                {t.fileNameLabel}
              </label>
              <input
                id={`${baseId}-name`}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t.fileNamePlaceholder}
                className="field max-w-md"
              />
              <span className={`font-mono text-meta ${taken ? 'text-danger-red' : 'text-tertiary-text'}`}>
                {taken ? t.fileNameTaken : targetPath || `${WORKFLOWS_DIR}/…`}
              </span>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-caption text-secondary-text">{t.startFrom}</span>
              <div className="clone-segmented w-full max-w-xl" role="radiogroup" aria-label={t.startFrom}>
                <SegmentThumb activeKey={template} />
                {TEMPLATE_IDS.map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={template === id}
                    onClick={() => {
                      const written = dirty && text.trim() !== '' && text !== WORKFLOW_TEMPLATES[template]
                      if (written) setPendingTemplate(id)
                      else applyTemplate(id)
                    }}
                    className="clone-segment flex-1 justify-center"
                  >
                    {t.templates[id]}
                  </button>
                ))}
              </div>
            </div>
            {isAiConfigured(aiSettings, aiKey) && (
              <form
                className="flex flex-col gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault()
                  void writeWithGitin()
                }}
              >
                <label htmlFor={`${baseId}-describe`} className="text-caption text-secondary-text">
                  {t.describeLabel}
                </label>
                <div className="flex max-w-xl gap-2">
                  <input
                    id={`${baseId}-describe`}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t.describePlaceholder}
                    className="field flex-1"
                  />
                  <button type="submit" disabled={drafting || !description.trim()} className="btn-secondary shrink-0 gap-2">
                    {drafting ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <GitinFace size={20} />} {t.writeWithGitin}
                  </button>
                </div>
                {draftError && <p className="text-caption text-danger-red">{draftError}</p>}
              </form>
            )}
          </>
        )}
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-2 px-5 py-4">
        {loadError ? (
          <p className="rounded-md bg-danger-red-soft px-3 py-2 text-caption text-danger-red">
            {t.readFileFailed}: {loadError}
          </p>
        ) : !loaded ? (
          <p className="flex items-center gap-2 text-caption text-tertiary-text">
            <Loader2 size={13} className="animate-spin" aria-hidden />
          </p>
        ) : (
          <CodeArea value={text} onChange={edit} errorLine={check && !check.ok ? check.line : null} marked={gitinLines} label={targetPath || t.newWorkflow} />
        )}
      </div>

      {/* Right padding keeps the buttons clear of Gitin, who sits in the bottom-right corner (.edge-orb). */}
      <footer className="flex shrink-0 flex-wrap items-center gap-3 border-t border-default-border py-3 pl-5 pr-[88px]">
        {gitinChanged && (
          <span className="flex shrink-0 items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-caption text-command-blue">
              <span className="inline-block h-3 w-[3px] rounded-full bg-command-blue" aria-hidden />
              {t.gitinChangedLines(gitinLines.size)}
            </span>
            <button type="button" onClick={undoGitin} className="btn-ghost h-8 gap-1.5 px-2.5 text-caption">
              <Undo2 size={14} aria-hidden /> {t.undoGitin}
            </button>
          </span>
        )}
        {saved && savedPath ? (
          <span className="flex min-w-0 flex-1 items-center gap-2 text-caption text-success-green">
            <CircleCheck size={14} className="shrink-0" aria-hidden />
            <span className="min-w-0">{t.savedHint(savedPath)}</span>
          </span>
        ) : saveError ? (
          <span className="flex min-w-0 flex-1 items-center gap-2 text-caption text-danger-red">
            <CircleX size={14} className="shrink-0" aria-hidden /> {saveError}
          </span>
        ) : check && !check.ok ? (
          <span className="flex min-w-0 flex-1 items-center gap-2 text-caption text-danger-red">
            <CircleX size={14} className="shrink-0" aria-hidden />
            <span className="min-w-0">{check.line ? t.checkErrorAt(check.line, check.message) : check.message}</span>
          </span>
        ) : check?.ok ? (
          <span className="flex flex-1 items-center gap-2 text-caption text-success-green">
            <CircleCheck size={14} aria-hidden /> {t.checkOk}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {saved ? (
          <>
            <button type="button" onClick={onClose} className="btn-secondary">
              {t.close}
            </button>
            <button type="button" onClick={() => setView('changes')} className="btn-primary">
              {t.goToChanges}
            </button>
          </>
        ) : (
          <>
            <button type="button" onClick={onClose} className="btn-secondary">
              {t.cancelEdit}
            </button>
            <button type="button" onClick={() => void save()} disabled={!canSave} className="btn-primary">
              {saving && <Loader2 size={14} className="animate-spin" aria-hidden />} {t.saveFile}
            </button>
          </>
        )}
      </footer>
      <ConfirmDialog
        open={pendingTemplate !== null}
        title={t.discardTitle}
        message={t.discardMessage}
        confirmLabel={t.discardConfirm}
        danger
        onCancel={() => setPendingTemplate(null)}
        onConfirm={() => {
          if (pendingTemplate) applyTemplate(pendingTemplate)
          setPendingTemplate(null)
        }}
      />
    </div>
  )
}
