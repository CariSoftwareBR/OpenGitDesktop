import { beforeEach, expect, it, vi } from 'vitest'
import { loadSideMenuOpen, saveSideMenuOpen } from '../src/renderer/src/lib/sideMenu'

const store = new Map<string, string>()
const storage = {
  getItem: (k: string): string | null => store.get(k) ?? null,
  setItem: (k: string, v: string): void => void store.set(k, v)
}

beforeEach(() => {
  store.clear()
  vi.stubGlobal('localStorage', storage)
})

it('starts with icons only and remembers the last choice', () => {
  expect(loadSideMenuOpen()).toBe(false)
  saveSideMenuOpen(true)
  expect(loadSideMenuOpen()).toBe(true)
  saveSideMenuOpen(false)
  expect(loadSideMenuOpen()).toBe(false)
})

it('still works when the storage refuses', () => {
  const refuse = (): never => {
    throw new Error('denied')
  }
  vi.stubGlobal('localStorage', { getItem: refuse, setItem: refuse })
  expect(() => saveSideMenuOpen(true)).not.toThrow()
  expect(loadSideMenuOpen()).toBe(false)
})
