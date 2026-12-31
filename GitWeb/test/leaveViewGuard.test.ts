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

  it('is asked by every way out, and asks again when nothing opened', async () => {
    const guard = vi.fn(() => true)
    const openRepository = vi.fn(async () => undefined)
    useRepoStore.setState({ view: 'actions', currentRepoPath: '/A', logPath: null, log: [{ hash: 'abc' }] as never, leaveViewGuard: guard, openRepository })
    await useRepoStore.getState().openWorktree('/B')
    await useRepoStore.getState().focusCommitInHistory('abc')
    expect(guard).toHaveBeenCalledTimes(2)
    expect(openRepository).not.toHaveBeenCalled()
    expect(useRepoStore.getState().view).toBe('actions')

    guard.mockReturnValue(false)
    await useRepoStore.getState().openWorktree('/B')
    expect(openRepository).toHaveBeenCalledWith('/B')
    await vi.waitFor(() => expect(useRepoStore.getState().leaveViewGuard).toBe(guard))
  })
})
