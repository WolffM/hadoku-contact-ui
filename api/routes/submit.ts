/**
 * Contact form submission endpoint
 */

import { Hono } from 'hono'
import {
  validateContactSubmission,
  validateAppointment,
  extractClientIP,
  extractReferrer,
  validateReferrer
} from '../validation'
import {
  createSubmission,
  categoryFor,
  isEmailWhitelisted,
  findBlockRule,
  addToWhitelist,
  createAppointment,
  isRangeAvailable,
  getAppointmentsByDate,
  getAppointmentConfig,
  getEmailTemplate,
  setSubmissionSubject,
  toBookingWindow,
  recordConfirmationSent
} from '../storage'
import { isOfferedStart } from '../utils/booking-window'
import { localDateOf } from '../utils/timezone'
import { checkRateLimit, recordSubmission } from '../rate-limit'
import { generateMeetingLink, meetingTitle } from '../services/meeting-links'
import { isSpaceId } from '../services/meeting-space'
import { pushAppointmentToCalendar } from '../services/task-calendar'
import { checkEmailDomain } from '../services/email-domain'
import { runInBackground } from '../utils/background'
import { createEmailProvider } from '../email'
import {
  formatAppointmentConfirmation,
  formatAppointmentDateTime,
  bookingSubject,
  renderTemplate,
  prepareAppointmentTemplateData
} from '../email/templates'
import { EMAIL_CONFIG, RATE_LIMIT_CONFIG } from '../constants'
import type { HadokuAuthContext } from '../types'
import { tierAtLeast } from '../utils/auth'
import {
  telemetryFor,
  logEmailDomainRejected,
  logEmailDomainUnverified,
  logCalendarMirror,
  logRateLimitHit,
  logRateLimitWarning,
  logEmailSent,
  logEmailFailed,
  logAppointmentBooked,
  logAppointmentConflict,
  logMeetingLinkFailed,
  logSubmissionCreated
} from '../telemetry'

function hashIP(ip: string): string {
  let hash = 0
  for (let i = 0; i < ip.length; i++) {
    const char = ip.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash = hash & hash
  }
  return Math.abs(hash).toString(16).padStart(8, '0')
}

function isPublicRecipient(recipient: string | undefined): boolean {
  if (!recipient) return false
  return EMAIL_CONFIG.PUBLIC_RECIPIENTS.includes(
    recipient.toLowerCase() as (typeof EMAIL_CONFIG.PUBLIC_RECIPIENTS)[number]
  )
}

interface Env {
  DB: D1Database
  RATE_LIMIT_KV: KVNamespace
  TEMPLATES_KV: KVNamespace
  EMAIL_PROVIDER?: string
  RESEND_API_KEY?: string
  // task-calendar bridge — see services/task-calendar.ts. The same key posts
  // telemetry (telemetry.ts); both reach hadoku.me through EDGE_ROUTER.
  HADOKU_SERVICE_KEY?: string
  EDGE_ROUTER?: Fetcher
  // `off` skips the email-domain DNS check (services/email-domain.ts). Only the
  // test config sets it: its fixtures use example.com, which publishes a null
  // MX and is correctly refused. Anything else, including unset, enforces it.
  EMAIL_DOMAIN_CHECK?: string
  TASK_CALENDAR_BOARD?: string
  TASK_API_URL?: string
}

