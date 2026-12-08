/**
 * Contact submission storage operations
 */

import { BUCKET_TRASH_AFTER_DAYS, RETENTION_CONFIG, PAGINATION_DEFAULTS } from '../constants'
import type { MailCategory } from '../services/mail-classifier'

export interface StoredSubmission {
  id: string
  name: string
  email: string
  message: string
  status: 'unread' | 'read' | 'archived' | 'deleted'
  created_at: number
  deleted_at: number | null
  ip_address: string | null
  user_agent: string | null
  referrer: string | null
  recipient: string | null
  direction: 'inbound' | 'outbound'
  /** Resend's id for the received email. NULL for web-form and outbound rows. */
  resend_email_id: string | null
  /**
   * Non-NULL means the mail was quarantined rather than accepted into the
   * inbox. It is still a real, readable row — the point is that nothing is
   * silently discarded any more.
   */
  filtered_reason: string | null
  /**
   * When this mail entered the Spam folder, and the start of its
   * SPAM_RETENTION_DAYS countdown. Non-NULL exactly when
   * `filtered_reason = 'blocked'`; NULL for every other row.
   */
  spammed_at: number | null
  /**
   * The bucket this mail is filed in (services/mail-classifier.ts). NULL on an
   * outbound row, and on a received row daily maintenance has yet to sort.
   */
  category: MailCategory | null
  /** 1 when the operator filed this one message by hand; rule changes leave it. */
  category_pinned: number
  /**
   * When the operator last took this message out of the trash. A restored
   * message is exempt from its bucket's clock (`trashExpiredMail`).
   */
  restored_at: number | null
}

/**
 * Why a mail was quarantined instead of accepted.
 *
 * The two are not degrees of the same thing, and the difference is what the
 * operator has said:
 *
 *   not_whitelisted  nobody has vouched for this sender yet. Reviewable in
 *                    Filtered, and kept like any other mail.
 *   blocked          the operator judged this sender unwanted. Spam folder,
 *                    destroyed after 90 days.
 *
 * Retrieval failures are deliberately NOT a reason: a mail whose body we could
 * not fetch is left unledgered so the next sweep retries it with a real body,
 * rather than being frozen as a permanent stub.
 */
export type FilteredReason = 'not_whitelisted' | 'blocked'

export interface CreateSubmissionParams {
  name: string
  email: string
  message: string
  ip_address: string | null
  user_agent: string | null
  referrer: string | null
  recipient?: string | null
  direction?: 'inbound' | 'outbound'
  resend_email_id?: string | null
  filtered_reason?: FilteredReason | null
  /**
   * Start of the spam retention clock. Set only alongside
   * `filtered_reason: 'blocked'`; ingest passes `Date.now()`.
   */
  spammed_at?: number | null
  /** Overrides the direction-derived default. Used to backfill old mail as read. */
  status?: 'unread' | 'read'
  /** The bucket a received message is filed in. Absent on outbound mail. */
  category?: MailCategory | null
}

export interface SubmissionStats {
  /** Live, non-spam mail. Spam is excluded — a blocked sender must not inflate it. */
  total: number
  /** Likewise spam-free, so blocked mail can never drive the unread badge. */
  unread: number
  read: number
  archived: number
  deleted: number
  spam: number
}

