/**
 * Contact API handler factory
 *
 * Creates a fully configured Hono app for the contact API.
 * Used as a subpath export from @wolffm/contact-ui/api.
 */

import { Hono } from 'hono'
import { createCorsMiddleware, DEFAULT_HADOKU_ORIGINS } from './utils/cors'
import { createEdgeAuth, resolveEdgeAuth, tierAtLeast } from './utils/auth'
import { handleMailPushUpgrade, isMailPushUpgrade } from './push/mail-push'
import { createErrorHandlers } from './utils/error-handlers'
import { createSubmitRoutes } from './routes/submit'
import { createAdminRoutes, createServiceRoutes } from './routes/admin'
import { createInboundRoutes } from './routes/inbound'
import { createMailfeedRoutes } from './routes/mailfeed'
import { createExportRoutes } from './routes/admin/export'
import { createAppointmentsRoutes } from './routes/appointments'
import {
  getDatabaseSize,
  purgeOldDeletedSubmissions,
  purgeOldSpamSubmissions,
  releaseQuarantinedSubmissions,
  reclassifyMail,
  trashExpiredMail
} from './storage'
import { syncInboundEmails } from './services/resend-sync'
import { checkCalendarCredential } from './services/google-meet'
import { isWhitelistEnforced } from './services/inbound-ingest'
import { RETENTION_CONFIG } from './constants'
import {
  logDbCapacity,
  logTrashPurge,
  logSpamPurge,
  logMailExpired,
  logMeetingLinkFailed,
  telemetryFor,
  type Telemetry
} from './telemetry'
import type { AppContext, ContactEnv, ContactHandlerOptions } from './types'

