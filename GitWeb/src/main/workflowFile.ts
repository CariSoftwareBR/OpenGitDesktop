import { load, YAMLException } from 'js-yaml'
import type { WorkflowCheck, WorkflowDispatchForm, WorkflowDispatchInput } from '../shared/github'
import { tMain } from './i18n'

type Mapping = Record<string, unknown>

function isMapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The `on:` triggers by name: `on: push`, `on: [push, workflow_dispatch]` and `on: { push: … }` all count. */
function triggers(workflow: Mapping): Mapping {
  const on = workflow.on
  if (typeof on === 'string') return { [on]: null }
  if (Array.isArray(on)) return Object.fromEntries(on.filter((t) => typeof t === 'string').map((t) => [t, null]))
  return isMapping(on) ? on : {}
}

/** Whether the workflow can be run by hand, and the fields it asks for. A file that does not parse cannot be. */
export function parseWorkflowDispatch(text: string): WorkflowDispatchForm {
  let workflow: unknown
  try {
    workflow = load(text)
  } catch {
    return { dispatchable: false, inputs: [] }
  }
  const on = isMapping(workflow) ? triggers(workflow) : {}
  if (!('workflow_dispatch' in on)) return { dispatchable: false, inputs: [] }
  const dispatch = on.workflow_dispatch
  const declared = isMapping(dispatch) && isMapping(dispatch.inputs) ? dispatch.inputs : {}
  const inputs: WorkflowDispatchInput[] = Object.entries(declared).map(([name, spec]) => {
    const field = isMapping(spec) ? spec : {}
    return {
      name,
      description: typeof field.description === 'string' ? field.description : null,
      required: field.required === true,
      type: typeof field.type === 'string' ? field.type : 'string',
      default: field.default === undefined || field.default === null ? null : String(field.default),
      options: Array.isArray(field.options) ? field.options.map(String) : []
    }
  })
  return { dispatchable: true, inputs }
}

/** Catches what would stop GitHub from loading the file: bad YAML, or no `on:` or `jobs:`. */
export function checkWorkflowFile(text: string): WorkflowCheck {
  const t = tMain().github
  let workflow: unknown
  try {
    workflow = load(text)
  } catch (err) {
    if (err instanceof YAMLException) return { ok: false, message: t.workflowYamlError(err.reason), line: err.mark ? err.mark.line + 1 : null }
    return { ok: false, message: String(err), line: null }
  }
  if (!isMapping(workflow)) return { ok: false, message: t.workflowNotMapping, line: null }
  if (Object.keys(triggers(workflow)).length === 0) return { ok: false, message: t.workflowNoTrigger, line: null }
  if (!isMapping(workflow.jobs) || Object.keys(workflow.jobs).length === 0) return { ok: false, message: t.workflowNoJobs, line: null }
  return { ok: true }
}