export async function createSubmission(
  db: D1Database,
  params: CreateSubmissionParams
): Promise<StoredSubmission> {
  // `crypto` is a bare global in the Workers runtime, declared by
  // @cloudflare/workers-types as `declare const` — which TypeScript does NOT
  // expose as a property of `globalThis`. Reaching through globalThis was the
  // reason the cast existed, and the cast is what hid that it did not typecheck.
  const id = crypto.randomUUID()
  const created_at = Date.now()

  const direction = params.direction ?? 'inbound'
  const status = params.status ?? (direction === 'outbound' ? 'read' : 'unread')

  await db
    .prepare(
      `INSERT INTO contact_submissions
			(id, name, email, message, status, created_at, ip_address, user_agent, referrer, recipient, direction, resend_email_id, filtered_reason, spammed_at, category)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      params.name,
      params.email,
      params.message,
      status,
      created_at,
      params.ip_address,
      params.user_agent,
      params.referrer,
      params.recipient ?? null,
      direction,
      params.resend_email_id ?? null,
      params.filtered_reason ?? null,
      params.spammed_at ?? null,
      params.category ?? null
    )
    .run()

  const result: StoredSubmission = {
    id,
    name: params.name,
    email: params.email,
    message: params.message,
    status,
    created_at,
    ip_address: params.ip_address,
    user_agent: params.user_agent,
    referrer: params.referrer,
    recipient: params.recipient ?? null,
    deleted_at: null,
    direction,
    resend_email_id: params.resend_email_id ?? null,
    filtered_reason: params.filtered_reason ?? null,
    spammed_at: params.spammed_at ?? null,
    category: params.category ?? null,
    category_pinned: 0,
    restored_at: null
  }

  return result
}

/**
 * Stamp a Resend id onto a submission the webhook stored BEFORE this column
 * existed, instead of inserting a duplicate.
 *
 * Without this, the first reconciliation sweep would re-ingest every email the
 * webhook had already handled — the user would open the command station and
 * find two of everything from the last 30 days. Inbound rows are written by
 * the webhook with a known shape (`email` = the cleaned sender, `recipient` =
 * the destination mailbox, `message` = `Subject: {subject}\n\n{body}`), so
 * that triple identifies the row precisely enough to adopt it.
 *
 * Only ever touches a row whose resend_email_id IS NULL, so a correctly
 * stamped row can never be re-pointed at a different email.
 *
 * Returns the adopted submission id, or null if there was nothing to adopt.
 */
export async function adoptSubmissionForResendId(
  db: D1Database,
  params: { resendEmailId: string; email: string; recipient: string | null; subject: string }
): Promise<string | null> {
  // Some row already carries this id, so the mail IS stored and only the
  // ledger entry is missing — a sweep that died between the INSERT and the
  // ledger write leaves exactly that state. Hand the id back so the caller
  // ledgers it and stops. Falling through instead would drive the id into the
  // UNIQUE index (from the adopt UPDATE or the later INSERT), throw, skip the
  // ledger write again, and wedge this email into a permanent retry loop.
  const stamped = await db
    .prepare(
      `SELECT id FROM contact_submissions
			WHERE resend_email_id = ?
			LIMIT 1`
    )
    .bind(params.resendEmailId)
    .first<{ id: string }>()

  if (stamped) return stamped.id

  // Prefix-match with substr(), NOT `message LIKE 'Subject: ...%'`: D1 caps a
  // LIKE/GLOB pattern at 50 bytes and raises "LIKE or GLOB pattern too
  // complex" past it, so any subject over ~40 characters threw here — and
  // since a throw skips the ledger write, every such email retried forever.
  // length() is evaluated by SQLite on the same bound string it slices, so the
  // two agree on character counting even for astral-plane subjects.
  const messagePrefix = `Subject: ${params.subject}`
  const candidate = await db
    .prepare(
      `SELECT id FROM contact_submissions
			WHERE resend_email_id IS NULL
				AND direction = 'inbound'
				AND email = ?
				AND recipient IS ?
				AND substr(message, 1, length(?)) = ?
			ORDER BY created_at DESC
			LIMIT 1`
    )
    .bind(params.email, params.recipient, messagePrefix, messagePrefix)
    .first<{ id: string }>()

  if (!candidate) return null

  // The WHERE clause repeats `resend_email_id IS NULL`: between the SELECT and
  // this UPDATE a concurrent sweep could have claimed the same row, and D1
  // gives us no transaction spanning the two.
  const updated = await db
    .prepare(
      `UPDATE contact_submissions SET resend_email_id = ?
			WHERE id = ? AND resend_email_id IS NULL`
    )
    .bind(params.resendEmailId, candidate.id)
    .run()

  return (updated.meta?.changes ?? 0) > 0 ? candidate.id : null
}

/**
 * Which slice of the mailbox a list read wants.
 *
 * The filters exist so a folder can be paged ON ITS OWN. The list used to be
 * one newest-first walk over every live row, with the caller sorting rows into
 * folders afterwards — which works until one mailbox outnumbers the rest. On
 * 2026-11-19 the live table held 1,044 rows and 927 of them were npm publish
 * notifications to a single alias, arriving at ~200 a day: a page of 100 was
 * under half a day of that one mailbox, and the mail a person actually wanted
 * was ten pages down.
 */
export interface SubmissionFilter {
  /** Only rows addressed to one of these. Empty or absent: no restriction. */
  mailboxes?: readonly string[]
  /**
   * Rows addressed to none of these. A row with NO recipient is kept: it is
   * not addressed to an excluded mailbox, and SQL's `NOT IN` would otherwise
   * drop it (NULL NOT IN (...) is unknown, not true).
   */
  excludeMailboxes?: readonly string[]
  /**
   * Only what these buckets' folders show: received mail filed in one of them
   * and not quarantined. Empty or absent: no restriction.
   */
  categories?: readonly MailCategory[]
  /**
   * Everything those buckets' folders do NOT show: the exact complement of
   * `categories`, so the two reads together are the whole mailbox. Sent mail,
   * quarantined mail and unsorted mail are therefore kept.
   */
  excludeCategories?: readonly MailCategory[]
  /**
   * `live` (the default) is everything not in the trash, `only` is the trash
   * and nothing else, `include` is both.
   */
  deleted?: 'live' | 'only' | 'include'
  /**
   * Lower-cased search terms (utils/search-terms.ts), every one of which must
   * appear in the row. Empty or absent: no restriction.
   */
  terms?: readonly string[]
}

/**
 * What a search term is matched against: the correspondent, both addresses and
 * the stored message (the inbound subject line is glued onto its front).
 *
 * `char(10)` between the parts, so a term never matches across the seam of two
 * columns. `instr`, not LIKE, so a `%` or `_` a person types is a character and
 * not a wildcard. SQLite's `lower` folds ASCII only, so a term with an accented
 * capital matches only the same capital.
 */
const SEARCH_HAYSTACK = `lower(name || char(10) || email || char(10) || coalesce(recipient, '') || char(10) || message)`

/**
 * How many mailbox addresses one filter may name. Each is a bound parameter
 * and D1 binds at most 100 per statement; this leaves room for both lists plus
 * LIMIT and OFFSET with a wide margin, and is far past any real folder rail.
 */
export const MAX_FILTER_MAILBOXES = 40

/**
 * A row a bucket folder shows: filed in one of `count` bound buckets, received,
 * and not quarantined. Spam and Filtered are folders of their own, whatever
 * bucket the mail would otherwise be in.
 */
function inBuckets(count: number): string {
  const marks = Array.from({ length: count }, () => '?').join(', ')
  return `category IN (${marks}) AND filtered_reason IS NULL AND (direction IS NULL OR direction != 'outbound')`
}

function submissionWhere(filter: SubmissionFilter): { sql: string; binds: string[] } {
  const clauses: string[] = []
  const binds: string[] = []

  const deleted = filter.deleted ?? 'live'
  if (deleted === 'live') clauses.push(`status != 'deleted'`)
  if (deleted === 'only') clauses.push(`status = 'deleted'`)

  const mailboxes = filter.mailboxes ?? []
  if (mailboxes.length > 0) {
    clauses.push(`recipient IN (${mailboxes.map(() => '?').join(', ')})`)
    binds.push(...mailboxes)
  }

  const excluded = filter.excludeMailboxes ?? []
  if (excluded.length > 0) {
    clauses.push(`(recipient IS NULL OR recipient NOT IN (${excluded.map(() => '?').join(', ')}))`)
    binds.push(...excluded)
  }

  const categories = filter.categories ?? []
  if (categories.length > 0) {
    clauses.push(`(${inBuckets(categories.length)})`)
    binds.push(...categories)
  }

  const excludedCategories = filter.excludeCategories ?? []
  if (excludedCategories.length > 0) {
    clauses.push(`NOT coalesce(${inBuckets(excludedCategories.length)}, 0)`)
    binds.push(...excludedCategories)
  }

  for (const term of filter.terms ?? []) {
    clauses.push(`instr(${SEARCH_HAYSTACK}, ?) > 0`)
    binds.push(term)
  }

  return { sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', binds }
}

/** One page of the mailbox, newest first, narrowed by `filter`. */
export async function listSubmissions(
  db: D1Database,
  limit: number = PAGINATION_DEFAULTS.LIMIT,
  offset: number = PAGINATION_DEFAULTS.OFFSET,
  filter: SubmissionFilter = {}
): Promise<StoredSubmission[]> {
  const where = submissionWhere(filter)
  const result = await db
    .prepare(
      `SELECT * FROM contact_submissions
			${where.sql}
			ORDER BY created_at DESC
			LIMIT ? OFFSET ?`
    )
    .bind(...where.binds, limit, offset)
    .all<StoredSubmission>()

  return result.results ?? []
}

/** One mailbox and how much mail is in its folder. */
export interface MailboxCount {
  recipient: string
  total: number
}

/**
 * Every mailbox that holds mail, with its folder's size.
 *
 * Counts what a per-mailbox folder SHOWS: received, live, not quarantined. It
 * is what lets a client draw the folder rail without having every row in hand
 * — a mailbox it has deliberately not downloaded still gets its folder.
 */
export async function getMailboxCounts(db: D1Database): Promise<MailboxCount[]> {
  const result = await db
    .prepare(
      `SELECT recipient, COUNT(*) AS total FROM contact_submissions
			WHERE recipient IS NOT NULL
				AND status != 'deleted'
				AND direction != 'outbound'
				AND filtered_reason IS NULL
			GROUP BY recipient
			ORDER BY total DESC`
    )
    .all<MailboxCount>()

  return result.results ?? []
}

export async function getSubmissionById(
  db: D1Database,
  id: string
): Promise<StoredSubmission | null> {
  const result = await db
    .prepare(`SELECT * FROM contact_submissions WHERE id = ?`)
    .bind(id)
    .first<StoredSubmission>()

  return result
}

/**
 * Give a web-form row a subject. There is no subject column; the Inbox reads
 * one from the `Subject: X\n\n<body>` envelope inbound mail is stored in, so a
 * row given that envelope displays exactly like a real email's.
 *
 * Refuses a row that already has one, so a retry cannot stack two envelopes.
 */
export async function setSubmissionSubject(
  db: D1Database,
  id: string,
  subject: string
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE contact_submissions
			SET message = 'Subject: ' || ? || char(10, 10) || message
			WHERE id = ? AND substr(message, 1, 9) != 'Subject: '`
    )
    .bind(subject, id)
    .run()

  return (result.meta?.changes ?? 0) > 0
}

