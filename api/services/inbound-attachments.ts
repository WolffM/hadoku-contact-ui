/**
 * The attachments of an inbound email, read from Resend when they are asked for.
 *
 * Ingest keeps an email's text and html and nothing else, so before this the
 * command station could show a message whose whole point was its attachment
 * (event tickets, a signed PDF) and give no way to open it. Resend still holds
 * every attachment of every received email, addressed by the email's id, and
 * every inbound row already stores that id as `resend_email_id`. So nothing is
 * copied at ingest: the list and the bytes come from Resend on demand, which
 * also covers all the mail that arrived before this existed.
 *
 * The cost of that is retention: once Resend drops an email, its attachments
 * are gone with it, and the routes answer 404 saying so.
 */

const RESEND_API = 'https://api.resend.com'

/** Guards the page loop. An email with more than this many pages of attachments is not mail. */
const MAX_PAGES = 5

/** What the command station needs to show one attachment. */
export interface AttachmentSummary {
  id: string
  filename: string
  content_type: string
  size: number
  /** `inline` for an image the html embeds by `cid:`, `attachment` otherwise. */
  content_disposition: string
}

interface ResendAttachment extends AttachmentSummary {
  download_url: string
}

interface ResendAttachmentList {
  object: 'list'
  has_more: boolean
  data: ResendAttachment[]
}

/** Resend's ids are UUIDs. Anything else never reaches a URL path. */
const RESEND_ID = /^[A-Za-z0-9-]{1,64}$/

export function isResendId(value: string): boolean {
  return RESEND_ID.test(value)
}

/**
 * Why a lookup failed, worded for the person reading the mail.
 * `gone` is Resend's own 404: the email or the attachment no longer exists there.
 */
export class AttachmentError extends Error {
  constructor(
    readonly kind: 'gone' | 'upstream',
    message: string
  ) {
    super(message)
  }
}

async function resendGet(apiKey: string, path: string, fetchImpl: typeof fetch): Promise<Response> {
  return fetchImpl(`${RESEND_API}${path}`, { headers: { Authorization: `Bearer ${apiKey}` } })
}

async function failure(response: Response, what: string): Promise<AttachmentError> {
  if (response.status === 404) {
    return new AttachmentError('gone', `Resend no longer holds this ${what}`)
  }
  return new AttachmentError(
    'upstream',
    `Resend answered ${response.status} for this ${what}: ${(await response.text()).slice(0, 200)}`
  )
}

function summarise(attachment: ResendAttachment): AttachmentSummary {
  return {
    id: attachment.id,
    filename: attachment.filename,
    content_type: attachment.content_type,
    size: attachment.size,
    content_disposition: attachment.content_disposition
  }
}

export async function listAttachments(
  apiKey: string,
  emailId: string,
  fetchImpl: typeof fetch = fetch
): Promise<AttachmentSummary[]> {
  const found: AttachmentSummary[] = []
  let after: string | undefined

  for (let page = 0; page < MAX_PAGES; page++) {
    const query = after ? `?after=${encodeURIComponent(after)}` : ''
    const response = await resendGet(
      apiKey,
      `/emails/receiving/${emailId}/attachments${query}`,
      fetchImpl
    )
    if (!response.ok) throw await failure(response, 'email')

    const body = await response.json<ResendAttachmentList>()
    found.push(...body.data.map(summarise))
    if (!body.has_more || body.data.length === 0) return found
    after = body.data[body.data.length - 1].id
  }

  throw new AttachmentError(
    'upstream',
    `More than ${MAX_PAGES} pages of attachments; refusing to list`
  )
}

/** One attachment's bytes, streamed from Resend's short-lived download URL. */
export async function fetchAttachment(
  apiKey: string,
  emailId: string,
  attachmentId: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ attachment: AttachmentSummary; body: NonNullable<Response['body']> }> {
  const response = await resendGet(
    apiKey,
    `/emails/receiving/${emailId}/attachments/${attachmentId}`,
    fetchImpl
  )
  if (!response.ok) throw await failure(response, 'attachment')

  const attachment = await response.json<ResendAttachment>()
  const download = await fetchImpl(attachment.download_url)
  if (!download.ok || !download.body) {
    throw new AttachmentError(
      'upstream',
      `Downloading ${attachment.filename} from Resend failed with ${download.status}`
    )
  }

  return { attachment: summarise(attachment), body: download.body }
}

/**
 * The types a browser may RENDER from hadoku.me. Everything a sender attaches
 * is untrusted, and an html or svg file opened inline here would run its
 * scripts with the command station's origin and session. So rendering is an
 * allowlist of formats that cannot script the page; everything else downloads.
 */
const INLINE_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp'
])

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/

/** Response headers for serving one attachment. */
export function attachmentHeaders(attachment: AttachmentSummary): Headers {
  const type = attachment.content_type.split(';')[0].trim().toLowerCase()
  const inline = INLINE_TYPES.has(type)
  // A malformed type from the sender is not passed on; the file still downloads.
  const contentType = MEDIA_TYPE.test(type) ? type : 'application/octet-stream'

  // A quoted ASCII fallback for old clients beside the exact UTF-8 name.
  const fallback = attachment.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(attachment.filename)

  return new Headers({
    'Content-Type': contentType,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`,
    'Content-Length': String(attachment.size),
    // The declared type is the only type: no sniffing a "pdf" into html.
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store'
  })
}

/**
 * The email's html part, as the sender wrote it, or null when it had none.
 *
 * Ingest stores the TEXT part when there is one, and a marketing sender's text
 * part is an afterthought: the html with its markup stripped, hard-wrapped,
 * with a bare `*` for every table cell. The html is what the sender designed
 * and what the command station renders when it can; like the attachments it
 * is read from Resend on demand, so it lasts as long as Resend keeps the email.
 */
export async function fetchReceivedHtml(
  apiKey: string,
  emailId: string,
  fetchImpl: typeof fetch = fetch
): Promise<string | null> {
  const response = await resendGet(apiKey, `/emails/receiving/${emailId}`, fetchImpl)
  if (!response.ok) throw await failure(response, 'email')
  const email = await response.json<{ html?: string | null }>()
  return email.html?.trim() ? email.html : null
}
