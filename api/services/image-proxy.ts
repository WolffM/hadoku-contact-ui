/**
 * Fetching a remote image an email refers to, on the reader's behalf.
 *
 * Marketing mail is mostly pictures hosted by the sender. Loading them straight
 * from the command station would tell the sender the reader's IP address and
 * the moment they opened it, and the page's Content-Security-Policy refuses
 * them anyway. Through here the request comes from Cloudflare, and the page
 * only ever loads its own origin.
 *
 * It is a fetch of a URL somebody else wrote, so what it will fetch and what
 * it will hand back are both narrow:
 *   - https only, a hostname (never an IP literal), never this site's own;
 *     every redirect hop is checked again, by hand
 *   - only an image type, and never SVG, which is a document that can carry
 *     script if it is ever opened on its own
 *   - at most MAX_IMAGE_BYTES, counted as it streams
 */

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_REDIRECTS = 3

/** Why a proxied image was refused. `status` is what the route answers. */
export class ImageProxyError extends Error {
  constructor(
    readonly status: 400 | 413 | 415 | 502,
    message: string
  ) {
    super(message)
  }
}

const OWN_HOST = /(^|\.)hadoku\.me$/i
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/

/** The URL to fetch, or why it is not one this proxy fetches. */
export function proxiableUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ImageProxyError(400, 'Not a URL')
  }
  if (url.protocol !== 'https:') throw new ImageProxyError(400, 'Only https images are proxied')
  const host = url.hostname
  if (!host.includes('.') || IPV4.test(host) || host.startsWith('[')) {
    throw new ImageProxyError(400, 'Only a named host is proxied')
  }
  if (OWN_HOST.test(host)) throw new ImageProxyError(400, "This site's own URLs are not proxied")
  if (url.username || url.password) throw new ImageProxyError(400, 'No credentials in the URL')
  return url
}

/** `image/png; charset=…` -> `image/png`, when it is a type this proxy serves. */
function servableType(header: string | null): string | null {
  const type = (header ?? '').split(';')[0].trim().toLowerCase()
  if (!type.startsWith('image/') || type.includes('svg')) return null
  return type
}

/** A stream that errors once more than `max` bytes have gone through it. */
function capped(body: ReadableStream<Uint8Array>, max: number): ReadableStream<Uint8Array> {
  let seen = 0
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength
        if (seen > max) {
          controller.error(new ImageProxyError(413, 'Image too large'))
          return
        }
        controller.enqueue(chunk)
      }
    })
  )
}

export async function fetchProxiedImage(
  raw: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ type: string; body: ReadableStream<Uint8Array> }> {
  let url = proxiableUrl(raw)

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetchImpl(url.toString(), {
      redirect: 'manual',
      headers: { Accept: 'image/*', 'User-Agent': 'Mozilla/5.0 (compatible; mail-image-proxy)' }
    })

    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get('Location')
      if (!next) throw new ImageProxyError(502, `Redirect ${response.status} with no Location`)
      url = proxiableUrl(new URL(next, url).toString())
      continue
    }

    if (!response.ok || !response.body) {
      throw new ImageProxyError(502, `The image host answered ${response.status}`)
    }
    const type = servableType(response.headers.get('Content-Type'))
    if (!type) throw new ImageProxyError(415, 'Not an image this proxy serves')
    const length = Number(response.headers.get('Content-Length'))
    if (Number.isFinite(length) && length > MAX_IMAGE_BYTES) {
      throw new ImageProxyError(413, 'Image too large')
    }
    return { type, body: capped(response.body, MAX_IMAGE_BYTES) }
  }

  throw new ImageProxyError(502, `More than ${MAX_REDIRECTS} redirects`)
}