export async function updateSubmissionStatus(
  db: D1Database,
  id: string,
  status: 'unread' | 'read' | 'archived'
): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE contact_submissions SET status = ? WHERE id = ?`)
    .bind(status, id)
    .run()

  return result.success
}

export async function deleteSubmission(db: D1Database, id: string): Promise<boolean> {
  const deleted_at = Date.now()
  const result = await db
    .prepare(`UPDATE contact_submissions SET status = 'deleted', deleted_at = ? WHERE id = ?`)
    .bind(deleted_at, id)
    .run()

  return result.success
}

export async function restoreSubmission(db: D1Database, id: string): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE contact_submissions SET status = 'unread', deleted_at = NULL, restored_at = ? WHERE id = ?`
    )
    .bind(Date.now(), id)
    .run()

  return result.success
}

export interface BucketExpiry {
  category: MailCategory
  /** The bucket's clock, in days from arrival. */
  days: number
  /** Messages moved to the trash on this run. */
  trashed: number
}

/**
 * Move mail to the trash once its bucket's clock runs out
 * (BUCKET_TRASH_AFTER_DAYS). One entry per bucket that has a clock.
 *
 * The age is taken from arrival, and the message goes to the trash, not out of
 * the table: the trash keeps it for TRASH_RETENTION_DAYS, where it can still be
 * read and restored.
 *
 * Left alone:
 *   - a message the operator restored (`restored_at`). It is still past the
 *     clock, so without this it would return to the trash the same night;
 *   - quarantined and blocked mail. Neither is shown in a bucket's folder, and
 *     spam has its own, longer clock.
 */
