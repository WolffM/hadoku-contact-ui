/**
 * The mail image proxy: a remote image an email refers to, fetched by
 * contact-api so the reader's browser never contacts the sender's host.
 */
import { SELF } from 'cloudflare:test'
import { fetchMock } from '../fetch-mock'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { proxiableUrl } from '../../services/image-proxy'

const ADMIN_HEADERS = { 'X-Edge-Auth': 'test-edge-secret', 'X-Hadoku-Tier': 'admin' }
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])

function proxy(url: string, headers: Record<string, string> = ADMIN_HEADERS) {
  return SELF.fetch(`https://test.com/contact/api/admin/image?url=${encodeURIComponent(url)}`, {
    headers
  })
}

describe('GET /contact/api/admin/image', () => {
  beforeEach(() => {
    fetchMock.activate()
    fetchMock.disableNetConnect()
  })

  afterEach(() => {
    fetchMock.assertNoPendingInterceptors()
    fetchMock.deactivate()
  })

  it('streams the image back, locked down', async () => {
    fetchMock
      .get('https://img.et.geico.com')
      .intercept({ path: '/logo.png', method: 'GET' })
      .reply(200, PNG, { headers: { 'Content-Type': 'image/png' } })

    const response = await proxy('https://img.et.geico.com/logo.png')
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('image/png')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(response.headers.get('Content-Security-Policy')).toContain('sandbox')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG)
  })

  it('follows a redirect, checking the next hop again', async () => {
    fetchMock
      .get('https://click.example.com')
      .intercept({ path: '/i/1', method: 'GET' })
      .reply(302, '', { headers: { Location: 'https://cdn.example.com/1.gif' } })
    fetchMock
      .get('https://cdn.example.com')
      .intercept({ path: '/1.gif', method: 'GET' })
      .reply(200, PNG, { headers: { 'Content-Type': 'image/gif' } })

    const response = await proxy('https://click.example.com/i/1')
    expect(response.status).toBe(200)
    await response.arrayBuffer()
  })

  it('refuses a redirect to somewhere it would not fetch', async () => {
    fetchMock
      .get('https://click.example.com')
      .intercept({ path: '/i/2', method: 'GET' })
      .reply(302, '', { headers: { Location: 'http://169.254.169.254/latest' } })

    expect((await proxy('https://click.example.com/i/2')).status).toBe(400)
  })

  it('refuses what is not an image, and SVG', async () => {
    fetchMock
      .get('https://cdn.example.com')
      .intercept({ path: '/page', method: 'GET' })
      .reply(200, '<html></html>', { headers: { 'Content-Type': 'text/html' } })
    fetchMock
      .get('https://cdn.example.com')
      .intercept({ path: '/x.svg', method: 'GET' })
      .reply(200, '<svg/>', { headers: { 'Content-Type': 'image/svg+xml' } })

    expect((await proxy('https://cdn.example.com/page')).status).toBe(415)
    expect((await proxy('https://cdn.example.com/x.svg')).status).toBe(415)
  })

  it('refuses an image over the size cap by its declared length', async () => {
    fetchMock
      .get('https://cdn.example.com')
      .intercept({ path: '/huge.jpg', method: 'GET' })
      .reply(200, PNG, {
        headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(6 * 1024 * 1024) }
      })

    expect((await proxy('https://cdn.example.com/huge.jpg')).status).toBe(413)
  })

  it('is admin only', async () => {
    const response = await proxy('https://cdn.example.com/a.png', {
      'X-Edge-Auth': 'test-edge-secret',
      'X-Hadoku-Tier': 'service'
    })
    expect(response.status).toBe(403)
  })
})

describe('proxiableUrl', () => {
  it.each([
    ['http://cdn.example.com/a.png', 'plain http'],
    ['https://127.0.0.1/a.png', 'an IPv4 literal'],
    ['https://[::1]/a.png', 'an IPv6 literal'],
    ['https://localhost/a.png', 'a single-label host'],
    ['https://hadoku.me/contact/api/admin/export', 'this site'],
    ['https://mgmt.hadoku.me/api', 'a subdomain of this site'],
    ['https://user:pw@cdn.example.com/a.png', 'credentials'],
    ['javascript:alert(1)', 'a script URL'],
    ['not a url', 'garbage']
  ])('refuses %s (%s)', raw => {
    expect(() => proxiableUrl(raw)).toThrow()
  })

  it('accepts an https image on a named host', () => {
    expect(proxiableUrl('https://img.et.geico.com/a.png').hostname).toBe('img.et.geico.com')
  })
})
