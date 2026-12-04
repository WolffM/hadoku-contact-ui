/**
 * Inbound attachments E2E tests.
 *
 * The regression: an email whose whole content was its attachment (event
 * tickets, 2026-11-24) reached the command station with no way to open the
 * file, because ingest kept only text and html. These drive the admin routes
 * that list and stream attachments from Resend by the row's resend_email_id.
 */
import { env, SELF } from 'cloudflare:test'
import { fetchMock } from '../fetch-mock'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'

const ADMIN_HEADERS = { 'X-Edge-Auth': 'test-edge-secret', 'X-Hadoku-Tier': 'admin' }

const EMAIL_ID = 'c242f548-ce1a-44dc-9616-c95519c7ac8b'
const PDF_ID = 'a1b2c3d4-0000-4000-8000-000000000001'
const HTML_ID = 'a1b2c3d4-0000-4000-8000-000000000002'
const PDF_BYTES = '%PDF-1.7 ticket'

const PDF = {
  id: PDF_ID,
  filename: 'Tickets.pdf',
  content_type: 'application/pdf',
  content_disposition: 'attachment',
  size: PDF_BYTES.length
}
const HTML = {
  id: HTML_ID,
  filename: 'invoice “final”.html',
  content_type: 'text/html',
  content_disposition: 'attachment',
  size: 20
}

function get(path: string, headers: Record<string, string> = ADMIN_HEADERS) {
  return SELF.fetch(`https://test.com/contact/api/admin${path}`, { headers })
}

async function insertRow(
  id: string,
  opts: { direction?: 'inbound' | 'outbound'; resendId?: string | null } = {}
) {
  await env.DB.prepare(
    'INSERT INTO contact_submissions (id, name, email, message, status, created_at, direction, resend_email_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      id,
      'info',
      'info@geekcraftexpo.com',
      'Subject: Here are your tickets!\n\nAttached.',
      'unread',
      Date.now(),
      opts.direction ?? 'inbound',
      opts.resendId === undefined ? EMAIL_ID : opts.resendId
    )
    .run()
}

function resend() {
  return fetchMock.get('https://api.resend.com')
}

function mockSingle(attachment: typeof PDF, bytes: string) {
  const path = `/receiving/${EMAIL_ID}/${attachment.id}`
  resend()
    .intercept({
      path: `/emails/receiving/${EMAIL_ID}/attachments/${attachment.id}`,
      method: 'GET'
    })
    .reply(
      200,
      JSON.stringify({
        object: 'attachment',
        ...attachment,
        download_url: `https://cdn.resend.app${path}?sig=x`,
        expires_at: new Date(Date.now() + 3600_000).toISOString()
      })
    )
  fetchMock
    .get('https://cdn.resend.app')
    .intercept({ path: `${path}?sig=x`, method: 'GET' })
    .reply(200, bytes)
}

describe('GET /contact/api/admin/submissions/:id/attachments', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM contact_submissions').run()
    fetchMock.activate()
    fetchMock.disableNetConnect()
  })

  afterEach(() => {
    fetchMock.assertNoPendingInterceptors()
    fetchMock.deactivate()
  })

  it('lists what Resend holds for the email, without download URLs', async () => {
    await insertRow('sub-tickets')
    resend()
      .intercept({ path: `/emails/receiving/${EMAIL_ID}/attachments`, method: 'GET' })
      .reply(
        200,
        JSON.stringify({
          object: 'list',
          has_more: false,
          data: [{ ...PDF, download_url: 'https://cdn.resend.app/secret', expires_at: 'x' }]
        })
      )

    const response = await get('/submissions/sub-tickets/attachments')
    expect(response.status).toBe(200)
    const body = await response.json<{ data: { attachments: unknown[] } }>()
    expect(body.data.attachments).toEqual([PDF])
  })

  it('follows has_more across pages', async () => {
    await insertRow('sub-paged')
    resend()
      .intercept({ path: `/emails/receiving/${EMAIL_ID}/attachments`, method: 'GET' })
      .reply(
        200,
        JSON.stringify({ object: 'list', has_more: true, data: [{ ...PDF, download_url: 'u' }] })
      )
    resend()
      .intercept({
        path: `/emails/receiving/${EMAIL_ID}/attachments?after=${PDF_ID}`,
        method: 'GET'
      })
      .reply(
        200,
        JSON.stringify({ object: 'list', has_more: false, data: [{ ...HTML, download_url: 'u' }] })
      )

    const body = await (
      await get('/submissions/sub-paged/attachments')
    ).json<{
      data: { attachments: { id: string }[] }
    }>()
    expect(body.data.attachments.map(a => a.id)).toEqual([PDF_ID, HTML_ID])
  })

  it('answers empty, without asking Resend, for rows that cannot have received attachments', async () => {
    await insertRow('sub-form', { resendId: null })
    await insertRow('sub-sent', {
      direction: 'outbound',
      resendId: 'b0000000-0000-4000-8000-000000000000'
    })

    for (const id of ['sub-form', 'sub-sent']) {
      const response = await get(`/submissions/${id}/attachments`)
      expect(response.status).toBe(200)
      expect(
        (await response.json<{ data: { attachments: unknown[] } }>()).data.attachments
      ).toEqual([])
    }
  })

  it('says 404 when Resend no longer holds the email', async () => {
    await insertRow('sub-expired')
    resend()
      .intercept({ path: `/emails/receiving/${EMAIL_ID}/attachments`, method: 'GET' })
      .reply(404, JSON.stringify({ statusCode: 404, message: 'Inbound email not found' }))

    const response = await get('/submissions/sub-expired/attachments')
    expect(response.status).toBe(404)
    expect((await response.json<{ error: string }>()).error).toMatch(/no longer holds/)
  })

  it('is admin-only', async () => {
    await insertRow('sub-tickets')
    const response = await get('/submissions/sub-tickets/attachments', {
      'X-Edge-Auth': 'test-edge-secret',
      'X-Hadoku-Tier': 'service'
    })
    expect(response.status).toBe(403)
  })
})