export async function trashExpiredMail(db: D1Database): Promise<BucketExpiry[]> {
  const now = Date.now()
  const expiries: BucketExpiry[] = []

  for (const [category, days] of Object.entries(BUCKET_TRASH_AFTER_DAYS) as [
    MailCategory,
    number
  ][]) {
    const result = await db
      .prepare(
        `UPDATE contact_submissions SET status = 'deleted', deleted_at = ?
         WHERE category = ? AND created_at < ?
           AND status != 'deleted' AND restored_at IS NULL AND filtered_reason IS NULL`
      )
      .bind(now, category, now - days * 24 * 60 * 60 * 1000)
      .run()

    expiries.push({ category, days, trashed: result.meta?.changes ?? 0 })
  }

  return expiries
}

export async function purgeOldDeletedSubmissions(db: D1Database): Promise<number> {
  const retentionMs = RETENTION_CONFIG.TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000
  const cutoffTime = Date.now() - retentionMs

  // A soft-deleted submission an appointment still references cannot be
  // hard-deleted (appointments.submission_id FK, no ON DELETE) — skip it until
  // that appointment is gone, or the purge throws FOREIGN KEY constraint and
  // daily-maintenance fails. IS NOT NULL: a NULL in a NOT IN set voids the
  // predicate.
  const result = await db
    .prepare(
      `DELETE FROM contact_submissions
       WHERE status = 'deleted' AND deleted_at IS NOT NULL AND deleted_at < ?
         AND id NOT IN (SELECT submission_id FROM appointments WHERE submission_id IS NOT NULL)`
    )
    .bind(cutoffTime)
    .run()

  return result.meta?.changes ?? 0
}

