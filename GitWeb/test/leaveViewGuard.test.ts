import { describe, expect, it, vi } from 'vitest'

vi.stubGlobal('window', { api: {} })
vi.stubGlobal('navigator', { languages: ['pt-BR'] })
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })

const { useRepoStore } = await import('../src/renderer/src/store/repoStore')

describe('leaving a view with unsaved work', () => {
  it('waits for the guard, and goes once it lets the view go', () => {
    useRepoStore.setState({ view: 'actions' })
    let leave: (() => void) | null = null
    useRepoStore.setState({
      leaveViewGuard: (go) => {
        leave = go
        return true
      }
    })
    useRepoStore.getState().setView('history')
    expect(useRepoStore.getState().view).toBe('actions')
    leave!()
    expect(useRepoStore.getState().view).toBe('history')
    expect(useRepoStore.getState().leaveViewGuard).toBeNull()
  })
})
