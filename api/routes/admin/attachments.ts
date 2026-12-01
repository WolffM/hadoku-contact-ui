/**
 * An inbound email's attachments, listed and opened from the command station.
 *
 *   GET /submissions/:id/attachments                 what the email carried
 *   GET /submissions/:id/attachments/:attachmentId   one file, streamed
 *   GET /submissions/:id/html                        the html part, as sent
 *
 * All three read Resend on demand through the row's `resend_email_id`; see
 * services/inbound-attachments.ts for why nothing is stored at ingest. A row
 * with no Resend id (a web-form submission) or an outbound row (the id is a
 * SENT email, which has no received attachments) has none by definition, and
 * lists as empty without a call to Resend.
 */

import { Hono, type Context } from 'hono'
import { notFound, serverError } from '../../utils/responses'
import { getSubmissionById, type StoredSubmission } from '../../storage'
import {
  AttachmentError,
  attachmentHeaders,
  fetchAttachment,
  fetchReceivedHtml,
  isResendId,
  listAttachments
} from '../../services/inbound-attachments'
import { adminOk } from './index'
import type { AppContext } from '../../types'

function receivedEmailId(submission: StoredSubmission): string | null {
  if (submission.direction !== 'inbound' || !submission.resend_email_id) return null
  return isResendId(submission.resend_email_id) ? submission.resend_email_id : null
}

function attachmentFailure(c: Context<AppContext>, error: unknown, what: string): Response {
  if (error instanceof AttachmentError) {
    console.error(`[attachments] ${what}: ${error.message}`)
    return error.kind === 'gone'
      ? c.json({ success: false, error: error.message }, 404)
      : c.json({ success: false, error: error.message }, 502)
  }
  console.error(`[attachments] ${what}:`, error)
  return serverError(c, `Failed to ${what}`)
}

export function createAttachmentRoutes() {
  const app = new Hono<AppContext>()

  app.get('/submissions/:id/attachments', async c => {
    const submission = await getSubmissionById(c.env.DB, c.req.param('id'))
    if (!submission) return notFound(c, 'Submission not found')

    const emailId = receivedEmailId(submission)
    if (!emailId) return adminOk(c, { attachments: [] })

    const apiKey = c.env.RESEND_API_KEY
    if (!apiKey) return c.json({ success: false, error: 'Email service not configured' }, 503)

    try {
      c.header('Cache-Control', 'private, no-store')
      return adminOk(c, { attachments: await listAttachments(apiKey, emailId) })
    } catch (error) {
      return attachmentFailure(c, error, `list attachments of ${submission.id}`)
    }
  })

  app.get('/submissions/:id/attachments/:attachmentId', async c => {
    const attachmentId = c.req.param('attachmentId')
    if (!isResendId(attachmentId)) return notFound(c, 'Attachment')

    const submission = await getSubmissionById(c.env.DB, c.req.param('id'))
    if (!submission) return notFound(c, 'Submission not found')

    const emailId = receivedEmailId(submission)
    if (!emailId) return notFound(c, 'Attachment')

    const apiKey = c.env.RESEND_API_KEY
    if (!apiKey) return c.json({ success: false, error: 'Email service not configured' }, 503)

    try {
      const { attachment, body } = await fetchAttachment(apiKey, emailId, attachmentId)
      return new Response(body, { status: 200, headers: attachmentHeaders(attachment) })
    } catch (error) {
      return attachmentFailure(c, error, `open attachment ${attachmentId} of ${submission.id}`)
    }
  })

  // `html: null` for a row with no received email behind it, or an email
  // that had no html part: the stored text is then all there is.
  app.get('/submissions/:id/html', async c => {
    const submission = await getSubmissionById(c.env.DB, c.req.param('id'))
    if (!submission) return notFound(c, 'Submission not found')

    const emailId = receivedEmailId(submission)
    if (!emailId) return adminOk(c, { html: null })

    const apiKey = c.env.RESEND_API_KEY
    if (!apiKey) return c.json({ success: false, error: 'Email service not configured' }, 503)

    try {
      c.header('Cache-Control', 'private, no-store')
      return adminOk(c, { html: await fetchReceivedHtml(apiKey, emailId) })
    } catch (error) {
      return attachmentFailure(c, error, `read the html of ${submission.id}`)
    }
  })

  return app
}
