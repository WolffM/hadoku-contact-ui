/**
 * Admin submission management routes
 *
 * CRUD operations, search, stats, rate limit reset
 */

import { Hono } from 'hono'
import { badRequest, notFound, serverError } from '../../utils/responses'
import {
  listSubmissions,
  getMailboxCounts,
  MAX_FILTER_MAILBOXES,
  getSubmissionById,
  updateSubmissionStatus,
  deleteSubmission,
  restoreSubmission,
  purgeOldDeletedSubmissions,
  getSubmissionStats,
  getDatabaseSize,
  getAppointmentsBySubmissionIds,
  type StoredAppointment,
  type SubmissionFilter,
  type StoredSubmission
} from '../../storage'
import { cancelAppointmentForSubmission } from '../../services/appointment-cleanup'
import { resetRateLimit } from '../../rate-limit'
import { MAX_SEARCH_TERMS, parseSearchTerms } from '../../utils/search-terms'
import { isMailCategory, MAIL_CATEGORIES, type MailCategory } from '../../services/mail-classifier'
import { adminOk } from './index'
import type { AppContext } from '../../types'

/**
 * A submission plus the meeting it booked, if it booked one.
 *
 * The Inbox shows a form submission as a piece of mail, and a submission that
 * came through the scheduler IS the booking — but the two live in separate
 * tables, so the mail rendered with no time on it and the reader had to go
 * cross-reference the Appointments tab by name. The join happens here rather
 * than in SQL because the two tables share half their column names (`id`,
 * `name`, `email`, `message`, `status`, `created_at`) and a `SELECT *` join
 * would silently overwrite the submission's with the appointment's.
 */
type SubmissionWithAppointment = StoredSubmission & {
  appointment: StoredAppointment | null
}

async function withAppointments(
  db: D1Database,
  submissions: StoredSubmission[]
): Promise<SubmissionWithAppointment[]> {
  const byId = await getAppointmentsBySubmissionIds(
    db,
    submissions.map(s => s.id)
  )
  return submissions.map(submission => ({
    ...submission,
    appointment: byId.get(submission.id) ?? null
  }))
}

/** `a@x, b@x` → the addresses, lower-cased as ingest stores them, without blanks or repeats. */
function parseMailboxList(raw: string | undefined): string[] {
  if (!raw) return []
  return [...new Set(raw.split(',').map(part => part.trim().toLowerCase()))].filter(Boolean)
}

/** `codes, jobs` → the buckets named, or null when any name is not a bucket. */
function parseCategoryList(raw: string | undefined): MailCategory[] | null {
  if (!raw) return []
  const names = [...new Set(raw.split(',').map(part => part.trim().toLowerCase()))].filter(Boolean)
  return names.every(isMailCategory) ? names : null
}

