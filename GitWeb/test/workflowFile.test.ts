import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkWorkflowFile, parseWorkflowDispatch } from '../src/main/workflowFile'
import { WORKFLOW_TEMPLATES } from '../src/renderer/src/lib/workflowTemplates'

const WORKFLOWS = join(__dirname, '..', '..', '.github', 'workflows')

describe('parseWorkflowDispatch', () => {
  it('reads every trigger form and the fields of a manual run', () => {
    expect(parseWorkflowDispatch('on: push\njobs: {}')).toEqual({ dispatchable: false, inputs: [] })
    expect(parseWorkflowDispatch('on: [push, workflow_dispatch]\njobs: {}').dispatchable).toBe(true)
    expect(parseWorkflowDispatch('on:\n  workflow_dispatch:\njobs: {}')).toEqual({ dispatchable: true, inputs: [] })
    const form = parseWorkflowDispatch(`
on:
  workflow_dispatch:
    inputs:
      level:
        description: Log level
        required: true
        type: choice
        default: warning
        options: [info, warning, debug]
      dry:
        type: boolean
        default: false
      note: {}
jobs: {}
`)
    expect(form.inputs).toEqual([
      { name: 'level', description: 'Log level', required: true, type: 'choice', default: 'warning', options: ['info', 'warning', 'debug'] },
      { name: 'dry', description: null, required: false, type: 'boolean', default: 'false', options: [] },
      { name: 'note', description: null, required: false, type: 'string', default: null, options: [] }
    ])
  })

  it('treats a file that does not parse as not runnable by hand', () => {
    expect(parseWorkflowDispatch('on: [workflow_dispatch\njobs:')).toEqual({ dispatchable: false, inputs: [] })
  })

  it("reads the project's own workflows", () => {
    const found = Object.fromEntries(
      readdirSync(WORKFLOWS).map((file) => [file, parseWorkflowDispatch(readFileSync(join(WORKFLOWS, file), 'utf-8')).dispatchable])
    )
    expect(found['gitweb-build.yml']).toBe(true)
    expect(found['codeql.yml']).toBe(true)
  })
})

describe('checkWorkflowFile', () => {
  it('accepts a well-formed workflow, like every one in this project', () => {
    for (const file of readdirSync(WORKFLOWS)) expect(checkWorkflowFile(readFileSync(join(WORKFLOWS, file), 'utf-8'))).toEqual({ ok: true })
  })

  it('accepts every template a new workflow can start from, and each can be run by hand', () => {
    for (const [id, text] of Object.entries(WORKFLOW_TEMPLATES)) {
      expect({ id, check: checkWorkflowFile(text) }).toEqual({ id, check: { ok: true } })
      expect(parseWorkflowDispatch(text).dispatchable).toBe(true)
    }
    expect(parseWorkflowDispatch(WORKFLOW_TEMPLATES.manual).inputs.map((i) => i.name)).toEqual(['environment', 'dry-run'])
  })

  it('names the line of a YAML error, and a missing on: or jobs:', () => {
    const broken = checkWorkflowFile('name: x\non: push\njobs:\n  build:\n    runs-on: [ubuntu\n')
    expect(broken.ok).toBe(false)
    expect(broken.ok === false && broken.line).toBeGreaterThan(0)
    expect(checkWorkflowFile('- a\n- b')).toMatchObject({ ok: false, line: null })
    expect(checkWorkflowFile('name: x\njobs:\n  a: {}')).toMatchObject({ ok: false, message: expect.stringContaining('on:') })
    expect(checkWorkflowFile('name: x\non: push')).toMatchObject({ ok: false, message: expect.stringContaining('jobs:') })
  })
})