/**
 * Clear every lingering `not_whitelisted` stamp. Returns the count.
 *
 * For deployments that have switched the whitelist tier off
 * (INBOUND_WHITELIST_MODE=accept-all). Turning the gate off stops NEW mail being
 * stamped, but says nothing about mail already carrying the stamp — which then
 * sits in Filtered, quarantined by a policy that no longer exists, for as long
 * as the row survives. Daily maintenance calls this so storage converges on the
 * policy instead of preserving a fossil of the previous one.
 *
 * Blocked mail is untouched: `filtered_reason = 'not_whitelisted'` is the whole
 * predicate, so Spam and its retention clock are out of scope by construction.
 *
 * Idempotent, and a no-op on every run after the first — which is the point.
 * Switching the gate back ON does not re-stamp these rows, and should not: they
 * are mail the operator has had in the Inbox and left there.
 */
export async function releaseQuarantinedSubmissions(db: D1Database): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE contact_submissions SET filtered_reason = NULL
       WHERE filtered_reason = 'not_whitelisted'`
    )
    .run()

  return result.meta?.changes ?? 0
}

export async function getSubmissionStats(db: D1Database): Promise<SubmissionStats> {
  const result = await db
    .prepare(
      `SELECT
				SUM(CASE WHEN status != 'deleted' AND spammed_at IS NULL THEN 1 ELSE 0 END) as total,
				SUM(CASE WHEN status = 'unread' AND spammed_at IS NULL THEN 1 ELSE 0 END) as unread,
				SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END) as read,
				SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) as archived,
				SUM(CASE WHEN status = 'deleted' THEN 1 ELSE 0 END) as deleted,
				SUM(CASE WHEN spammed_at IS NOT NULL THEN 1 ELSE 0 END) as spam
			FROM contact_submissions`
    )
    .first<SubmissionStats>()

  return result ?? { total: 0, unread: 0, read: 0, archived: 0, deleted: 0, spam: 0 }
}

/**
 * Hard-delete spam whose SPAM_RETENTION_DAYS window has closed.
 *
 * Scans `spammed_at`, not `created_at`: the clock starts when the sender was
 * blocked, so a freshly-blocked backlog of year-old mail gets its full 90 days
 * of "actually, undo that" rather than evaporating on the next nightly run.
 *
 * Same appointments FK guard as the trash purge — `appointments.submission_id`
 * references contact_submissions(id) with no ON DELETE clause, so deleting a row a
 * booked appointment still points at raises FOREIGN KEY constraint and fails the
 * whole daily-maintenance job. `IS NOT NULL` is required: a NULL inside a NOT IN
 * set makes the predicate unknown and matches nothing.
 */
export async function purgeOldSpamSubmissions(db: D1Database): Promise<number> {
  const retentionMs = RETENTION_CONFIG.SPAM_RETENTION_DAYS * 24 * 60 * 60 * 1000
  const cutoffTime = Date.now() - retentionMs

  const result = await db
    .prepare(
      `DELETE FROM contact_submissions
       WHERE filtered_reason = 'blocked' AND spammed_at IS NOT NULL AND spammed_at < ?
         AND id NOT IN (SELECT submission_id FROM appointments WHERE submission_id IS NOT NULL)`
    )
    .bind(cutoffTime)
    .run()

  return result.meta?.changes ?? 0
}