async function handleScheduled(env: ContactEnv, t: Telemetry): Promise<void> {
  console.log('Running scheduled tasks...')

  // Steps throw on failure — the /internal/run-daily route's catch turns that
  // into a 500 { success: false }, so mgmt-api's dispatch records the
  // daily-maintenance JobExecution as failed. (Previously this swallowed errors
  // and logged a local `scheduled_run` breadcrumb, so the route always returned
  // success and the central record lied.) The execution-log record in
  // monitoring-api is now the single source of truth — no local breadcrumb.
  //
  // Three clocks, and nothing else removes mail: the trash and spam, which
  // are the operator's own decision to be rid of a message, and a bucket's
  // (further down), which only ever moves a message INTO the trash.
  const purgedCount = await purgeOldDeletedSubmissions(env.DB)
  console.log(
    `Purged ${purgedCount} deleted submission(s) older than ${RETENTION_CONFIG.TRASH_RETENTION_DAYS} days`
  )
  logTrashPurge(t, purgedCount, RETENTION_CONFIG.TRASH_RETENTION_DAYS)

  // Spam's own clock, and the ONLY thing that ever removes blocked mail from
  // the table. If it stops running, spam accumulates forever instead of failing
  // loudly.
  const spamPurgedCount = await purgeOldSpamSubmissions(env.DB)
  console.log(
    `Purged ${spamPurgedCount} spam submission(s) blocked more than ${RETENTION_CONFIG.SPAM_RETENTION_DAYS} days ago`
  )
  logSpamPurge(t, spamPurgedCount, RETENTION_CONFIG.SPAM_RETENTION_DAYS)

  // Policy convergence, not retention. With the whitelist tier switched off
  // nothing produces `not_whitelisted` any more, so a row still carrying it is
  // quarantined by a rule that no longer exists — and would stay in Filtered
  // for the life of the row, because turning a gate off says nothing about mail
  // already behind it. This is the only step here that can be a permanent
  // no-op: on an enforcing deployment it never runs at all, and on a switched
  // one it clears the backlog once and reports 0 forever after.
  //
  // No telemetry counter, deliberately. The others measure a recurring rate
  // worth graphing; this measures a one-time migration whose only interesting
  // value is its first.
  if (!isWhitelistEnforced(env)) {
    const releasedCount = await releaseQuarantinedSubmissions(env.DB)
    if (releasedCount > 0) {
      console.log(
        `Released ${releasedCount} quarantined submission(s) — INBOUND_WHITELIST_MODE=accept-all`
      )
    }
  }

  // Policy convergence again: every received message is filed where the
  // current rules put it. A rule write already re-sorts the mailbox, so this
  // normally changes nothing; it is what sorts a row stored without a bucket
  // (mail that arrived before the buckets existed).
  const sorted = await reclassifyMail(env.DB)
  if (sorted.changed > 0) {
    console.log(`Re-filed ${sorted.changed} of ${sorted.scanned} received message(s)`)
  }

  // A bucket's clock, after the re-file so it reads the bucket the current
  // rules give. It feeds the trash; tonight's trash purge above has already
  // run, and would not have taken these anyway (their week starts now).
  for (const expiry of await trashExpiredMail(env.DB)) {
    console.log(
      `Trashed ${expiry.trashed} ${expiry.category} message(s) older than ${expiry.days} days`
    )
    logMailExpired(t, expiry.category, expiry.trashed, expiry.days)
  }

  // An unreadable size is NOT zero. Reporting it as `0.0% (0.00 MB)` is what
  // let a broken capacity check look healthy for months: the PRAGMA it used was
  // refused by D1 on every call, the error was swallowed, and the alarm could
  // never fire. Say "unknown", and never feed the placeholder to telemetry
  // where it becomes a flat, reassuring line on a graph.
  const dbSize = await getDatabaseSize(env.DB)
  if (!dbSize.available) {
    console.error('Database capacity: UNKNOWN — size read failed; the capacity alarm is blind')
  } else {
    console.log(
      `Database capacity: ${dbSize.percentUsed.toFixed(1)}% (${(dbSize.sizeBytes / 1024 / 1024).toFixed(2)} MB)`
    )
    logDbCapacity(t, dbSize.percentUsed, dbSize.sizeBytes)

    if (dbSize.warning) {
      console.warn('WARNING: Database capacity threshold exceeded!')
    }
  }

  // The Google Calendar credential canary. Deliberately LAST: every retention
  // step above has already run and committed by the time this can throw, so a
  // dead meeting credential never costs a night of purging.
  //
  // It throws rather than logging because throwing is the only thing here that
  // reaches a human. logEvent() writes a service_events row, which nothing pages
  // on; a failed job, by contrast, is posted
  // to /health/api/jobs and monitoring-api's job-alerts pages Discord off the
  // `failed` state with no per-job wiring. The message therefore has to say
  // plainly that this is the meeting credential and not the purge, because the
  // alert it produces is titled with the job, not the step.
  const credential = await checkCalendarCredential(env)
  if (credential.configured && !credential.alive) {
    logMeetingLinkFailed(t, 'google', credential.error)
    throw new Error(
      `Google Calendar credential is dead — retention steps all succeeded, this is ONLY the meeting-link credential. ` +
        `Google Meet bookings are still succeeding but storing meeting_link = null. ` +
        `Re-mint per docs/operations/google-meet-setup.md. Underlying error: ${credential.error}`
    )
  }
  if (credential.configured) {
    console.log('Google Calendar credential OK (refresh token exchanged)')
  }

  console.log('Scheduled tasks completed successfully')
}

