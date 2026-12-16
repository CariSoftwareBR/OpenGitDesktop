// Starting points for a new workflow. The action versions follow the ones this
// project's own workflows use.

export type WorkflowTemplateId = 'node' | 'manual' | 'schedule' | 'blank'

export const WORKFLOW_TEMPLATES: Record<WorkflowTemplateId, string> = {
  node: `name: CI

on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: '22'
          cache: npm
      - run: npm ci
      - run: npm test
`,
  manual: `name: Manual task

on:
  workflow_dispatch:
    inputs:
      environment:
        description: Where to run
        required: true
        type: choice
        default: staging
        options: [staging, production]
      dry-run:
        description: Only show what would happen
        type: boolean
        default: true

permissions:
  contents: read

jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: |
          echo "Environment: \${{ inputs.environment }}"
          echo "Dry run: \${{ inputs.dry-run }}"
`,
  schedule: `name: Nightly

on:
  schedule:
    - cron: '0 3 * * *'
  workflow_dispatch:

permissions:
  contents: read

jobs:
  nightly:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: echo "Nightly job"
`,
  blank: `name: New workflow

on:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  job:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
`
}

/** A file name for the workflow from what was typed: "Deploy site" → "deploy-site.yml"; empty when nothing usable is left. */
export function workflowFileName(input: string): string {
  const base = input
    .trim()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\.ya?ml$/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  return base ? `${base}.yml` : ''
}
