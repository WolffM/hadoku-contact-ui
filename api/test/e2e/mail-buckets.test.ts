/**
 * Mail buckets, end to end: mail is filed when it arrives, a rule write
 * re-files what is already stored, a message moved by hand stays put, and a
 * folder read returns exactly its bucket.
 */
import { env, SELF } from 'cloudflare:test'
import { fetchMock } from '../fetch-mock'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { reclassifyMail } from '../../storage'
import { MAILFEED_INBOUND_USER_AGENT } from '../../constants'
import { postWebhook } from './webhook-helpers'

const ADMIN_HEADERS = {
  'Content-Type': 'application/json',
  'X-Edge-Auth': 'test-edge-secret',
  'X-Hadoku-Tier': 'admin'
}

interface Rule {
  id: string
  sender: string | null
  sender_kind: string | null
  subject: string | null
  category: string
}

async function admin<T>(path: string, method = 'GET', body?: unknown) {
  const response = await SELF.fetch(`https://test.com/contact/api/admin${path}`, {
    method,
    headers: ADMIN_HEADERS,
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  const json = (await response.json()) as { data: T; message?: string }
  return { status: response.status, data: json.data, message: json.message }
}

interface Seed {
  id: string
  email: string
  subject?: string
  direction?: 'inbound' | 'outbound'
  filtered_reason?: string | null
  webForm?: boolean
  category?: string | null
}

async function seed(row: Seed) {
  await env.DB.prepare(
    `INSERT INTO contact_submissions
      (id, name, email, message, status, created_at, direction, filtered_reason, user_agent, category)
     VALUES (?, 'Sender', ?, ?, 'unread', ?, ?, ?, ?, ?)`
  )
    .bind(
      row.id,
      row.email,
      row.subject === undefined ? 'a form message' : `Subject: ${row.subject}\n\nbody`,
      Date.now(),
      row.direction ?? 'inbound',
      row.filtered_reason ?? null,
      row.webForm ? 'Mozilla/5.0' : MAILFEED_INBOUND_USER_AGENT,
      row.category ?? null
    )
    .run()
}

async function categoryOf(id: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT category FROM contact_submissions WHERE id = ?')
    .bind(id)
    .first<{ category: string | null }>()
  return row?.category ?? null
}

async function listIds(query: string): Promise<string[]> {
  const { data } = await admin<{ submissions: { id: string }[] }>(`/submissions${query}`)
  return data.submissions.map(s => s.id).sort()
}

describe('mail buckets', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM contact_submissions').run()
    await env.DB.prepare('DELETE FROM inbound_email_ledger').run()
  })

  describe('the starting rules', () => {
    it('ship with the package and come back in the order they are tried', async () => {
      const { status, data } = await admin<{ rules: Rule[]; categories: string[] }>('/mail-rules')

      expect(status).toBe(200)
      expect(data.categories).toContain('codes')
      expect(
        data.rules.some(r => r.subject === 'verification code' && r.category === 'codes')
      ).toBe(true)
      // Subject phrases are tried before bare domains.
      const firstDomain = data.rules.findIndex(r => r.sender_kind === 'domain' && !r.subject)
      const lastSubject = data.rules.findLastIndex(r => !r.sender && r.subject)
      expect(lastSubject).toBeLessThan(firstDomain)
    })
  })

  describe('on arrival', () => {
    beforeEach(() => {
      fetchMock.activate()
      fetchMock.disableNetConnect()
    })
    afterEach(() => fetchMock.deactivate())

    it('files an inbound email by its subject', async () => {
      fetchMock
        .get('https://api.resend.com')
        .intercept({ path: '/emails/receiving/em_code', method: 'GET' })
        .reply(200, JSON.stringify({ text: '123456', html: null }))

      const response = await postWebhook({
        email_id: 'em_code',
        from: 'Service <no-reply@service.example>',
        to: ['matthaeus@hadoku.me'],
        subject: 'Your verification code'
      })
      expect(response.status).toBe(200)

      const row = await env.DB.prepare(
        'SELECT category, category_pinned FROM contact_submissions WHERE resend_email_id = ?'
      )
        .bind('em_code')
        .first<{ category: string; category_pinned: number }>()
      expect(row).toEqual({ category: 'codes', category_pinned: 0 })
    })
  })

  describe('re-filing', () => {
    it('sorts mail stored without a bucket, and leaves sent mail alone', async () => {
      await seed({ id: 'code', email: 'no-reply@service.example', subject: 'Your security code' })
      await seed({ id: 'unknown', email: 'someone@service.example', subject: 'hello' })
      await seed({ id: 'form', email: 'visitor@somewhere.example', webForm: true })
      await seed({ id: 'test', email: 'e2e@example.com', webForm: true })
      await seed({ id: 'sent', email: 'friend@mail.example', subject: 'hi', direction: 'outbound' })

      expect(await reclassifyMail(env.DB)).toEqual({ scanned: 4, changed: 4 })

      expect(await categoryOf('code')).toBe('codes')
      expect(await categoryOf('unknown')).toBe('other')
      expect(await categoryOf('form')).toBe('people')
      expect(await categoryOf('test')).toBe('automated')
      expect(await categoryOf('sent')).toBeNull()

      // Nothing left to do: the pass is idempotent.
      expect(await reclassifyMail(env.DB)).toEqual({ scanned: 4, changed: 0 })
    })

    it('walks a mailbox larger than one page', async () => {
      const statements = Array.from({ length: 1050 }, (_, i) =>
        env.DB.prepare(
          `INSERT INTO contact_submissions (id, name, email, message, status, created_at, user_agent)
           VALUES (?, 'n', 'bot@registry.example', 'Subject: Successfully published x\n\nb', 'unread', ?, ?)`
        ).bind(`bulk-${i}`, 1000 + (i % 7), MAILFEED_INBOUND_USER_AGENT)
      )
      for (let i = 0; i < statements.length; i += 100) {
        await env.DB.batch(statements.slice(i, i + 100))
      }

      expect(await reclassifyMail(env.DB)).toEqual({ scanned: 1050, changed: 1050 })
      const filed = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM contact_submissions WHERE category = 'automated'`
      ).first<{ n: number }>()
      expect(filed?.n).toBe(1050)
    })
  })

  describe('POST /admin/mail-rules', () => {
    it('adds a sender rule and re-files that sender before answering', async () => {
      await seed({ id: 'n1', email: 'news@shop.example', subject: 'Spring catalogue' })
      await seed({ id: 'n2', email: 'news@shop.example', subject: 'Summer catalogue' })
      await seed({ id: 'o1', email: 'other@elsewhere.example', subject: 'hello' })
      await reclassifyMail(env.DB)

      const { status, data } = await admin<{ rule: Rule; refiled: number }>('/mail-rules', 'POST', {
        sender: 'News@Shop.Example',
        category: 'promotions'
      })

      expect(status).toBe(200)
      expect(data.rule).toMatchObject({ sender: 'news@shop.example', sender_kind: 'address' })
      expect(data.refiled).toBe(2)
      expect(await categoryOf('n1')).toBe('promotions')
      expect(await categoryOf('o1')).toBe('other')
    })

    it('changes the bucket of the rule already there instead of adding a second', async () => {
      const first = await admin<{ rule: Rule }>('/mail-rules', 'POST', {
        sender: 'shop.example',
        category: 'promotions'
      })
      const second = await admin<{ rule: Rule }>('/mail-rules', 'POST', {
        sender: '@shop.example',
        category: 'updates'
      })

      expect(second.data.rule.id).toBe(first.data.rule.id)
      expect(second.data.rule.category).toBe('updates')
      const { data } = await admin<{ rules: Rule[] }>('/mail-rules')
      expect(data.rules.filter(r => r.sender === 'shop.example')).toHaveLength(1)
    })

    it('refuses a rule with no sender and no subject, and an unknown bucket', async () => {
      expect((await admin('/mail-rules', 'POST', { category: 'updates' })).status).toBe(400)
      expect(
        (await admin('/mail-rules', 'POST', { sender: 'a@b.example', category: 'inbox' })).status
      ).toBe(400)
    })
  })

  describe('DELETE /admin/mail-rules/:id', () => {
    it('removes the rule and re-files what it held', async () => {
      await seed({ id: 'n1', email: 'news@shop.example', subject: 'Spring catalogue' })
      const { data } = await admin<{ rule: Rule }>('/mail-rules', 'POST', {
        sender: 'news@shop.example',
        category: 'promotions'
      })
      expect(await categoryOf('n1')).toBe('promotions')

      const removed = await admin<{ refiled: number }>(`/mail-rules/${data.rule.id}`, 'DELETE')

      expect(removed.status).toBe(200)
      expect(removed.data.refiled).toBe(1)
      expect(await categoryOf('n1')).toBe('other')
      expect((await admin(`/mail-rules/${data.rule.id}`, 'DELETE')).status).toBe(404)
    })
  })

  describe('POST /admin/mail-category', () => {
    it('files messages by hand and keeps them there through a rule change', async () => {
      await seed({ id: 'm1', email: 'someone@firm.example', subject: 'Quick question' })
      await seed({ id: 'm2', email: 'someone@firm.example', subject: 'Following up' })
      await reclassifyMail(env.DB)

      const { status, data } = await admin<{ moved: number; rule: Rule | null }>(
        '/mail-category',
        'POST',
        { ids: ['m1'], category: 'people' }
      )
      expect(status).toBe(200)
      expect(data).toMatchObject({ moved: 1, rule: null })

      await admin('/mail-rules', 'POST', { sender: 'firm.example', category: 'promotions' })

      expect(await categoryOf('m1')).toBe('people')
      expect(await categoryOf('m2')).toBe('promotions')
    })

    it('with always, writes an address rule from the message and files the sender by it', async () => {
      await seed({ id: 'a1', email: 'agent@firm.example', subject: 'Your quote' })
      await seed({ id: 'a2', email: 'agent@firm.example', subject: 'Your receipt' })
      await seed({ id: 'b1', email: 'billing@firm.example', subject: 'hello' })
      await reclassifyMail(env.DB)
      expect(await categoryOf('a2')).toBe('receipts')

      const { data } = await admin<{ moved: number; rule: Rule; refiled: number }>(
        '/mail-category',
        'POST',
        { ids: ['a1'], category: 'people', always: true }
      )

      expect(data.rule).toMatchObject({ sender: 'agent@firm.example', sender_kind: 'address' })
      // The address rule outranks the general "receipt" phrase.
      expect(await categoryOf('a1')).toBe('people')
      expect(await categoryOf('a2')).toBe('people')
      expect(await categoryOf('b1')).toBe('other')

      // Held by the rule, not a pin: changing the rule moves them again.
      await admin('/mail-rules', 'POST', { sender: 'agent@firm.example', category: 'updates' })
      expect(await categoryOf('a1')).toBe('updates')
    })

    it('never files sent mail, and refuses a sender rule made from it', async () => {
      await seed({ id: 's1', email: 'friend@mail.example', subject: 'hi', direction: 'outbound' })

      const moved = await admin<{ moved: number }>('/mail-category', 'POST', {
        ids: ['s1'],
        category: 'people'
      })
      expect(moved.data.moved).toBe(0)
      expect(await categoryOf('s1')).toBeNull()

      const always = await admin('/mail-category', 'POST', {
        ids: ['s1'],
        category: 'people',
        always: true
      })
      expect(always.status).toBe(400)
    })

    it('refuses an unknown bucket and an empty id list', async () => {
      expect((await admin('/mail-category', 'POST', { ids: ['x'], category: 'spam' })).status).toBe(
        400
      )
      expect((await admin('/mail-category', 'POST', { ids: [], category: 'people' })).status).toBe(
        400
      )
    })
  })

  describe('folder reads', () => {
    beforeEach(async () => {
      await seed({ id: 'code', email: 'a@x.example', subject: 's', category: 'codes' })
      await seed({ id: 'job', email: 'a@x.example', subject: 's', category: 'jobs' })
      await seed({ id: 'bot', email: 'a@x.example', subject: 's', category: 'automated' })
      await seed({
        id: 'bot-spam',
        email: 'a@x.example',
        subject: 's',
        category: 'automated',
        filtered_reason: 'blocked'
      })
      await seed({ id: 'unsorted', email: 'a@x.example', subject: 's' })
      await seed({ id: 'sent', email: 'a@x.example', subject: 's', direction: 'outbound' })
    })

    it('category returns what those folders show, and nothing quarantined', async () => {
      expect(await listIds('?category=automated')).toEqual(['bot'])
      expect(await listIds('?category=codes,jobs')).toEqual(['code', 'job'])
    })

    it('exclude_category is the exact complement, so sent, spam and unsorted mail is kept', async () => {
      expect(await listIds('?exclude_category=automated')).toEqual([
        'bot-spam',
        'code',
        'job',
        'sent',
        'unsorted'
      ])
    })

    it('refuses a bucket that does not exist', async () => {
      const { status } = await admin('/submissions?category=inbox')
      expect(status).toBe(400)
    })
  })

  it('is admin only', async () => {
    const response = await SELF.fetch('https://test.com/contact/api/admin/mail-rules', {
      headers: { ...ADMIN_HEADERS, 'X-Hadoku-Tier': 'service' }
    })
    expect(response.status).toBe(403)
  })
})
