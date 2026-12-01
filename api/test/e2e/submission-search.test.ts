/**
 * Searching the mailbox: `GET /admin/submissions?q=`.
 *
 * The command station holds the newest few pages of mail. A search over only
 * those cannot find a message from last year, which is what a search is for:
 * on 2026-12-01 a search for a sender that had written five times found
 * nothing, because all five were older than the pages on screen.
 */
import { env, SELF } from 'cloudflare:test'
import { describe, it, expect, beforeEach } from 'vitest'
import { parseSearchTerms } from '../../utils/search-terms'

const ADMIN_HEADERS = {
  'Content-Type': 'application/json',
  'X-Edge-Auth': 'test-edge-secret',
  'X-Hadoku-Tier': 'admin'
}

const DAY = 24 * 60 * 60 * 1000

async function search(query: string): Promise<{ status: number; ids: string[] }> {
  const response = await SELF.fetch(`https://test.com/contact/api/admin/submissions${query}`, {
    headers: ADMIN_HEADERS
  })
  const body = (await response.json()) as { data?: { submissions: { id: string }[] } }
  return { status: response.status, ids: (body.data?.submissions ?? []).map(s => s.id) }
}

interface Row {
  id: string
  name: string
  email: string
  message: string
  ageDays: number
  recipient?: string | null
  status?: string
}

async function insert(row: Row) {
  await env.DB.prepare(
    `INSERT INTO contact_submissions (id, name, email, message, status, created_at, recipient)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      row.id,
      row.name,
      row.email,
      row.message,
      row.status ?? 'unread',
      Date.now() - row.ageDays * DAY,
      row.recipient ?? 'matthaeus@hadoku.me'
    )
    .run()
}

describe('mailbox search', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM appointments').run()
    await env.DB.prepare('DELETE FROM contact_submissions').run()

    await insert({
      id: 'insurer-old',
      name: 'geico',
      email: 'geico@e.geico.com',
      message: 'Subject: Your policy, right in your pocket.\n\nPolicy documents inside.',
      ageDays: 400
    })
    await insert({
      id: 'insurer-new',
      name: 'geico',
      email: 'geico@e.geico.com',
      message: 'Subject: Bundle home with your auto coverage\n\nSave today.',
      ageDays: 34
    })
    await insert({
      id: 'friend',
      name: 'Erin',
      email: 'erin@example.com',
      message: 'Subject: dinner\n\nAre we still on for 50% off night_out?',
      ageDays: 2
    })
    await insert({
      id: 'trashed',
      name: 'geico',
      email: 'geico@e.geico.com',
      message: 'Subject: old offer\n\nexpired',
      ageDays: 60,
      status: 'deleted'
    })
  })

  it('finds mail of any age, newest first', async () => {
    const { status, ids } = await search('?q=geico')
    expect(status).toBe(200)
    expect(ids).toEqual(['insurer-new', 'insurer-old'])
  })

  it('ignores case', async () => {
    expect((await search('?q=GEICO')).ids).toEqual(['insurer-new', 'insurer-old'])
  })

  it('needs every term, each anywhere in the row', async () => {
    // "geico" is only in the address, "pocket" only in the subject.
    expect((await search('?q=geico%20pocket')).ids).toEqual(['insurer-old'])
    expect((await search('?q=geico%20dinner')).ids).toEqual([])
  })

  it('matches a quoted phrase whole', async () => {
    expect((await search('?q=%22auto%20coverage%22')).ids).toEqual(['insurer-new'])
    expect((await search('?q=%22coverage%20auto%22')).ids).toEqual([])
  })

  it('treats % and _ as characters, not wildcards', async () => {
    expect((await search('?q=50%25')).ids).toEqual(['friend'])
    expect((await search('?q=night_out')).ids).toEqual(['friend'])
    expect((await search('?q=n_ght')).ids).toEqual([])
  })

  it('matches the recipient address', async () => {
    await insert({
      id: 'to-alias',
      name: 'someone',
      email: 'someone@example.com',
      message: 'Subject: hi\n\nhello',
      ageDays: 1,
      recipient: 'jobs@hadoku.me'
    })
    expect((await search('?q=jobs@hadoku')).ids).toEqual(['to-alias'])
  })

  it('does not match across the seam of two columns', async () => {
    // name "Erin" then email "erin@…": "erinerin" would need the two columns
    // run together.
    expect((await search('?q=erinerin')).ids).toEqual([])
  })

  it('keeps the trash out unless the trash is asked for', async () => {
    expect((await search('?q=expired')).ids).toEqual([])
    expect((await search('?q=expired&deleted=only')).ids).toEqual(['trashed'])
  })

  it('narrows within a mailbox filter', async () => {
    expect((await search('?q=geico&exclude_mailbox=matthaeus@hadoku.me')).ids).toEqual([])
  })

  it('an empty or blank query is no search', async () => {
    expect((await search('?q=')).ids).toHaveLength(3)
    expect((await search('?q=%20%20')).ids).toHaveLength(3)
  })

  it('refuses more terms than one statement can bind', async () => {
    const q = Array.from({ length: 17 }, (_, i) => `t${i}`).join('%20')
    expect((await search(`?q=${q}`)).status).toBe(400)
  })
})

describe('parseSearchTerms', () => {
  it('splits on whitespace and lower-cases', () => {
    expect(parseSearchTerms('  GEICO  Policy ')).toEqual(['geico', 'policy'])
  })

  it('keeps a quoted phrase whole, and an unterminated one runs to the end', () => {
    expect(parseSearchTerms('"auto coverage" home')).toEqual(['auto coverage', 'home'])
    expect(parseSearchTerms('home "auto cov')).toEqual(['home', 'auto cov'])
  })

  it('drops an empty phrase', () => {
    expect(parseSearchTerms('""')).toEqual([])
  })
})