export function createContactHandler(basePath = '/contact/api', options?: ContactHandlerOptions) {
  const app = new Hono<AppContext>().basePath(basePath)

  // CORS Middleware
  app.use(
    '*',
    createCorsMiddleware({
      origins: [...DEFAULT_HADOKU_ORIGINS, ...(options?.additionalOrigins ?? [])],
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'X-User-Key', 'X-Session-Id'],
      exposedHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
      credentials: true,
      maxAge: 86400
    })
  )

  // Authentication: trust the edge-stamped tier (centralized auth channel).
  // Public submit routes pass through; admin routes gate via requireAdmin.
  app.use('*', createEdgeAuth())

  // Health check
  app.get('/health', c => {
    return c.json({
      status: 'healthy',
      timestamp: Date.now(),
      service: 'contact-api'
    })
  })

  // Public routes
  app.route('/', createSubmitRoutes(options?.rateLimit))
  app.route('/', createAppointmentsRoutes())
  app.route('/', createInboundRoutes())

  // Admin routes
  app.route('/admin', createAdminRoutes())
  // The service-tier surface. A SEPARATE prefix, not a carve-out inside
  // /admin — edge-router gates by prefix and cannot express a path pattern, so
  // a service-tier route living under /admin could only be reached by lowering
  // the edge rule for the whole admin prefix. See "Admin and service surfaces"
  // in AGENTS.md.
  app.route('/service', createServiceRoutes())
  // The scoped read surface. A THIRD prefix rather than a route under /service,
  // because the two are gated differently: /service is open to any service key
  // by design, and /mailfeed is open to none of them without an explicit
  // per-identity grant. Sharing a prefix would mean one edge rule for two
  // policies, and the weaker one would win.
  app.route('/mailfeed', createMailfeedRoutes())

  // Internal endpoint: daily maintenance.
  // Dispatched by mgmt-api's cron orchestrator with MGMT_CRON_KEY (service
  // tier) — same caller and rationale as the monitoring-api carve-outs for
  // POST /health/api/jobs and POST /health/api/cleanup/run.
  app.post('/internal/run-daily', async c => {
    const auth = c.get('authContext')
    // service AND UP. The enumerated form (`!== 'admin' && !== 'service'`) was
    // an exact-match allowlist: it excluded `wife` even though wife outranks
    // service, so the tier that is meant to reach everything a service reaches
    // would have been refused here.
    if (!tierAtLeast(auth, 'service')) {
      return c.json({ error: 'Unauthorized' }, 403)
    }

    const startTime = Date.now()
    try {
      await handleScheduled(c.env, telemetryFor(c))
      return c.json({ success: true, duration_ms: Date.now() - startTime })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return c.json({ success: false, error: msg, duration_ms: Date.now() - startTime }, 500)
    }
  })

  // Internal endpoint: inbound mail reconciliation.
  //
  // Separate from run-daily because the cadences are genuinely different — the
  // purge sweep is a nightly housekeeping job, whereas this is what
  // makes the mailbox trustworthy and wants to run every few minutes. Folding
  // it into daily maintenance would mean a webhook miss stays invisible for up
  // to 24 hours, which is the failure this whole change exists to remove.
  app.post('/internal/sync-inbound', async c => {
    const auth = c.get('authContext')
    if (!tierAtLeast(auth, 'service')) {
      return c.json({ error: 'Unauthorized' }, 403)
    }

    const startTime = Date.now()
    try {
      const result = await syncInboundEmails(c.env)
      return c.json({ success: true, ...result, duration_ms: Date.now() - startTime })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error('[inbound-sync] failed:', msg)
      return c.json({ success: false, error: msg, duration_ms: Date.now() - startTime }, 500)
    }
  })

  // Internal endpoint: the mailbox export, for mgmt-api's mail mirror.
  //
  // The same handler as /admin/export. It is here as well because the mirror
  // runs as mgmt-api's cron key, which is service tier and cannot reach /admin.
  // This route DISCLOSES, so its grant is the edge's `contact-internal` list
  // (that one key), not the tier check below: see "Admin and service surfaces"
  // in AGENTS.md before adding a member to that list.
  app.use('/internal/export', async (c, next) => {
    if (!tierAtLeast(c.get('authContext'), 'service')) {
      return c.json({ error: 'Unauthorized' }, 403)
    }
    await next()
  })
  app.route('/internal', createExportRoutes())

  const { notFoundHandler, errorHandler } = createErrorHandlers()
  app.notFound(notFoundHandler)
  app.onError(errorHandler)

  // The mail-push WebSocket upgrade is answered BEFORE Hono routes. A 101
  // carries its socket in a non-standard `webSocket` field, and middleware that
  // sets a header on it (CORS does) rebuilds the Response and loses the socket.
  // So this path gets the edge-auth decision directly and nothing else.
  const routeFetch = app.fetch
  app.fetch = (request, env, executionCtx) => {
    if (!isMailPushUpgrade(request, basePath)) return routeFetch(request, env, executionCtx)
    // Hono types `env` as optional; the Workers runtime always passes it.
    const bindings = (env ?? {}) as ContactEnv
    return handleMailPushUpgrade(
      request,
      bindings,
      tierAtLeast(resolveEdgeAuth(bindings, request.headers), 'admin')
    )
  }

  return app
}
