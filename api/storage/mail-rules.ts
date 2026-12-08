/**
 * Mail rules, and the bucket each message is filed in.
 *
 * The rules are rows; what they mean is in services/mail-classifier.ts. This
 * module reads and writes them and applies them to mail already stored.
 */

import { MAILFEED_INBOUND_USER_AGENT } from '../constants'
import {
  classifyMail,
  sortRules,
  subjectOf,
  type MailCategory,
  type MailRule,
  type NormalizedRule
} from '../services/mail-classifier'

/** Every rule, in the order the classifier tries them. */
export async function getMailRules(db: D1Database): Promise<MailRule[]> {
  const result = await db
    .prepare(`SELECT id, sender, sender_kind, subject, category, created_at FROM mail_rules`)
    .all<MailRule>()

  return sortRules(result.results ?? [])
}

/**
 * Add a rule, or change the bucket of the rule already matching the same
 * sender and subject. Returns the stored rule.
 */
export async function upsertMailRule(db: D1Database, rule: NormalizedRule): Promise<MailRule> {
  await db
    .prepare(
      `INSERT INTO mail_rules (id, sender, sender_kind, subject, category, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(coalesce(sender, ''), coalesce(subject, '')) DO UPDATE SET
         sender_kind = excluded.sender_kind,
         category = excluded.category`
    )
    .bind(
      crypto.randomUUID(),
      rule.sender,
      rule.sender_kind,
      rule.subject,
      rule.category,
      Date.now()
    )
    .run()

  const stored = await db
    .prepare(
      `SELECT id, sender, sender_kind, subject, category, created_at FROM mail_rules
       WHERE coalesce(sender, '') = ? AND coalesce(subject, '') = ?`
    )
    .bind(rule.sender ?? '', rule.subject ?? '')
    .first<MailRule>()

  if (!stored) throw new Error('mail rule was not stored')
  return stored
}

export async function deleteMailRule(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare(`DELETE FROM mail_rules WHERE id = ?`).bind(id).run()
  return (result.meta?.changes ?? 0) > 0
}

/** The bucket for one message about to be stored. */
export async function categoryFor(
  db: D1Database,
  mail: { email: string; subject: string; webForm: boolean }
): Promise<MailCategory> {
  return classifyMail(await getMailRules(db), mail)
}

/** Rows read per page of the re-sort, and ids written per UPDATE (D1 binds at most 100). */
const RECLASSIFY_PAGE = 1000
const UPDATE_CHUNK = 90

interface ReclassifyRow {
  id: string
  email: string
  head: string
  user_agent: string | null
  category: string | null
  created_at: number
}

export interface ReclassifyResult {
  /** Received messages read. */
  scanned: number
  /** Messages whose bucket changed. */
  changed: number
}

/**
 * Re-sort every received message against the current rules.
 *
 * Runs after any rule is written, so the mailbox always shows what the rules
 * say, and in daily maintenance, where it also sorts any row stored without a
 * bucket. A message the operator moved by hand (`category_pinned`) is left
 * where they put it.
 *
 * The whole mailbox is read, a page at a time, and only the rows whose bucket
 * differs are written. One pass for every kind of rule change: narrowing the
 * read to "the rows this rule could touch" would be a second statement of the
 * matching, in SQL, that had to agree with the classifier.
 */
export async function reclassifyMail(db: D1Database): Promise<ReclassifyResult> {
  const rules = await getMailRules(db)
  const moves = new Map<MailCategory, string[]>()
  let scanned = 0
  let cursor = { created_at: -1, id: '' }

  for (;;) {
    const page = await db
      .prepare(
        `SELECT id, email, substr(message, 1, 400) AS head, user_agent, category, created_at
         FROM contact_submissions
         WHERE (direction IS NULL OR direction != 'outbound') AND category_pinned = 0
           AND (created_at > ? OR (created_at = ? AND id > ?))
         ORDER BY created_at, id
         LIMIT ?`
      )
      .bind(cursor.created_at, cursor.created_at, cursor.id, RECLASSIFY_PAGE)
      .all<ReclassifyRow>()

    const rows = page.results ?? []
    for (const row of rows) {
      const category = classifyMail(rules, {
        email: row.email,
        subject: subjectOf(row.head),
        webForm: row.user_agent !== MAILFEED_INBOUND_USER_AGENT
      })
      if (category === row.category) continue
      const ids = moves.get(category)
      if (ids) ids.push(row.id)
      else moves.set(category, [row.id])
    }

    scanned += rows.length
    const last = rows[rows.length - 1]
    if (!last || rows.length < RECLASSIFY_PAGE) break
    cursor = { created_at: last.created_at, id: last.id }
  }

  const statements: ReturnType<D1Database['prepare']>[] = []
  let changed = 0
  for (const [category, ids] of moves) {
    changed += ids.length
    for (let i = 0; i < ids.length; i += UPDATE_CHUNK) {
      const chunk = ids.slice(i, i + UPDATE_CHUNK)
      statements.push(
        db
          .prepare(
            `UPDATE contact_submissions SET category = ?
             WHERE category_pinned = 0 AND id IN (${chunk.map(() => '?').join(', ')})`
          )
          .bind(category, ...chunk)
      )
    }
  }
  if (statements.length > 0) await db.batch(statements)

  return { scanned, changed }
}

/**
 * File these messages in a bucket by hand. Returns how many moved.
 *
 * `pinned` keeps them there when the rules change; pass false when a rule
 * covering them is being written in the same request, so the rule and not the
 * pin is what holds them. Outbound rows are never filed: Sent is their folder.
 */
export async function setMailCategory(
  db: D1Database,
  ids: readonly string[],
  category: MailCategory,
  pinned: boolean
): Promise<number> {
  let moved = 0
  for (let i = 0; i < ids.length; i += UPDATE_CHUNK) {
    const chunk = ids.slice(i, i + UPDATE_CHUNK)
    const result = await db
      .prepare(
        `UPDATE contact_submissions SET category = ?, category_pinned = ?
         WHERE (direction IS NULL OR direction != 'outbound') AND id IN (${chunk.map(() => '?').join(', ')})`
      )
      .bind(category, pinned ? 1 : 0, ...chunk)
      .run()
    moved += result.meta?.changes ?? 0
  }
  return moved
}