describe('GET /contact/api/admin/submissions/:id/attachments/:attachmentId', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM contact_submissions').run()
    await insertRow('sub-tickets')
    fetchMock.activate()
    fetchMock.disableNetConnect()
  })

  afterEach(() => {
    fetchMock.assertNoPendingInterceptors()
    fetchMock.deactivate()
  })

  it('streams a PDF inline so a phone opens it in place', async () => {
    mockSingle(PDF, PDF_BYTES)

    const response = await get(`/submissions/sub-tickets/attachments/${PDF_ID}`)
    expect(response.status).toBe(200)
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(PDF_BYTES)
    expect(response.headers.get('Content-Type')).toBe('application/pdf')
    expect(response.headers.get('Content-Disposition')).toBe(
      `inline; filename="Tickets.pdf"; filename*=UTF-8''Tickets.pdf`
    )
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('never renders a scriptable type from the hadoku.me origin: html downloads', async () => {
    mockSingle(HTML, '<script>x()</script>')

    const response = await get(`/submissions/sub-tickets/attachments/${HTML_ID}`)
    expect(response.status).toBe(200)
    await response.text()
    const disposition = response.headers.get('Content-Disposition') ?? ''
    expect(disposition.startsWith('attachment;')).toBe(true)
    // The quoted fallback is ASCII with no quote to break out of; the exact
    // name rides in filename*.
    expect(disposition).toContain('filename="invoice _final_.html"')
    expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent(HTML.filename)}`)
  })

  it('404s an attachment Resend does not have for this email', async () => {
    const missing = 'a1b2c3d4-0000-4000-8000-00000000dead'
    resend()
      .intercept({ path: `/emails/receiving/${EMAIL_ID}/attachments/${missing}`, method: 'GET' })
      .reply(404, JSON.stringify({ statusCode: 404, message: 'Attachment not found' }))

    expect((await get(`/submissions/sub-tickets/attachments/${missing}`)).status).toBe(404)
  })

  it('refuses an attachment id that is not a Resend id before calling anyone', async () => {
    expect((await get('/submissions/sub-tickets/attachments/..%2F..%2Femails')).status).toBe(404)
  })

  it('502s when Resend fails rather than serving a broken file', async () => {
    resend()
      .intercept({ path: `/emails/receiving/${EMAIL_ID}/attachments/${PDF_ID}`, method: 'GET' })
      .reply(500, 'boom')

    expect((await get(`/submissions/sub-tickets/attachments/${PDF_ID}`)).status).toBe(502)
  })
})

describe('GET /contact/api/admin/submissions/:id/html', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM contact_submissions').run()
    fetchMock.activate()
    fetchMock.disableNetConnect()
  })

  afterEach(() => {
    fetchMock.assertNoPendingInterceptors()
    fetchMock.deactivate()
  })

  async function html(id: string) {
    const response = await get(`/submissions/${id}/html`)
    const body = await response.json<{ data?: { html: string | null } }>()
    return { status: response.status, html: body.data?.html }
  }

  it('returns the html part Resend holds', async () => {
    await insertRow('sub-html')
    resend()
      .intercept({ path: `/emails/receiving/${EMAIL_ID}`, method: 'GET' })
      .reply(200, JSON.stringify({ id: EMAIL_ID, text: 'plain', html: '<p>Designed</p>' }))

    expect(await html('sub-html')).toEqual({ status: 200, html: '<p>Designed</p>' })
  })

  it('is null for an email with no html part', async () => {
    await insertRow('sub-text')
    resend()
      .intercept({ path: `/emails/receiving/${EMAIL_ID}`, method: 'GET' })
      .reply(200, JSON.stringify({ id: EMAIL_ID, text: 'plain', html: null }))

    expect(await html('sub-text')).toEqual({ status: 200, html: null })
  })

  it('is null without a call for a row with no received email', async () => {
    await insertRow('sub-form', { resendId: null })
    await insertRow('sub-sent', {
      direction: 'outbound',
      resendId: 'b1b2c3d4-0000-4000-8000-0000000000aa'
    })

    expect(await html('sub-form')).toEqual({ status: 200, html: null })
    expect(await html('sub-sent')).toEqual({ status: 200, html: null })
  })

  it('404s when Resend no longer holds the email', async () => {
    await insertRow('sub-gone')
    resend()
      .intercept({ path: `/emails/receiving/${EMAIL_ID}`, method: 'GET' })
      .reply(404, JSON.stringify({ statusCode: 404, message: 'Email not found' }))

    expect((await html('sub-gone')).status).toBe(404)
  })

  it('is admin only', async () => {
    await insertRow('sub-html')
    const response = await get('/submissions/sub-html/html', {
      'X-Edge-Auth': 'test-edge-secret',
      'X-Hadoku-Tier': 'service'
    })
    expect(response.status).toBe(403)
  })
})
