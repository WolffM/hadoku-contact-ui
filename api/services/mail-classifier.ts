/**
 * Which bucket a received message belongs in.
 *
 * A message has one bucket, decided by the first rule that matches it. A rule
 * names a sender (one address, or a whole domain), a phrase the subject must
 * contain, or both. There is no ordering to maintain: precedence comes from
 * how specific the rule is (`ruleTier`), so the rule list can be edited in any
 * order and two rules can never tie by accident.
 *
 * The buckets, the precedence and the fallback are documented for operators in
 * AGENTS.md, "Mail buckets".
 *
 * No runtime imports: the rule list is plain data and the classifier is a pure
 * function over it, so the same code runs at ingest, in the re-sort after a
 * rule changes, and in tests without a database.
 */

/**
 * Every bucket, in the order that breaks a tie between two rules of the same
 * tier: the bucket that asks more of the reader wins. A subject of "Action
 * required: confirm your payment" matches a `todo` phrase and a `receipts`
 * phrase, and it is the one that needs doing.
 */
export const MAIL_CATEGORIES = [
  'todo',
  'codes',
  'security',
  'receipts',
  'jobs',
  'updates',
  'promotions',
  'automated',
  'people',
  'other'
] as const

export type MailCategory = (typeof MAIL_CATEGORIES)[number]

export function isMailCategory(value: unknown): value is MailCategory {
  return typeof value === 'string' && (MAIL_CATEGORIES as readonly string[]).includes(value)
}

export type RuleSenderKind = 'address' | 'domain'

export interface MailRule {
  id: string
  /** Lower-cased address (`a@b.c`) or bare domain (`b.c`); null is any sender. */
  sender: string | null
  /** Set exactly when `sender` is. */
  sender_kind: RuleSenderKind | null
  /** Lower-cased phrase the subject must contain; null is any subject. */
  subject: string | null
  category: MailCategory
  created_at: number
}

/** What the classifier reads off a message. */
export interface ClassifiableMail {
  /** The sender's address, as stored: lower-cased, no display name. */
  email: string
  /** The subject line; '' when the message has none (a web-form submission). */
  subject: string
  /** Typed into the site's contact form rather than sent as email. */
  webForm: boolean
}

/**
 * How specific a rule is. Lower wins.
 *
 *   1  address + subject
 *   2  domain + subject
 *   3  address              "all mail from this address", and it means all
 *   4  subject              the general phrases: codes, receipts, sign-in alerts
 *   5  domain               the fallback for whatever a sender's mail is not
 *
 * A subject phrase outranks a domain on purpose. One sending domain carries
 * several kinds of mail (a code, a receipt, a security alert, a notification),
 * so the domain can only say where the REST of it goes. An address rule is the
 * operator saying "all of it", so nothing general overrides that.
 */
export function ruleTier(rule: Pick<MailRule, 'sender_kind' | 'subject'>): number {
  if (rule.sender_kind === 'address') return rule.subject === null ? 3 : 1
  if (rule.sender_kind === 'domain') return rule.subject === null ? 5 : 2
  return 4
}

/**
 * The rules in the order they are tried. Tier first, then the bucket order
 * above, then the longer subject phrase, then the pattern text: a total order,
 * so the same rules always sort the same way whatever order they were stored in.
 */
export function sortRules<T extends MailRule>(rules: readonly T[]): T[] {
  return [...rules].sort(
    (a, b) =>
      ruleTier(a) - ruleTier(b) ||
      MAIL_CATEGORIES.indexOf(a.category) - MAIL_CATEGORIES.indexOf(b.category) ||
      (b.subject?.length ?? 0) - (a.subject?.length ?? 0) ||
      (a.sender ?? '').localeCompare(b.sender ?? '') ||
      (a.subject ?? '').localeCompare(b.subject ?? '') ||
      a.id.localeCompare(b.id)
  )
}

function domainOf(email: string): string {
  const at = email.lastIndexOf('@')
  return at === -1 ? '' : email.slice(at + 1)
}

/** Exact, or a subdomain: `kraken.com` covers `email.kraken.com`, never `notkraken.com`. */
function domainMatches(domain: string, pattern: string): boolean {
  return domain === pattern || domain.endsWith(`.${pattern}`)
}

export function ruleMatches(rule: MailRule, mail: ClassifiableMail): boolean {
  const email = mail.email.trim().toLowerCase()
  if (rule.sender_kind === 'address' && email !== rule.sender) return false
  if (rule.sender_kind === 'domain' && !domainMatches(domainOf(email), rule.sender ?? '')) {
    return false
  }
  if (rule.subject !== null && !mail.subject.toLowerCase().includes(rule.subject)) return false
  return true
}

/**
 * The bucket for one message. `sorted` must come from `sortRules`.
 *
 * With no rule matching, a web-form submission is `people`: somebody typed it
 * into the site. Email nothing recognises is `other`, which the mail screen
 * shows in the Inbox so an unknown sender is seen once and filed.
 */
export function classifyMail(sorted: readonly MailRule[], mail: ClassifiableMail): MailCategory {
  for (const rule of sorted) {
    if (ruleMatches(rule, mail)) return rule.category
  }
  return mail.webForm ? 'people' : 'other'
}

/**
 * The subject of a stored message. Inbound mail is stored as
 * `Subject: <subject>\n\n<body>`; a web-form row has no such envelope.
 * `head` may be a prefix of the message: only its first line is read.
 */
export function subjectOf(head: string): string {
  if (!head.startsWith('Subject: ')) return ''
  const end = head.indexOf('\n')
  return head.slice(9, end === -1 ? undefined : end).trim()
}

export type RuleInput = { sender?: unknown; subject?: unknown; category?: unknown }

export type NormalizedRule = Pick<MailRule, 'sender' | 'sender_kind' | 'subject' | 'category'>

/**
 * Operator input as a storable rule, or the reason it is not one.
 *
 * `sender` with an `@` in the middle is an address; a bare host or a leading
 * `@` is a domain. The domain form must be a real host (`[a-z0-9.-]`, with a
 * dot) because it is compared as a suffix.
 */
export function normalizeRule(input: RuleInput): NormalizedRule | { error: string } {
  if (!isMailCategory(input.category)) {
    return { error: `category must be one of: ${MAIL_CATEGORIES.join(', ')}` }
  }

  const rawSender = typeof input.sender === 'string' ? input.sender.trim().toLowerCase() : ''
  const rawSubject = typeof input.subject === 'string' ? input.subject.trim().toLowerCase() : ''
  if (!rawSender && !rawSubject) return { error: 'a rule needs a sender, a subject, or both' }
  if (rawSubject.length > 200) return { error: 'subject is at most 200 characters' }

  let sender: string | null = null
  let senderKind: RuleSenderKind | null = null
  if (rawSender) {
    const host = rawSender.replace(/^@+/, '')
    if (host.includes('@')) {
      if (!/^[^\s@]+@[a-z0-9.-]+\.[a-z0-9-]+$/.test(host)) {
        return { error: 'sender must be an address (info@example.com) or a domain (example.com)' }
      }
      sender = host
      senderKind = 'address'
    } else {
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
        return { error: 'sender must be an address (info@example.com) or a domain (example.com)' }
      }
      sender = host
      senderKind = 'domain'
    }
  }

  return {
    sender,
    sender_kind: senderKind,
    subject: rawSubject || null,
    category: input.category
  }
}
