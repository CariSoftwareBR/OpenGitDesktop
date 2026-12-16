import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { isSameOrigin } from '../src/shared/sameOrigin'

// http://127.0.0.1 goes to the Node stack first; the Chromium one only runs on
// a retry, so every call to it counts as one.
const chromium = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('net::ERR_FAILED')
  })
)
vi.mock('electron', () => ({ net: { request: chromium } }))

const { httpFetch } = await import('../src/main/httpFetch')

const servers: http.Server[] = []

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function echo(at: string): http.RequestListener {
  return (req, res) => {
    // JSON, not HTML: the echoed request URL is data, never markup.
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ at, method: req.method, url: req.url, auth: req.headers.authorization ?? null }))
  }
}

beforeEach(() => {
  chromium.mockClear()
})

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))))
})

describe('isSameOrigin', () => {
  it('needs the same scheme, host and port', () => {
    const base = 'https://api.github.com/user/repos'
    expect(isSameOrigin('https://api.github.com/user/repos?page=2', base)).toBe(true)
    expect(isSameOrigin('/repositories/1', base)).toBe(true)
    expect(isSameOrigin('https://evil.com/user/repos?page=2', base)).toBe(false)
    expect(isSameOrigin('http://api.github.com/user/repos', base)).toBe(false)
    expect(isSameOrigin('https://api.github.com:444/x', base)).toBe(false)
    expect(isSameOrigin('https://api.github.com@evil.com/x', base)).toBe(false)
    expect(isSameOrigin('//evil.com/x', base)).toBe(false)
    expect(isSameOrigin('http://[', base)).toBe(false)
  })
})

describe('httpFetch redirects', () => {
  it('follows a same-origin redirect with the credentials', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/old') {
        res.writeHead(301, { location: '/new' }).end()
        return
      }
      echo('same')(req, res)
    })
    const response = await httpFetch(`${base}/old`, { headers: { Authorization: 'Bearer SECRET' } })
    expect(await response.json()).toEqual({ at: 'same', method: 'GET', url: '/new', auth: 'Bearer SECRET' })
  })

  it('hands back a cross-origin redirect instead of taking the token there', async () => {
    let reached = false
    const other = await serve((req, res) => {
      reached = true
      echo('other')(req, res)
    })
    const base = await serve((_req, res) => res.writeHead(302, { location: `${other}/steal` }).end())
    const response = await httpFetch(`${base}/x`, { headers: { Authorization: 'Bearer SECRET' } })
    expect(response.status).toBe(302)
    expect(reached).toBe(false)
  })

  it('turns a POST into a body-less GET on 303', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/create') {
        res.writeHead(303, { location: '/done' }).end()
        return
      }
      echo('same')(req, res)
    })
    const response = await httpFetch(`${base}/create`, { method: 'POST', body: '{}' })
    expect(await response.json()).toMatchObject({ method: 'GET', url: '/done' })
  })

  it('stops after a few hops', async () => {
    let hits = 0
    const base = await serve((_req, res) => {
      hits++
      res.writeHead(307, { location: '/loop' }).end()
    })
    const response = await httpFetch(`${base}/loop`)
    expect(response.status).toBe(307)
    expect(hits).toBe(6)
  })

  it('reads a 204 without tripping over the empty body', async () => {
    const base = await serve((_req, res) => res.writeHead(204).end())
    expect((await httpFetch(`${base}/x`, { method: 'DELETE' })).status).toBe(204)
  })
})

describe('httpFetch retries on the other stack', () => {
  const resetting = (): Promise<string> => serve((req) => req.socket.destroy())

  it('retries a GET after a reset', async () => {
    await expect(httpFetch(`${await resetting()}/x`)).rejects.toThrow()
    expect(chromium).toHaveBeenCalledTimes(1)
  })

  it('never resends a POST the server may already have acted on', async () => {
    await expect(httpFetch(`${await resetting()}/x`, { method: 'POST', body: '{}' })).rejects.toThrow()
    expect(chromium).not.toHaveBeenCalled()
  })

  it('resends a POST that provably never left', async () => {
    const closed = await serve(() => {})
    await new Promise((resolve) => servers.splice(0)[0].close(resolve))
    await expect(httpFetch(`${closed}/x`, { method: 'POST', body: '{}' })).rejects.toThrow()
    expect(chromium).toHaveBeenCalledTimes(1)
  })
})

describe('httpFetch keepLastBytes', () => {
  it('keeps only the end of a long body as it streams in', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      // Many chunks, so the older ones are dropped along the way.
      for (let i = 0; i < 200; i++) res.write(`line ${String(i).padStart(3, '0')} ${'x'.repeat(1000)}\n`)
      res.end('##[error]the end\n')
    })
    const text = await (await httpFetch(`${base}/log`, undefined, { keepLastBytes: 3000 })).text()
    expect(text.length).toBe(3000)
    expect(text.endsWith('##[error]the end\n')).toBe(true)
    expect(text).not.toContain('line 000')
  })
})
