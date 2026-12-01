/**
 * The trash purge, against real D1.
 *
 * `appointments.submission_id` references contact_submissions(id) with no ON
 * DELETE clause, so a purge that reached a submission a booking still points
 * at would throw FOREIGN KEY constraint and fail the whole daily-maintenance
 * job. The purge skips those rows instead.
 */
import { env } from 'cloudflare:test'
import { describe, it, expect, beforeEach } from 'vitest'
import { purgeOldDeletedSubmissions } from '../../storage'

const DAY = 24 * 60 * 60 * 1000

async function seedAppointment(id: string, submissionId: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO appointments
       (id, submission_id, name, email, slot_id, date, start_time, end_time, duration, timezone, platform, created_at, updated_at)
     VALUES (?, ?, 'A', 'a@example.com', ?, '2026-05-01', '2026-05-01T10:00:00Z', '2026-05-01T10:30:00Z', 30, 'UTC', 'discord', ?, ?)`
  )
    .bind(id, submissionId, `slot-${id}`, Date.now(), Date.now())
    .run()
}

async function count(id: string): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM contact_submissions WHERE id = ?')
    .bind(id)
    .first<{ c: number }>()
  return row?.c ?? 0
}

describe('purgeOldDeletedSubmissions', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM appointments').run()
    await env.DB.prepare('DELETE FROM contact_submissions').run()
  })

  async function seedDeleted(id: string, deletedAt: number): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO contact_submissions (id, name, email, message, status, created_at, deleted_at)
       VALUES (?, 'Name', 'a@example.com', 'hello', 'deleted', ?, ?)`
    )
      .bind(id, deletedAt, deletedAt)
      .run()
  }

  it('does not purge a soft-deleted submission still referenced by an appointment (FK-safe)', async () => {
    const old = Date.now() - 40 * DAY // older than the 7-day trash retention
    await seedDeleted('del-ref', old)
    await seedAppointment('appt-2', 'del-ref')
    await seedDeleted('del-free', old)

    await expect(purgeOldDeletedSubmissions(env.DB)).resolves.toBe(1)
    expect(await count('del-ref')).toBe(1) // referenced: kept
    expect(await count('del-free')).toBe(0) // unreferenced: purged
  })
})