export function createSubmitRoutes(rateLimitOverrides?: {
  maxSubmissionsPerHour?: number
  windowDurationSeconds?: number
}) {
  const app = new Hono<{ Bindings: Env; Variables: { authContext: HadokuAuthContext } }>()

  app.post('/submit', async c => {
    const db = c.env.DB
    const kv = c.env.RATE_LIMIT_KV
    const request = c.req.raw
    const t = telemetryFor(c)

    try {
      let body: Record<string, unknown>
      try {
        body = await c.req.json()
      } catch {
        return c.json({ success: false, message: 'Invalid JSON in request body' }, 400)
      }

      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : undefined
      const recipient =
        typeof body.recipient === 'string' ? body.recipient.trim().toLowerCase() : undefined

      const isPublicMailbox = isPublicRecipient(recipient)
      const isWhitelisted = email ? await isEmailWhitelisted(db, email) : false
      // The web form is the second way a blocked sender can reach the mailbox,
      // and left unguarded it is the one that UNDOES the block: a submission
      // auto-whitelists its sender below, so a blocked spammer filling in the
      // form would land in the Inbox AND acquire a whitelist entry that outlives
      // the block. Checked here, next to the other gate inputs, so the two paths
      // (form and inbound mail) cannot drift on what "blocked" means.
      const blockRule = email ? await findBlockRule(db, email) : null

      if (!isPublicMailbox && !isWhitelisted && !validateReferrer(request)) {
        return c.json({ success: false, message: 'Invalid referrer' }, 400)
      }

      const ipAddress = extractClientIP(request)
      if (!ipAddress) {
        console.error('Could not extract client IP')
        return c.json({ success: false, message: 'Could not identify client' }, 400)
      }

      // Admin requests bypass rate limiting (for testing and operational use)
      const auth = c.get('authContext')
      const isAdmin = tierAtLeast(auth, 'admin')

      const rateLimitResult = isAdmin
        ? { allowed: true, remaining: 999, resetAt: 0 }
        : await checkRateLimit(kv, ipAddress, rateLimitOverrides)
      if (!rateLimitResult.allowed) {
        logRateLimitHit(t, hashIP(ipAddress), rateLimitResult.remaining, '/submit')

        return c.json(
          {
            success: false,
            error: 'Rate limit exceeded',
            message: rateLimitResult.reason,
            retryAfter: Math.ceil((rateLimitResult.resetAt - Date.now()) / 1000)
          },
          429,
          {
            'X-RateLimit-Limit': (
              rateLimitOverrides?.maxSubmissionsPerHour ??
              RATE_LIMIT_CONFIG.MAX_SUBMISSIONS_PER_HOUR
            ).toString(),
            'X-RateLimit-Remaining': rateLimitResult.remaining.toString(),
            'X-RateLimit-Reset': rateLimitResult.resetAt.toString()
          }
        )
      }

      if (rateLimitResult.remaining <= 1) {
        logRateLimitWarning(t, hashIP(ipAddress), rateLimitResult.remaining, '/submit')
      }

      const validation = validateContactSubmission(body)
      if (!validation.valid) {
        return c.json(
          {
            success: false,
            error: 'Validation failed',
            errors: validation.errors
          },
          400
        )
      }

      const sanitized = validation.sanitized
      if (!sanitized) {
        return c.json({ success: false, message: 'Validation failed' }, 400)
      }

      // A well-formed address on a domain that cannot receive mail: a typo
      // (`foreet-ai.org` for `forest-ai.org`, 2026-11-21) that would otherwise
      // book a meeting whose confirmation goes nowhere. A whitelisted sender has
      // already been replied to, so its domain is known to work.
      if (c.env.EMAIL_DOMAIN_CHECK !== 'off' && !isWhitelisted) {
        const domain = await checkEmailDomain(sanitized.email)
        if (domain.status === 'nonexistent' || domain.status === 'no_mail') {
          logEmailDomainRejected(t, domain.domain, domain.status)
          return c.json(
            {
              success: false,
              error: 'Validation failed',
              field: 'email',
              message:
                domain.status === 'nonexistent'
                  ? `${domain.domain} does not exist. Check the spelling of your email.`
                  : `${domain.domain} does not accept email. Check the spelling of your email.`
            },
            400
          )
        }
        if (domain.status === 'unknown') {
          logEmailDomainUnverified(t, domain.domain, domain.error)
        }
      }

      const userAgent = request.headers.get('User-Agent')
      const referrer = extractReferrer(request)

      const submission = await createSubmission(db, {
        name: sanitized.name,
        email: sanitized.email,
        message: sanitized.message,
        recipient: sanitized.recipient,
        ip_address: ipAddress,
        user_agent: userAgent,
        referrer,
        filtered_reason: blockRule ? 'blocked' : null,
        spammed_at: blockRule ? Date.now() : null,
        // A form submission has no subject yet (a booking is given one below),
        // so only a sender rule can file it; with none it is `people`.
        category: await categoryFor(db, { email: sanitized.email, subject: '', webForm: true }),
        // 'unread' is what createSubmission would derive for an inbound row
        // anyway; stating it keeps the blocked branch from having to pass
        // `undefined` to express "use the default".
        status: blockRule ? 'read' : 'unread'
      })

      if (!isAdmin) {
        await recordSubmission(kv, ipAddress, rateLimitOverrides)
      }

      logSubmissionCreated(t, sanitized.recipient || 'default')

      // A blocked sender must never be auto-whitelisted. The whitelist entry
      // would survive the block being lifted and silently re-admit them, and
      // worse, it would make the mailbox's own state disagree with the operator's
      // stated judgement about this sender.
      if (!isWhitelisted && !blockRule) {
        await addToWhitelist(
          db,
          sanitized.email,
          'auto-whitelist',
          submission.id,
          'Auto-whitelisted after contact form submission'
        )
      }

      if (body.appointment) {
        const appointmentValidation = validateAppointment(body.appointment)
        if (!appointmentValidation.valid) {
          return c.json(
            {
              success: false,
              error: 'Appointment validation failed',
              errors: appointmentValidation.errors
            },
            400
          )
        }

        const validated = appointmentValidation.sanitized
        if (!validated) {
          return c.json(
            {
              success: false,
              error: 'Appointment validation failed',
              errors: ['Invalid appointment data']
            },
            400
          )
        }

        const config = await getAppointmentConfig(db)
        if (!config) {
          return c.json({ success: false, message: 'Appointment system not configured' }, 500)
        }
        const timezone = config.timezone

        // Only a start the calendar offers can be booked: on the grid, every
        // hour painted, inside the notice window, and exactly one duration long.
        const start = new Date(validated.startTime)
        const end = new Date(validated.endTime)
        if (
          end.getTime() - start.getTime() !== validated.duration * 60 * 1000 ||
          !isOfferedStart(start, validated.duration, toBookingWindow(config))
        ) {
          return c.json(
            {
              success: false,
              error: 'Appointment validation failed',
              errors: [{ path: ['appointment', 'startTime'], message: 'That time is not offered' }]
            },
            400
          )
        }

        // `appointments.date` is the operator's calendar date of the start,
        // whatever day the visitor's calendar showed it on.
        const appointmentData = { ...validated, date: localDateOf(start, timezone) }

        // Overlap check, not slot-id equality: a 60-minute booking and a
        // 15-minute one inside it have different ids, so the id form let a
        // longer meeting be booked straight over a shorter confirmed one.
        const slotAvailable = await isRangeAvailable(
          db,
          appointmentData.startTime,
          appointmentData.endTime
        )

        if (!slotAvailable) {
          logAppointmentConflict(t, appointmentData.slotId)

          const updatedSlots = await getAppointmentsByDate(db, appointmentData.date)

          return c.json(
            {
              success: false,
              message: 'This time slot was just booked by someone else',
              conflict: {
                reason: 'slot_taken',
                updatedSlots: updatedSlots
                  .filter(s => s.status === 'confirmed')
                  .map(s => ({
                    id: s.slot_id,
                    startTime: s.start_time,
                    endTime: s.end_time,
                    available: false
                  }))
              }
            },
            409
          )
        }

        const meetingLinkResult = await generateMeetingLink(
          appointmentData.platform,
          {
            slotId: appointmentData.slotId,
            name: sanitized.name,
            email: sanitized.email,
            startTime: appointmentData.startTime,
            endTime: appointmentData.endTime,
            message: sanitized.message
          },
          c.env
        )

        // A link that failed to generate must not fail the booking — the slot
        // is still reserved and the operator can send a link by hand. But it
        // was previously invisible: the only trace was a null `meeting_link`
        // column that no admin view renders, which is how a Google Meet
        // integration that had never once produced a link went unnoticed.
        if (!meetingLinkResult.success) {
          console.error(
            `Meeting link generation failed for ${appointmentData.platform}:`,
            meetingLinkResult.error
          )
          logMeetingLinkFailed(
            t,
            appointmentData.platform,
            meetingLinkResult.error ?? 'Unknown error'
          )
        }

        const appointment = await createAppointment(db, {
          submission_id: submission.id,
          name: sanitized.name,
          email: sanitized.email,
          message: sanitized.message,
          slot_id: appointmentData.slotId,
          date: appointmentData.date,
          start_time: appointmentData.startTime,
          end_time: appointmentData.endTime,
          duration: appointmentData.duration,
          timezone,
          platform: appointmentData.platform,
          meeting_link: meetingLinkResult.success ? meetingLinkResult.meetingLink : undefined,
          meeting_id: meetingLinkResult.success ? meetingLinkResult.meetingId : undefined,
          ip_address: ipAddress ?? undefined,
          user_agent: userAgent ?? undefined
        })

        // Stamped only now that the booking has landed: the row was written
        // before the appointment was validated, and a subject promising a
        // meeting on mail whose booking was refused would be a lie.
        await setSubmissionSubject(
          db,
          submission.id,
          bookingSubject(
            meetingTitle({ name: sanitized.name, message: sanitized.message }),
            appointmentData.startTime,
            timezone
          )
        )

        // Mirror the booking into the owner's task calendar (best-effort, once).
        // Never blocks or fails the booking — handed to waitUntil; the push
        // itself swallows all errors.
        runInBackground(
          c,
          pushAppointmentToCalendar(appointment, c.env).then(result =>
            logCalendarMirror(t, result, appointment.id)
          )
        )

        try {
          const providerName = c.env.EMAIL_PROVIDER ?? 'resend'
          const emailProvider = createEmailProvider(providerName, c.env.RESEND_API_KEY)

          const formattedDateTime = formatAppointmentDateTime(
            appointmentData.date,
            appointmentData.startTime,
            appointmentData.endTime,
            // The visitor reads their confirmation in their own zone.
            appointmentData.timezone ?? timezone
          )

          const templateData = prepareAppointmentTemplateData({
            recipientName: sanitized.name,
            recipientEmail: sanitized.email,
            appointmentDate: formattedDateTime.date,
            startTime: formattedDateTime.startTime,
            endTime: formattedDateTime.endTime,
            // The abbreviation ("PDT"), not the IANA id the row stores.
            timezone: formattedDateTime.timezoneLabel,
            duration: appointmentData.duration,
            platform: appointmentData.platform,
            meetingLink: meetingLinkResult.success ? meetingLinkResult.meetingLink : undefined,
            isPrivateSpace: isSpaceId(meetingLinkResult.meetingId),
            message: sanitized.message
          })

          const storedTemplate = await getEmailTemplate(
            db,
            c.env.TEMPLATES_KV,
            'appointment_confirmation',
            'en'
          )

          let subject: string
          let text: string

          if (storedTemplate) {
            subject = renderTemplate(storedTemplate.subject ?? '', templateData)
            text = renderTemplate(storedTemplate.body, templateData)
          } else {
            const emailContent = formatAppointmentConfirmation({
              recipientName: sanitized.name,
              recipientEmail: sanitized.email,
              appointmentDate: formattedDateTime.date,
              startTime: formattedDateTime.startTime,
              endTime: formattedDateTime.endTime,
              timezone: formattedDateTime.timezoneLabel,
              duration: appointmentData.duration,
              platform: appointmentData.platform,
              meetingLink: meetingLinkResult.success ? meetingLinkResult.meetingLink : undefined,
              isPrivateSpace: isSpaceId(meetingLinkResult.meetingId),
              message: sanitized.message
            })
            subject = emailContent.subject
            text = emailContent.text
          }

          const emailResult = await emailProvider.sendEmail({
            from: EMAIL_CONFIG.DEFAULT_FROM,
            to: sanitized.email,
            subject,
            text,
            replyTo: EMAIL_CONFIG.DEFAULT_FROM
          })

          if (!emailResult.success) {
            console.error('Failed to send appointment confirmation email:', emailResult.error)
            logEmailFailed(t, 'appointment_confirmation', emailResult.error || 'Unknown error')
          } else {
            console.log(
              `Appointment confirmation email sent to ${sanitized.email} (${emailResult.messageId})`
            )
            const recipientDomain = sanitized.email.split('@')[1] || 'unknown'
            logEmailSent(t, 'appointment_confirmation', recipientDomain)
            // The id is what Resend's delivery webhooks carry, so this is what
            // lets a later bounce land on this booking (routes/inbound.ts).
            if (emailResult.messageId) {
              await recordConfirmationSent(db, appointment.id, emailResult.messageId)
            }
          }
        } catch (emailError) {
          console.error('Error sending appointment confirmation email:', emailError)
          logEmailFailed(
            t,
            'appointment_confirmation',
            emailError instanceof Error ? emailError.message : 'Unknown error'
          )
        }

        logAppointmentBooked(t, appointmentData.platform, appointmentData.duration)

        return c.json(
          {
            success: true,
            id: submission.id,
            appointmentId: appointment.id,
            message: 'Your message has been sent and appointment booked!',
            meetingLink: meetingLinkResult.success ? meetingLinkResult.meetingLink : undefined
          },
          201
        )
      }

      return c.json(
        {
          success: true,
          id: submission.id,
          message: 'Message submitted successfully'
        },
        201
      )
    } catch (error) {
      console.error('Error processing contact submission:', error)
      return c.json({ success: false, message: 'Failed to process submission' }, 500)
    }
  })

  return app
}
