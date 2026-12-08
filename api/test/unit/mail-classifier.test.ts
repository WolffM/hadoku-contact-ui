/**
 * The classifier, with no database: rules in, bucket out.
 */
import { describe, it, expect } from 'vitest'
import {
  classifyMail,
  normalizeRule,
  ruleTier,
  sortRules,
  subjectOf,
  type MailCategory,
  type MailRule
} from '../../services/mail-classifier'

let seq = 0
function rule(category: MailCategory, sender: string | null, subject: string | null): MailRule {
  const normalized = normalizeRule({
    sender: sender ?? undefined,
    subject: subject ?? undefined,
    category
  })
  if ('error' in normalized) throw new Error(normalized.error)
  return { id: `r${seq++}`, created_at: 0, ...normalized }
}

function bucket(rules: MailRule[], email: string, subject: string, webForm = false) {
  return classifyMail(sortRules(rules), { email, subject, webForm })
}

describe('rule precedence', () => {
  const rules = [
    rule('updates', 'shop.example', null),
    rule('codes', null, 'verification code'),
    rule('receipts', null, 'receipt'),
    rule('promotions', 'deals@shop.example', null),
    rule('receipts', 'deals@shop.example', 'your order'),
    rule('security', 'shop.example', 'new sign-in')
  ]

  it('files the rest of a domain where the domain rule says', () => {
    expect(bucket(rules, 'news@shop.example', 'Spring catalogue')).toBe('updates')
  })

  it('lets a subject phrase outrank the domain it came from', () => {
    expect(bucket(rules, 'no-reply@shop.example', 'Your verification code is 123456')).toBe('codes')
    expect(bucket(rules, 'no-reply@mail.shop.example', 'Receipt for order 9')).toBe('receipts')
  })

  it('lets an address rule outrank a subject phrase: all mail from it, and it means all', () => {
    expect(bucket(rules, 'deals@shop.example', 'Your receipt is inside')).toBe('promotions')
  })

  it('lets a sender-and-subject rule outrank the bare address rule', () => {
    expect(bucket(rules, 'deals@shop.example', 'Your order has shipped')).toBe('receipts')
    expect(bucket(rules, 'x@shop.example', 'New sign-in to your account')).toBe('security')
  })

  it('orders the tiers address+subject, domain+subject, address, subject, domain', () => {
    expect(sortRules(rules).map(ruleTier)).toEqual([1, 2, 3, 4, 4, 5])
  })

  it('breaks a tie between two subject phrases toward the bucket that asks more', () => {
    const tied = [rule('receipts', null, 'payment'), rule('todo', null, 'action required')]
    expect(bucket(tied, 'a@b.example', 'Action required: confirm your payment')).toBe('todo')
    expect(
      bucket([...tied].reverse(), 'a@b.example', 'Action required: confirm your payment')
    ).toBe('todo')
  })
})

describe('matching', () => {
  it('matches a domain exactly or as a subdomain, never as a suffix of another host', () => {
    const rules = [rule('jobs', 'ats.example', null)]
    expect(bucket(rules, 'no-reply@ats.example', '')).toBe('jobs')
    expect(bucket(rules, 'no-reply@us.ats.example', '')).toBe('jobs')
    expect(bucket(rules, 'no-reply@notats.example', '')).toBe('other')
  })

  it('ignores case in the address and the subject', () => {
    const rules = [
      rule('people', 'Friend@Mail.Example', null),
      rule('codes', null, 'Security Code')
    ]
    expect(bucket(rules, 'FRIEND@mail.example', 'hi')).toBe('people')
    expect(bucket(rules, 'x@y.example', 'your SECURITY code')).toBe('codes')
  })

  it('falls back to people for a form submission and other for email', () => {
    expect(bucket([], 'visitor@somewhere.example', '', true)).toBe('people')
    expect(bucket([], 'visitor@somewhere.example', 'hello', false)).toBe('other')
  })

  it('still applies a sender rule to a form submission', () => {
    expect(bucket([rule('automated', 'example.com', null)], 'e2e@example.com', '', true)).toBe(
      'automated'
    )
  })
})

describe('subjectOf', () => {
  it('reads the first line of the stored envelope', () => {
    expect(subjectOf('Subject: Hello there\n\nbody')).toBe('Hello there')
    expect(subjectOf('Subject: cut off mid')).toBe('cut off mid')
  })

  it('is empty for a row with no envelope', () => {
    expect(subjectOf('just a form message\nSubject: not this')).toBe('')
  })
})

describe('normalizeRule', () => {
  it('reads an address, a bare host and a leading @ as what they mean', () => {
    expect(normalizeRule({ sender: ' Info@Example.COM ', category: 'updates' })).toMatchObject({
      sender: 'info@example.com',
      sender_kind: 'address'
    })
    expect(normalizeRule({ sender: '@example.com', category: 'updates' })).toMatchObject({
      sender: 'example.com',
      sender_kind: 'domain'
    })
    expect(normalizeRule({ subject: ' Your Order ', category: 'receipts' })).toEqual({
      sender: null,
      sender_kind: null,
      subject: 'your order',
      category: 'receipts'
    })
  })

  it('refuses a rule that matches everything, an unknown bucket and a malformed sender', () => {
    expect(normalizeRule({ category: 'updates' })).toHaveProperty('error')
    expect(normalizeRule({ sender: 'a@b.example', category: 'inbox' })).toHaveProperty('error')
    expect(normalizeRule({ sender: 'not a host', category: 'updates' })).toHaveProperty('error')
    expect(normalizeRule({ sender: 'a@b@c.example', category: 'updates' })).toHaveProperty('error')
    expect(normalizeRule({ sender: 'com', category: 'updates' })).toHaveProperty('error')
  })
})
