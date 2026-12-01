/**
 * `GET /image?url=<https url>` — a remote image an email refers to, fetched
 * from here so the reader's browser never contacts the sender's host. The rules
 * on what it fetches are in services/image-proxy.ts.
 *
 * The answer is locked down as well as the request: `nosniff` so it is only
 * ever the image type it claims, and a sandboxing CSP so that, opened on its
 * own as a page, nothing in it runs on this origin.
 */

import { Hono } from 'hono'
import { ImageProxyError, fetchProxiedImage } from '../../services/image-proxy'
import type { AppContext } from '../../types'

export function createImageProxyRoutes() {
  const app = new Hono<AppContext>()

  app.get('/image', async c => {
    try {
      const { type, body } = await fetchProxiedImage(c.req.query('url') ?? '')
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': type,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Cache-Control': 'private, max-age=86400'
        }
      })
    } catch (error) {
      if (error instanceof ImageProxyError) {
        return c.json({ success: false, error: error.message }, error.status)
      }
      console.error('[image-proxy]', error)
      return c.json({ success: false, error: 'The image could not be fetched' }, 502)
    }
  })

  return app
}
