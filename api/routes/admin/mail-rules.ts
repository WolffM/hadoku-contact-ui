/**
 * Admin mail-rule routes: which bucket a message is filed in, and why.
 *
 *   GET    /mail-rules          the rules, in the order they are tried
 *   POST   /mail-rules          add a rule, or change an existing one's bucket
 *   DELETE /mail-rules/:id      remove a rule
 *   POST   /mail-category       file messages by hand, optionally with a rule
 *                               for their sender
 *
 * Every write re-sorts the mailbox before it answers, so the next list read
 * already shows the result. Messages filed by hand stay where they were put.
 *
 * The sender rule `POST /mail-category` can add is DERIVED from the message,
 * the way the Block button derives its pattern: the client names a message and
 * says "always", and never builds an address.
 */

import { Hono } from 'hono'
import { badRequest, notFound, serverError } from '../../utils/responses'
import {
  deleteMailRule,
  getMailRules,
  getSubmissionById,
  reclassifyMail,
  setMailCategory,
  upsertMailRule
} from '../../storage'
import { isMailCategory, MAIL_CATEGORIES, normalizeRule } from '../../services/mail-classifier'
import { adminOk } from './index'
import type { AppContext } from '../../types'

/** How many messages one hand-filing may name: a whole conversation, not a mailbox. */
const MAX_MOVE_IDS = 500

export function createMailRuleRoutes() {
  const app = new Hono<AppContext>()

  app.get('/mail-rules', async c => {
    try {
      return adminOk(c, { rules: await getMailRules(c.env.DB), categories: MAIL_CATEGORIES })
    } catch (error) {
      console.error('Error fetching mail rules:', error)
      return serverError(c, 'Failed to fetch mail rules')
    }
  })

  app.post('/mail-rules', async c => {
    try {
      const normalized = normalizeRule(await c.req.json().catch(() => ({})))
      if ('error' in normalized) return badRequest(c, normalized.error)

      const rule = await upsertMailRule(c.env.DB, normalized)
      const { changed } = await reclassifyMail(c.env.DB)

      return adminOk(c, { rule, refiled: changed })
    } catch (error) {
      console.error('Error saving mail rule:', error)
      return serverError(c, 'Failed to save mail rule')
    }
  })

  app.delete('/mail-rules/:id', async c => {
    try {
      const removed = await deleteMailRule(c.env.DB, c.req.param('id'))
      if (!removed) return notFound(c, 'Mail rule')

      const { changed } = await reclassifyMail(c.env.DB)

      return adminOk(c, { refiled: changed })
    } catch (error) {
      console.error('Error deleting mail rule:', error)
      return serverError(c, 'Failed to delete mail rule')
    }
  })

  /**
   * File messages in a bucket.
   *
   *   ids       the messages (one conversation's worth)
   *   category  the bucket
   *   always    true: also file everything from the sender of `ids[0]` there,
   *             now and from here on, as an address rule
   *
   * Without `always` the messages are pinned, so a later rule change leaves
   * them where the operator put them. With it they are unpinned and the rule
   * holds them: a pin would otherwise keep them out of reach of that same rule
   * the next time it is edited.
   */
  app.post('/mail-category', async c => {
    try {
      const body = await c.req.json().catch(() => ({}))

      if (!isMailCategory(body.category)) {
        return badRequest(c, `category must be one of: ${MAIL_CATEGORIES.join(', ')}`)
      }
      const ids: unknown = body.ids
      if (
        !Array.isArray(ids) ||
        ids.length === 0 ||
        ids.length > MAX_MOVE_IDS ||
        !ids.every((id): id is string => typeof id === 'string')
      ) {
        return badRequest(c, `ids must be 1 to ${MAX_MOVE_IDS} message ids`)
      }

      if (body.always !== true) {
        const moved = await setMailCategory(c.env.DB, ids, body.category, true)
        return adminOk(c, { moved, rule: null, refiled: 0 })
      }

      const anchor = await getSubmissionById(c.env.DB, ids[0] ?? '')
      if (!anchor) return notFound(c, 'Submission')
      // An outbound row's `email` is the address the operator wrote TO.
      if (anchor.direction === 'outbound') {
        return badRequest(c, 'Cannot make a sender rule from a message you sent')
      }

      const normalized = normalizeRule({ sender: anchor.email, category: body.category })
      if ('error' in normalized || normalized.sender_kind !== 'address') {
        return badRequest(c, `Cannot derive a sender rule from "${anchor.email}"`)
      }

      const rule = await upsertMailRule(c.env.DB, normalized)
      const moved = await setMailCategory(c.env.DB, ids, body.category, false)
      const { changed } = await reclassifyMail(c.env.DB)

      return adminOk(c, { moved, rule, refiled: changed })
    } catch (error) {
      console.error('Error filing mail:', error)
      return serverError(c, 'Failed to file mail')
    }
  })

  return app
}
