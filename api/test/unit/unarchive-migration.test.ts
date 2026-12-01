/**
 * Migration 0014: every archived message back in the mailbox.
 *
 * The setup replays every migration on an empty database, so 0014 has nothing
 * to move there. These seed the archive the way the old nightly sweep left it
 * and replay 0014 over it, which is what it does once in production.
 */
import { env } from 'cloudflare:test'
import { describe, it, expect, beforeEach } from 'vitest'
import { splitStatements } from '../sql'
// @ts-expect-error — .sql imports handled by vite plugin
import migration0014 from '../../migrations/0014_unarchive_mail.sql'

const DAY = 24 * 60 * 60 * 1000

async function runMigration() {
  await env.DB.batch(
    (splitStatements(migration0014 as string) as string[]).map(stmt => env.DB.prepare(stmt))
  )
}

async function archive(id: string, opts: { userAgent: string | null; status?: string }) {
  await env.DB.prepare(
    `INSERT INTO contact_submissions_archive
       (id, name, email, message, status, created_at, archived_at, ip_address, user_agent, referrer)
     VALUES (?, 'geico', 'geico@e.geico.com', 'Subject: offer\n\nbody', ?, ?, ?, NULL, ?, NULL)`
  )
    .bind(id, opts.status ?? 'unread', Date.now() - 60 * DAY, Date.now() - 20 * DAY, opts.userAgent)
    .run()
}

interface Restored {
  id: string
  status: string
  direction: string
  recipient: string | null
  resend_email_id: string | null
  deleted_at: number | null
  message: string
  created_at: number
}

async function live(id: string): Promise<Restored | null> {
  return env.DB.prepare('SELECT * FROM contact_submissions WHERE id = ?').bind(id).first<Restored>()
}

async function archived(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    'SELECT id FROM contact_submissions_archive ORDER BY id'
  ).all<{ id: string }>()
  return results.map(r => r.id)
}

describe('migration 0014 — unarchive', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM contact_submissions_archive').run()
    await env.DB.prepare('DELETE FROM inbound_email_ledger').run()
  })

  it('moves an archived message back, whole, and empties the archive', async () => {
    await archive('inbound', { userAgent: 'Resend Inbound Email' })
    await env.DB.prepare(
      `INSERT INTO inbound_email_ledger (resend_email_id, submission_id, ingested_at, source, outcome)
       VALUES ('em_1', 'inbound', 0, 'webhook', 'stored')`
    ).run()

    await runMigration()

    const row = await live('inbound')
    expect(row).toMatchObject({
      status: 'unread',
      direction: 'inbound',
      recipient: null,
      resend_email_id: 'em_1',
      deleted_at: null,
      message: 'Subject: offer\n\nbody'
    })
    expect(Date.now() - row!.created_at).toBeGreaterThan(59 * DAY)
    expect(await archived()).toEqual([])
  })

  it('reads an operator send (no user agent) as outbound', async () => {
    await archive('sent', { userAgent: null, status: 'read' })
    await runMigration()
    expect((await live('sent'))?.direction).toBe('outbound')
  })

  it('returns a trashed message to the trash with a fresh purge clock', async () => {
    await archive('trashed', { userAgent: 'Resend Inbound Email', status: 'deleted' })
    const before = Date.now()
    await runMigration()

    const row = await live('trashed')
    expect(row?.status).toBe('deleted')
    // unixepoch() is whole seconds.
    expect(row!.deleted_at!).toBeGreaterThanOrEqual(before - 1000)
  })

  it('keeps the live copy of a row that is in both tables', async () => {
    await archive('both', { userAgent: 'Resend Inbound Email' })
    await env.DB.prepare(
      `INSERT INTO contact_submissions (id, name, email, message, status, created_at, recipient)
       VALUES ('both', 'geico', 'geico@e.geico.com', 'live copy', 'read', ?, 'matthaeus@hadoku.me')`
    )
      .bind(Date.now() - 60 * DAY)
      .run()

    await runMigration()

    const row = await live('both')
    expect(row).toMatchObject({ message: 'live copy', recipient: 'matthaeus@hadoku.me' })
    expect(await archived()).toEqual([])
  })

  it('leaves a row in the archive rather than lose it when it cannot land', async () => {
    // A Resend id another live row already holds: the UNIQUE index refuses the
    // insert, so the row must stay where it is.
    await archive('clash', { userAgent: 'Resend Inbound Email' })
    await env.DB.prepare(
      `INSERT INTO inbound_email_ledger (resend_email_id, submission_id, ingested_at, source, outcome)
       VALUES ('em_dup', 'clash', 0, 'webhook', 'stored')`
    ).run()
    await env.DB.prepare(
      `INSERT INTO contact_submissions (id, name, email, message, status, created_at, resend_email_id)
       VALUES ('holder', 'x', 'x@example.com', 'x', 'read', 0, 'em_dup')`
    ).run()

    await runMigration()

    expect(await live('clash')).toBeNull()
    expect(await archived()).toEqual(['clash'])
  })
})
