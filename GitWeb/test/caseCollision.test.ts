import { describe, expect, it } from 'vitest'

const { groupCaseCollisions, parseLsFilesStage } = await import('../src/shared/gitParsing')

describe('groupCaseCollisions', () => {
  it('groups paths that differ only in case and leaves conflicted entries out', () => {
    const raw = [
      '100644 aaa 0\tfront/AGENTS.md',
      '100644 bbb 0\tfront/agents.md',
      '100644 ccc 0\tsrc/index.ts',
      '100644 ddd 1\tREADME.md',
      '100644 eee 2\treadme.md'
    ].join('\0')
    const groups = groupCaseCollisions(parseLsFilesStage(raw + '\0'))
    expect(groups.map((g) => g.map((e) => e.path))).toEqual([['front/AGENTS.md', 'front/agents.md']])
  })
})

describe('repository context for the AI', () => {
  it('lists case collisions and points to fix_case_collision instead of restore', async () => {
    const { formatRepoContext } = await import('../src/shared/aiPrompts')
    const text = formatRepoContext('pt-BR', {
      repoPath: 'C:/repo',
      branch: 'main',
      upstream: null,
      statusLines: ' M front/agents.md',
      lastCommits: '',
      caseCollisions: [
        {
          versions: [
            { path: 'front/AGENTS.md', blob: 'a', mode: '100644', lines: 9, onDisk: true },
            { path: 'front/agents.md', blob: 'b', mode: '100644', lines: 67, onDisk: false }
          ],
          diskPath: 'front/AGENTS.md',
          diskEdited: false,
          diskLines: null
        }
      ]
    })
    expect(text).toContain('fix_case_collision')
    expect(text).toContain('- front/AGENTS.md (9 linhas, mesmo conteúdo do arquivo no disco) | front/agents.md (67 linhas); nome do arquivo no disco: front/AGENTS.md')
  })
})
