import { describe, expect, it } from 'vitest'

const { useWorkflowDraftStore } = await import('../src/renderer/src/store/workflowDraftStore')

describe('a change from Gitin', () => {
  it('lands only on the text and the workflow Gitin last saw', () => {
    const store = useWorkflowDraftStore.getState()
    store.open({ path: '.github/workflows/a.yml', text: 'a: 1\n', dirty: false })
    store.markSeenByGitin()
    // The user types while Gitin writes.
    store.update({ text: 'a: 2\n' })
    expect(store.setByGitin('a: 3\n')).toBe('changed')
    expect(useWorkflowDraftStore.getState().draft?.text).toBe('a: 2\n')

    store.markSeenByGitin()
    // Another workflow, opened while Gitin writes, even with the same text.
    store.open({ path: '.github/workflows/b.yml', text: 'a: 2\n', dirty: false })
    expect(store.setByGitin('a: 3\n')).toBe('changed')

    store.markSeenByGitin()
    expect(store.setByGitin('a: 3\n')).toBe('done')
    // A second change in a row is written against the first.
    expect(store.setByGitin('a: 4\n')).toBe('done')
    expect(useWorkflowDraftStore.getState().draft?.text).toBe('a: 4\n')
    store.close()
    expect(store.setByGitin('a: 5\n')).toBe('closed')
  })
})
