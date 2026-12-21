import { describe, expect, it, vi } from 'vitest'

// listen() resolves only when the test says so; invoke records when it was called.
const order: string[] = []
let finishListen: () => void = () => undefined
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => {
    order.push('invoke')
    return null
  })
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(
    () =>
      new Promise((resolve) => {
        finishListen = () => {
          order.push('listening')
          resolve(() => undefined)
        }
      })
  )
}))

const { invoke } = await import('@tauri-apps/api/core')
const { ipcRenderer } = await import('../src/tauri/bridge')

describe('ipcRenderer', () => {
  it('has a listener in place before the call that makes the backend emit to it', async () => {
    ipcRenderer.on('repoOrganize:progress', () => undefined)
    const call = ipcRenderer.invoke('repoOrganize:apply', [])
    await Promise.resolve()
    expect(order).toEqual([])
    finishListen()
    await call
    expect(order).toEqual(['listening', 'invoke'])
  })
})

describe('window.assistantApi', () => {
  it("marks its calls as the assistant's; window.api does not", async () => {
    await import('../src/preload/index')
    const { api, assistantApi } = globalThis as unknown as Window
    await api.git.push('C:/r', 'main', true)
    await assistantApi.git.push('C:/r', 'main', true)
    const sent = vi.mocked(invoke).mock.calls.slice(-2).map(([, payload]) => payload)
    expect(sent).toEqual([
      { channel: 'git:push', args: ['C:/r', 'main', true], byAssistant: false },
      { channel: 'git:push', args: ['C:/r', 'main', true], byAssistant: true }
    ])
  })
})
