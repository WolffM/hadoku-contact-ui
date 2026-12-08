/**
 * A bucket's clock, against real D1.
 *
 * Codes mail goes to the trash seven days after it arrived. The sweep must
 * take nothing else: not a younger code, not another bucket's mail, not a
 * message the operator took back out of the trash.
 */
import { env } from 'cloudflare:test'
import { describe, it, expect, beforeEach } from 'vitest'
import { BUCKET_TRASH_AFTER_DAYS, RETENTION_CONFIG } from '../../constants'
import {
  deleteSubmission,
  purgeOldDeletedSubmissions,
  restoreSubmission,
  trashExpiredMail
} from '../../storage'

const DAY = 24 * 60 * 60 * 1000

interface Seed {
  id: string
  category: string
  ageDays: number
  filtered_reason?: string
}

async function seed({ id, category, ageDays, filtered_reason }: Seed): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO contact_submissions (id, name, email, message, status, created_at, category, filtered_reason)
     VALUES (?, 'Name', 'a@example.com', 'Subject: Your code\n\n123456', 'unread', ?, ?, ?)`
  )
    .bind(id, Date.now() - ageDays * DAY, category, filtered_reason ?? null)
    .run()
}

async function statusOf(id: string): Promise<string | undefined> {
  const row = await env.DB.prepare('SELECT status FROM contact_submissions WHERE id = ?')
    .bind(id)
    .first<{ status: string }>()
  return row?.status
}

describe('trashExpiredMail', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM appointments').run()
    await env.DB.prepare('DELETE FROM contact_submissions').run()
  })

  it('gives Codes a seven-day clock and no other bucket one', () => {
    expect(BUCKET_TRASH_AFTER_DAYS).toEqual({ codes: 7 })
  })

  it('trashes a code past the clock and leaves a younger one', async () => {
    await seed({ id: 'old', category: 'codes', ageDays: 8 })
    await seed({ id: 'young', category: 'codes', ageDays: 6 })

    await expect(trashExpiredMail(env.DB)).resolves.toEqual([
      { category: 'codes', days: 7, trashed: 1 }
    ])
    expect(await statusOf('old')).toBe('deleted')
    expect(await statusOf('young')).toBe('unread')
  })

  it('leaves every other bucket alone, however old', async () => {
    await seed({ id: 'person', category: 'people', ageDays: 400 })
    await seed({ id: 'receipt', category: 'receipts', ageDays: 400 })

    await expect(trashExpiredMail(env.DB)).resolves.toEqual([
      { category: 'codes', days: 7, trashed: 0 }
    ])
    expect(await statusOf('person')).toBe('unread')
    expect(await statusOf('receipt')).toBe('unread')
  })

  it('leaves quarantined and blocked mail on their own folders', async () => {
    await seed({ id: 'spam', category: 'codes', ageDays: 30, filtered_reason: 'blocked' })
    await seed({ id: 'held', category: 'codes', ageDays: 30, filtered_reason: 'not_whitelisted' })

    await trashExpiredMail(env.DB)

    expect(await statusOf('spam')).toBe('unread')
    expect(await statusOf('held')).toBe('unread')
  })

  it('never takes back a message the operator restored', async () => {
    await seed({ id: 'swept', category: 'codes', ageDays: 30 })
    await seed({ id: 'binned', category: 'codes', ageDays: 30 })

    await trashExpiredMail(env.DB)
    await restoreSubmission(env.DB, 'swept')
    // Deleted by hand, then restored: the same promise.
    await deleteSubmission(env.DB, 'binned')
    await restoreSubmission(env.DB, 'binned')

    await expect(trashExpiredMail(env.DB)).resolves.toEqual([
      { category: 'codes', days: 7, trashed: 0 }
    ])
    expect(await statusOf('swept')).toBe('unread')
    expect(await statusOf('binned')).toBe('unread')
  })

  it('starts the trash week at the sweep, not at arrival', async () => {
    await seed({ id: 'ancient', category: 'codes', ageDays: 400 })

    await trashExpiredMail(env.DB)

    // Arrived long before the trash cutoff, but trashed a moment ago.
    expect(400).toBeGreaterThan(RETENTION_CONFIG.TRASH_RETENTION_DAYS)
    await expect(purgeOldDeletedSubmissions(env.DB)).resolves.toBe(0)
    expect(await statusOf('ancient')).toBe('deleted')
  })
})