export function createSubmissionRoutes() {
  const app = new Hono<AppContext>()

  /**
   * The mail list, newest first.
   *
   *   limit, offset      the page
   *   mailbox            comma-separated addresses: only mail addressed to them
   *   exclude_mailbox    comma-separated addresses: mail addressed to none of them
   *   category           comma-separated buckets: only what their folders show
   *                      (received, filed there, not quarantined)
   *   exclude_category   comma-separated buckets: everything their folders do
   *                      not show, so sent and quarantined mail is kept
   *   deleted=only       the trash instead of the live mailbox
   *   q                  search: every term must appear in the message, its
   *                      subject, or either address (utils/search-terms.ts)
   *
   * With no filter this is the whole live mailbox, as it always was. A search
   * reaches every message ever kept, however old: a client holds only the
   * newest pages, so a search over what it holds misses the rest. `mailboxes`
   * in the answer lists every mailbox holding mail, whatever the filter, so a
   * caller that left one out still knows it is there.
   */
  app.get('/submissions', async c => {
    try {
      const limit = Number(c.req.query('limit')) || 100
      const offset = Number(c.req.query('offset')) || 0

      const mailboxes = parseMailboxList(c.req.query('mailbox'))
      const excludeMailboxes = parseMailboxList(c.req.query('exclude_mailbox'))
      if (mailboxes.length + excludeMailboxes.length > MAX_FILTER_MAILBOXES) {
        return badRequest(c, `At most ${MAX_FILTER_MAILBOXES} mailboxes may be named in a filter`)
      }

      const categories = parseCategoryList(c.req.query('category'))
      const excludeCategories = parseCategoryList(c.req.query('exclude_category'))
      if (!categories || !excludeCategories) {
        return badRequest(c, `category must be one of: ${MAIL_CATEGORIES.join(', ')}`)
      }

      const deleted = c.req.query('deleted')
      if (deleted !== undefined && deleted !== 'only') {
        return badRequest(c, 'deleted must be: only')
      }

      const terms = parseSearchTerms(c.req.query('q') ?? '')
      if (terms.length > MAX_SEARCH_TERMS) {
        return badRequest(c, `At most ${MAX_SEARCH_TERMS} search terms`)
      }

      const filter: SubmissionFilter = {
        mailboxes,
        excludeMailboxes,
        categories,
        excludeCategories,
        deleted: deleted === 'only' ? 'only' : 'live',
        terms
      }

      const submissions = await withAppointments(
        c.env.DB,
        await listSubmissions(c.env.DB, limit, offset, filter)
      )
      const stats = await getSubmissionStats(c.env.DB)
      const mailboxCounts = await getMailboxCounts(c.env.DB)

      return adminOk(c, {
        submissions,
        stats,
        mailboxes: mailboxCounts,
        pagination: {
          limit,
          offset,
          total: stats.total
        }
      })
    } catch (error) {
      console.error('Error fetching submissions:', error)
      return serverError(c, 'Failed to fetch submissions')
    }
  })

  app.get('/submissions/:id', async c => {
    try {
      const id = c.req.param('id')
      const submission = await getSubmissionById(c.env.DB, id)

      if (!submission) {
        return notFound(c, 'Submission not found')
      }

      const [withAppointment] = await withAppointments(c.env.DB, [submission])

      return adminOk(c, { submission: withAppointment })
    } catch (error) {
      console.error('Error fetching submission:', error)
      return serverError(c, 'Failed to fetch submission')
    }
  })

  app.patch('/submissions/:id/status', async c => {
    try {
      const id = c.req.param('id')
      const body = await c.req.json()

      if (!body.status || !['unread', 'read', 'archived'].includes(body.status)) {
        return badRequest(c, 'Invalid status. Must be: unread, read, or archived')
      }

      const success = await updateSubmissionStatus(
        c.env.DB,
        id,
        body.status as 'unread' | 'read' | 'archived'
      )

      if (!success) {
        return notFound(c, 'Submission not found')
      }

      return adminOk(c, { success: true, message: 'Status updated successfully' })
    } catch (error) {
      console.error('Error updating submission status:', error)
      return serverError(c, 'Failed to update submission status')
    }
  })

  /**
   * Delete a submission — and cancel the meeting it booked, if it booked one.
   *
   * This is what the command station's delete button calls. It used to soft-
   * delete the message and nothing else, which left three things running behind
   * a row the operator had told the system to get rid of: the appointment stayed
   * `confirmed` so the slot stayed blocked, the mirrored calendar event stayed,
   * and a Discord booking's private space kept a live invite until its 8-day
   * sweep happened to reach it.
   *
   * The cancellation is awaited, not backgrounded. It writes the row that frees
   * the slot, and a response saying "deleted" before that lands would be the
   * same lie in a smaller window. The two external retractions inside it are
   * best-effort and cannot fail the delete — see services/appointment-cleanup.ts.
   */
  app.delete('/submissions/:id', async c => {
    try {
      const id = c.req.param('id')

      const success = await deleteSubmission(c.env.DB, id)

      if (!success) {
        return notFound(c, 'Submission not found')
      }

      const cancelledAppointment = await cancelAppointmentForSubmission(id, c.env)

      return adminOk(c, {
        success: true,
        message: cancelledAppointment
          ? 'Submission moved to trash and its meeting cancelled'
          : 'Submission moved to trash',
        cancelledAppointment
      })
    } catch (error) {
      console.error('Error deleting submission:', error)
      return serverError(c, 'Failed to delete submission')
    }
  })

  app.post('/submissions/:id/restore', async c => {
    try {
      const id = c.req.param('id')

      const success = await restoreSubmission(c.env.DB, id)

      if (!success) {
        return notFound(c, 'Submission not found')
      }

      return adminOk(c, { success: true, message: 'Submission restored successfully' })
    } catch (error) {
      console.error('Error restoring submission:', error)
      return serverError(c, 'Failed to restore submission')
    }
  })

  app.post('/purge-deleted', async c => {
    try {
      const purgedCount = await purgeOldDeletedSubmissions(c.env.DB)

      return adminOk(c, {
        success: true,
        message: `Permanently deleted ${purgedCount} submission(s) from trash`,
        purgedCount
      })
    } catch (error) {
      console.error('Error purging deleted submissions:', error)
      return serverError(c, 'Failed to purge deleted submissions')
    }
  })

  app.get('/stats', async c => {
    try {
      const stats = await getSubmissionStats(c.env.DB)
      const dbSize = await getDatabaseSize(c.env.DB)

      return adminOk(c, {
        submissions: stats,
        database: {
          // `available: false` means the size could not be read — the numbers
          // below are placeholders, not a measurement. Nulling them keeps the
          // command station from rendering a confident "0.00 MB / 0.00%",
          // which is what a refused PRAGMA displayed here for months. A client
          // that predates this field still reads the old keys and now gets
          // null instead of a fabricated zero.
          available: dbSize.available,
          sizeBytes: dbSize.available ? dbSize.sizeBytes : null,
          sizeMB: dbSize.available ? (dbSize.sizeBytes / (1024 * 1024)).toFixed(2) : null,
          percentUsed: dbSize.available ? dbSize.percentUsed.toFixed(2) : null,
          warning: dbSize.warning
        }
      })
    } catch (error) {
      console.error('Error fetching stats:', error)
      return serverError(c, 'Failed to fetch statistics')
    }
  })

  app.post('/rate-limit/reset', async c => {
    try {
      const body = await c.req.json()

      if (!body.ipAddress || typeof body.ipAddress !== 'string') {
        return badRequest(c, 'ipAddress is required')
      }

      await resetRateLimit(c.env.RATE_LIMIT_KV, body.ipAddress)

      return adminOk(c, {
        success: true,
        message: `Rate limit reset for IP: ${body.ipAddress}`
      })
    } catch (error) {
      console.error('Error resetting rate limit:', error)
      return serverError(c, 'Failed to reset rate limit')
    }
  })

  return app
}
