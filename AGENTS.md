# @wolffm/contact-ui

Dual-export npm package: React micro-frontend + Hono API sub-router for the hadoku.me contact/appointment system.

## Exports

| Export path | Entry           | Builds with             | Produces                          |
| ----------- | --------------- | ----------------------- | --------------------------------- |
| `.` (UI)    | `src/entry.tsx` | Vite (`pnpm build:ui`)  | `dist/index.js`, `dist/style.css` |
| `./api`     | `api/index.ts`  | tsup (`pnpm build:api`) | `dist/api/index.js`               |

- UI exports `mount(el, props)` and `unmount(el)` — standard hadoku micro-frontend contract
- API exports `createContactHandler()` — returns a Hono app mounted as sub-router in the parent Worker

## Contracts

- Peer deps: `react`, `react-dom`, `@wolffm/themes`, `@wolffm/task-ui-components`
- CSS export: `@wolffm/contact-ui/style.css` (parent must import)
- Publish: GitHub Packages (`@wolffm` scope)
- On publish: dispatches `packages_updated` to `WolffM/hadoku_site`

## Inbound gate

Inbound mail passes two independent tiers before it becomes an Inbox row:

| Tier          | Failing it means                    | Switchable?                                   |
| ------------- | ----------------------------------- | --------------------------------------------- |
| **Blocklist** | `blocked` → Spam, purged after 90d  | No, and never should be                       |
| **Whitelist** | `not_whitelisted` → Filtered folder | Yes — `INBOUND_WHITELIST_MODE=accept-all` var |

`INBOUND_WHITELIST_MODE` is a plain Worker `[vars]` entry, not a secret. It is
**opt-out**: unset, or any value other than the exact string `accept-all`,
enforces the whitelist — so upgrading the package never changes what reaches an
existing deployment, and a typo fails toward the cautious answer.

Everything that consults the whitelist tier reads it through
`isWhitelistEnforced(env)` (`api/services/inbound-ingest.ts`). That includes
`restoreBlockedMail`, which re-evaluates the gate when a sender is unblocked and
takes the answer as a parameter — pass `isWhitelistEnforced(env)` there and
nothing else, or an unblock will file mail somewhere the sender's next message
never appears.

The switch governs future INGEST only — turning a gate off says nothing about
mail already behind it. Daily maintenance closes that gap:
`releaseQuarantinedSubmissions` clears every lingering `not_whitelisted` stamp
while the mode is `accept-all`, so storage converges on the policy instead of
keeping a fossil of the previous one. It runs once, reports 0 forever after, and
never touches `blocked` rows. Switching the gate back on does not re-stamp what
it released.

## Booking window

A date is offerable only if some slot on it clears three bounds: the minimum
notice (`min_advance_hours`), the far bound (`max_advance_days`), and the
operator's painted hours (`weekly_hours`).

`weekly_hours` is 168 characters of `0`/`1`, one per hour of the week, index
`day * 24 + hour` (0 = Sunday), wall-clock in the config's `timezone`. A slot is
offered only when every hour it touches is painted, so a day can hold separate
blocks. Command-station's Availability painter writes it whole.

**Dates are the visitor's.** The form sends `?tz=<IANA zone>` on `/slots` and
`/availability`, so the day a visitor clicks is a calendar day in their zone and
holds the slots that land on it there (in Tokyo, mostly the operator's previous
day). Times render in the browser's zone with its label beside them. Without
`tz` a date is the operator's. `appointments.date` is always the operator's date
of the start, derived on submit, never the date the visitor's calendar sent, and
`slot_id` is keyed on it too, so a slot has one id whoever looks at it.

Submit books only a start the window offers right now (`isOfferedStart`): on
the grid, every hour painted, inside the notice window, and exactly one duration
long. The visitor's confirmation email reads in the zone the form sent.

All of it lives in **one** module — `api/utils/booking-window.ts` — which the
`/appointments/slots` route enforces and the contact form imports.
That module is the reason `src/` imports from `api/`, and it is deliberate. The
calendar used to carry its own hardcoded version of the rule ("tomorrow at the
browser's local midnight, weekends included"), so it offered dates the server
then refused with a 400 the user could not act on — ask at 4:59pm under a 24h
notice and a 17:00 close, and all of tomorrow is gone, but the calendar still
let you click it.

**A date with nothing on it is greyed out; it is never explained.** The rules
alone cannot decide that, because a day can clear every bound and still be
booked solid — so the greying is driven by `GET /appointments/availability`
(`?duration&from&to`), which returns free-slot counts and names only dates that
have something left. Anything absent is unclickable: weekends, days inside the
notice window, days past the far bound and full days are one case to the UI, not
four. `GET /appointments/config` publishes the window as well, but only as the
fallback for the moment before counts arrive.

The invariant, pinned by `appointment-slots.test.ts`: no date the availability
map names comes back with an empty slot list. If the slots route ever does
refuse a day the calendar offered — stale counts, a cutoff that rolled past —
the form re-fetches the counts and shows its empty state. It never repeats the
server's rule at the user.

The window is per-SLOT, not per-day: a day is refused only when even its best
case fails, so a morning inside the notice window does not discard that
afternoon. `appointment-slots.test.ts` walks the next 35 days asserting the
calendar predicate and the endpoint agree on every one — that equivalence is the
invariant, not either half on its own.

Widening what a user can book is a config change, not a code change:
`PUT /admin/appointments/config` moves `advance_notice_hours` and `weekly_hours`
(refused unless it is exactly 168 `0`/`1` characters).

## Admin and service surfaces

**This section is the single source of truth for API tiering. Code comments
point here; they must not restate it.** Two files enforce it and they live in
different repos, so a rule written down twice is a rule that will disagree with
itself.

| Prefix                  | Tier                                             | Holds                                                      |
| ----------------------- | ------------------------------------------------ | ---------------------------------------------------------- |
| `/contact/api/...`      | public                                           | submit, appointments, slots, availability, inbound, health |
| `/contact/api/admin`    | **admin**                                        | submissions, email, blocklist, templates, appointment CRUD |
| `/contact/api/service`  | service                                          | `PATCH /appointments/:id/status` — and nothing else, yet   |
| `/contact/api/mailfeed` | service **+ a named scope**                      | the scoped mail feed — see below                           |
| `/contact/api/internal` | service **+ the edge's `contact-internal` list** | `run-daily`, `sync-inbound`, and `GET /export` — see below |

**The admission rule for `/service`: a route there may ACT, it may not DISCLOSE.**
`PATCH /appointments/:id/status` qualifies because it takes an id and a status
and answers with a boolean. `GET /appointments` does not, and stays at admin —
it returns names, emails and message bodies. Nor does anything that acts _as_
the operator: `send-email` sends mail over their name. Service tier is held by
every worker key in the ecosystem, so a route here is a route behind any of
those keys, or behind a bug in any of them.

**Two gates, and the edge one is primary.** Every request crosses
`workers/edge-router/src/route-tiers.ts` in `../hadoku_site/` before it reaches
this worker, and edge-router matches `exact` or `prefix` only — it cannot
express a path pattern. That is the whole reason `/service` is a separate
prefix rather than a carve-out inside `/admin`: a service-tier route living
under `/admin` is unreachable unless the edge rule for the entire admin prefix
is lowered, which would put appointment PII behind service tier at the edge and
leave only the worker holding the line. Adding a route to `/service` therefore
means editing both repos; adding one to `/admin` means editing neither.

The worker is the BACKSTOP, not the gate. A 403 shaped
`{"error":"forbidden","required":"admin"}` came from edge-router and never
reached this code; the worker's own denial is
`{"success":false,"error":"Forbidden","message":"... access required"}`. Telling
them apart is how you know which repo to fix.

### `/internal` — mgmt-api's cron surface, and it discloses

`/internal/run-daily` and `/internal/sync-inbound` act. `/internal/export` is
the whole mailbox, every state, both tables (see "The mailbox export"). It sits
here because its one caller, hadoku_site's `contact-api:mail-mirror` job, runs
as mgmt-api's cron key, and that key is service tier.

What pays for a disclosing route at service tier is the edge: the
`/contact/api/internal` rule names the access list `contact-internal`, whose
only member is that cron key. The worker's own check is the tier alone, so
**that list is the grant for the entire mailbox. Adding a member to
`contact-internal` hands them every message.** A second consumer that needs
some of the mail gets a `/mailfeed` scope, never a seat on this list.

### `/mailfeed` — the one disclosing read, and what pays for it

A third prefix, because it is gated by a **third** policy. `/service` admits any
service key by design; `/mailfeed` admits none of them without an explicit
per-identity grant. Those cannot share a prefix — edge-router matches
exact-or-prefix, so one rule would have to serve both policies and the weaker
one would win.

The feed exists so an ecosystem service can read the mail ONE CLASS OF SENDERS
writes to this mailbox, without holding a credential that could read the rest of
it. jobplatform is the first consumer: it applies to jobs as
`matthaeus@hadoku.me`, so the ATS confirmations that tell it whether an
application was really sent arrive here, and it is the only independent evidence
in that pipeline.

**The `/service` rule is answered, not waived.** That rule's reason is that
service tier is held by every worker key in the fleet, so a disclosing route
there is a route behind any of them. Here the tier is necessary and NOT
sufficient — the caller must also be named in `MAILFEED_SCOPES` with a list of
sender domains, and what it can read is that subset and nothing else. A service
key that is not named gets the same 403 a friend key does.

| Half  | Header                         | Answers                          |
| ----- | ------------------------------ | -------------------------------- |
| tier  | `X-Hadoku-Tier` (edge-stamped) | is the caller a service at all?  |
| scope | `X-User-Id` (edge-injected)    | WHICH service, and allowed what? |

`X-User-Id` is trustworthy for exactly the reason the tier is: edge-router
strips any client-supplied value and re-injects it from the KV key registry
under the same `X-Edge-Auth` seal. That requires **`injectUserId: true` on the
/mailfeed mount** in `../hadoku_site/workers/edge-router/src/index.ts`. Without
it the header never arrives, `resolveMailfeedScope` returns
`unidentified_caller`, and every request 403s — which is the right way for that
mistake to fail, but it does mean a green test suite here does not prove the
route works in production.

**`MAILFEED_SCOPES` is a plain `[vars]` entry, not a secret.** A userId is not a
credential; it is what edge-router resolves a credential INTO, and the domain
list is a policy statement that belongs in a reviewable diff next to the worker
it governs. Everything in `services/mailfeed-scope.ts` fails closed — unset
binding, unparseable JSON, unknown caller, an entry with no domains, a domain
containing anything but `[a-z0-9.-]`. There is deliberately no way to express
"all senders".

**One invalid domain drops the WHOLE entry.** Narrowing a grant to the survivors
would leave a feed that still returns mail, so a typo would present to the
consumer as "that sender never writes to us" — the exact silent miss this feed
exists to detect.

**The query is the access control.** `storage/mailfeed.ts` expresses every
exclusion as SQL, because a post-fetch filter is a filter that can be forgotten
on one code path. Four exclusions, and `mailfeed.test.ts` pins each
one INDEPENDENTLY (each was mutation-tested to a distinct failure):

| Excluded                      | Because                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `direction != 'inbound'`      | an outbound row's `email` is the RECIPIENT, and its body is the operator's own words |
| a non-Resend `user_agent`     | a web-form row is inbound too, and its `email` is whatever the visitor typed         |
| `filtered_reason IS NOT NULL` | otherwise a blocked sender reaches a consumer by forging a From domain               |
| `status = 'deleted'`          | a trashed mail is one the operator took back                                         |

A sender matches a granted domain exactly or as a subdomain of it. The
subdomain half builds a LIKE pattern as `'%.' || ?`, which is why the domain
validation is load-bearing rather than hygiene: a `%` reaching that
concatenation matches every sender in the mailbox.

**Paging is ascending, and that is what makes a backfill free.** A consumer with
no state calls `/messages` with no cursor and walks the mailbox from its first
message to its last; the same loop run tomorrow from its last cursor is the
incremental poll. There is no separate import path, because a separate import
path is a second implementation of the same matching rules. The cursor is
`<created_at>:<id>` — the id tiebreak is not decoration, since two mails can
share a millisecond and a timestamp-only cursor must then re-serve one or skip
one.

`PATCH /appointments/:id/status` is mounted at BOTH prefixes from one factory
(`createAppointmentStatusRoutes`) — service tier at `/service`, admin tier at
`/admin`, because the command-station UI calls the admin path and predates the
split. A cancelled row frees its slot because `isRangeAvailable` and the
booked-interval query both filter `status = 'confirmed'`.

Pinned by `api/test/e2e/admin-tier-split.test.ts`, which asserts the split in
both directions: service can cancel, friend cannot (service is rank 2, friend
1 — lowering a gate must not open it), and a service key gets 403 on every
disclosing endpoint.

## Mail push

Open command-station tabs learn that mail arrived through a WebSocket to a
Durable Object, `MailPushHub` (`api/push/mail-push.ts`). The socket is opened by
an ADMIN session, so the channel is built to carry exactly one bit and accept
nothing:

| Rule                                                                                                                | Enforced in                  |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| The only frame is `{"type":"mail"}` — no id, sender, subject or count. Tabs re-read the API.                        | `MAIL_PUSH_FRAME`            |
| Receive-only: any client frame closes the socket with 1008                                                          | `webSocketMessage`           |
| `POST /admin/push/ticket`: admin tier + `Origin` exactly `https://hadoku.me`                                        | `routes/admin/index.ts`      |
| Ticket: 32 random bytes, single use, 30s, stored only as a SHA-256, at most 16 outstanding                          | `mintTicket` / `fetch`       |
| Upgrade `GET /admin/push`: edge-sealed admin + same Origin + subprotocol exactly `[hadoku-mailpush.v1, t.<ticket>]` | `handleMailPushUpgrade`      |
| At most 8 open sockets; each is closed with 4001 after 10 minutes and must re-auth                                  | `MAX_SOCKETS`, `alarm`       |
| Only ingest notifies, and never for a blocked sender                                                                | `services/inbound-ingest.ts` |

The Origin check is the load-bearing one. The session cookie is
`SameSite=Strict`, but SameSite is per site, so every `*.hadoku.me` subdomain
sends it, and CORS lets `task-api.hadoku.me` read responses. The ticket is
defence in depth: a page that cannot read the ticket response cannot open a
socket even if an Origin check were wrong.

The upgrade is answered BEFORE Hono routes (`handler.ts` wraps `app.fetch`),
because middleware that sets a header on the 101 rebuilds the Response and loses
its `webSocket`. edge-router forwards that path through its own handler with an
allowlist of headers, so the session cookie and admin key never reach the worker
on it (`workers/edge-router` in hadoku_site).

**The consuming worker** must export `MailPushHub` from its entry and bind it as
`MAIL_PUSH` (sqlite-backed `new_sqlite_classes` migration). Unbound, the ticket
route and the upgrade answer 503 and ingest skips the notify; nothing else
changes.

## Ending a meeting

**A booking is four things, and all four have to be undone together.** The
`appointments` row holding the slot, the event mirrored into the operator's
task calendar, and — for Discord — a private space in the guild (a category,
two channels, a role, a live single-use invite, and a pending reminder).

`retractMeetingArtifacts` in `api/services/appointment-cleanup.ts` is the
**single definition** of the teardown. Every path that ends a meeting calls it;
none of them re-implements a piece. It used to live inside the status route,
which is exactly how the second path came to do none of it.

| Path                                           | What ends                       | Calls                            |
| ---------------------------------------------- | ------------------------------- | -------------------------------- |
| `PATCH /appointments/:id/status` → `cancelled` | the meeting                     | `retractMeetingArtifacts`        |
| `DELETE /admin/submissions/:id`                | the message **and** its meeting | `cancelAppointmentForSubmission` |

`completed` and `no_show` retract nothing: they describe a meeting that still
occupied the slot, so it stays on the calendar as a record of the day.

**Deleting the message cancels the meeting.** That is a decision, not a side
effect — it is what the command station's delete button means to an operator
clearing something off their calendar. Trash is reversible for a MESSAGE and
cannot be for a meeting: restoring cannot un-revoke a single-use Discord invite
or rebuild a torn-down category. So a restored submission comes back as mail
with its appointment left `cancelled` and its slot left free.

Before this, deleting a submission soft-deleted the row and stopped. The
appointment stayed `confirmed` so its slot stayed blocked — invisibly, since
nothing in the Inbox renders a deleted row's booking — the calendar entry
stayed, and the guest kept a working invite until the 8-day sweep reached it.

The two external retractions are best-effort and cannot fail the delete; the
database write is the part that must land, because a slot nobody can book is
worse than a category that needs sweeping. Both converge on their own: a space
expires on its TTL, and a stale calendar entry is visible to the one person who
owns it.

Pinned by `api/test/e2e/delete-cancels-meeting.test.ts`, which asserts the
freed slot through the public slots endpoint rather than the row — the row is
what was already right.

## Meeting links, and the credential that expires

Three platforms, three failure profiles. Jitsi and Discord need no credential —
Jitsi builds a room from 128 CSPRNG bits (never from `slotId`, which the public
`/appointments/slots` listing publishes), Discord serves a private space (or
`DISCORD_INVITE_URL` where spaces are not configured). Google Meet needs OAuth,
and that is the only part that can rot.

**A Discord space's lifetime is measured from the MEETING, not from now.**
`spaceTtlForMeeting` asks for `end of meeting + 8 days`; ArchiveBot's own
default is 8 days from provisioning, which would have swept a month-ahead
booking's space 22 days before the meeting. That TTL is capped at the far end by
ArchiveBot's `MAX_TTL_MS` (45 days), and the two numbers are coupled: raising
`max_advance_days` past ~37 makes the furthest booking exceed that ceiling, and
ArchiveBot answers `ttl_too_long`. Because a meeting link never fails a booking,
the symptom is a successful booking whose guest silently gets no space at all.

The provision call also passes `startsAt` and a `title`. ArchiveBot uses them to
post an intro in the space's chat carrying a Discord `<t:SECONDS:R>` tag and to
ping five minutes before — both render in the GUEST's timezone, as the
confirmation email does when the form sent one. `title` is shown inside the space and so may name
the meeting; `label` is operator-only and carries the email address.

**A meeting link never fails a booking.** `generateMeetingLink` returning
unsuccessfully still stores the appointment, still sends the confirmation, and
still 201s — with `meeting_link = null` in a column no admin view renders. That
is not a bug to fix; a reserved slot is worth more than a link. It does mean the
failure is invisible by construction, which is how Google Meet shipped in v1.1.9
and produced nothing at all until 2026-08-27 without anyone noticing.

Two things now make it visible:

- `logMeetingLinkFailed` on every failed generation, a `service_events` row
  (see "Telemetry and the booking email" below). Findable, not alerting.
- **The canary in `handleScheduled`** — `checkCalendarCredential` exchanges the
  refresh token daily. It is the alerting half, and it works by THROWING: a
  thrown step makes `/internal/run-daily` return 500, mgmt-api records the
  JobExecution as `failed`, and monitoring-api's `job-alerts` pages Discord off
  that state with no per-job wiring. Throwing is the only path here that reaches
  a human.

The canary runs **last** on purpose, after every retention step has committed,
so a dead meeting credential never costs a night of purging. Its
error message says so explicitly, because the Discord alert is titled with the
job and would otherwise read as a broken purge.

It is also a **keepalive**: Google voids a refresh token after six months
unused, and bookings here are sporadic enough to reach that. A daily exchange
counts as use.

`configured: false` (no Google secrets bound) is a first-class answer, not a
failure — a deployment offering only Jitsi and Discord must not fail its nightly
job over a feature it never enabled, and must not make an outbound call to find
that out.

**What kills the refresh token**, in likelihood order: the OAuth app sitting in
"Testing" publishing status (Google voids tokens after 7 days), six months
unused, an account password change, a manual revoke, or the client being
deleted. Recovery is a re-mint and a secret push — no code change, no republish.
Full procedure: `../hadoku_site/docs/operations/google-meet-setup.md`.

Pinned by `api/test/e2e/credential-canary.test.ts` (dead credential fails the
job; retention still ran) and `api/test/unit/credential-check.test.ts` (the
configuration branching, which the e2e tests cannot reach).

## Telemetry and the booking email

**Every `log*` call in `telemetry.ts` is a `service_events` row**, posted to
`/health/api/telemetry` as this worker's `HADOKU_SERVICE_KEY` with
`context.service: "contact"` and `event=contact.<type>`, deferred with
`waitUntil`. Build the sink per request with `telemetryFor(c)`. Until
2026-11-22 these went to `console` only, which no session can read, so whether
a booking's confirmation went out had no answer.

**Every subrequest to `https://hadoku.me` goes through `edgeFetch`**
(`utils/edge-fetch.ts`) and the consuming worker's `EDGE_ROUTER` service
binding, following monitoring-api, which measured a same-zone `fetch()` landing
on the DNS origin (a 522 since hadoku_site#530). Whether that is what stopped
the 2026-11-21 booking's calendar mirror is NOT known: jobplatform-api's plain
`fetch()` to hadoku.me reaches the edge from inside a request. The mirror's
outcome is a `calendar_mirror` event now, so the next booking says.

**The email domain is checked on submit** (`services/email-domain.ts`). An
address whose domain is NXDOMAIN, or has only a null MX, or no MX/A/AAAA at
all, is refused with a 400 naming `field: "email"`, before anything is stored
or whitelisted. The case is 2026-11-21's `ruben@foreet-ai.org` for
`forest-ai.org`: a well-formed address that booked a meeting and mailed its
link nowhere. A failed lookup lets the submission through (fail open) and
logs `email_domain_unverified`; a whitelisted sender is not looked up.
`EMAIL_DOMAIN_CHECK=off` disables it, and only the test config sets that, since
its fixtures use `example.com` (a null MX). `email-domain-check.test.ts` drives
the route with it on.

**A confirmation is tracked to its last delivery webhook.** Resend's id is
stored as `appointments.confirmation_email_id` when the send is accepted
(`confirmation_status = 'sent'`), and `routes/inbound.ts` applies each
`email.{sent,delivery_delayed,delivered,bounced,complained,failed}` webhook for
that id. Webhooks arrive out of order, so a status only replaces one it
outranks, and bounced, complained and failed are final. A delivery event for
any other mail (the operator's own sends) is acknowledged and changes nothing.

## Mail carries its booking

A contact-form submission that booked a meeting is stored in two tables:
`contact_submissions` for the message, `appointments` for the slot. The admin
submissions endpoints attach the second to the first (`submission.appointment`,
null for the mail that booked nothing), because the Inbox renders them as one
item and used to show the message with no time on it at all.

The join is done in JS, not SQL: the two tables share `id`, `name`, `email`,
`message`, `status` and `created_at`, so a `SELECT *` join silently overwrites
the submission's columns with the appointment's.

## The mail list is filtered on the server

`GET /admin/submissions` pages newest-first over a slice the caller names:

| Param              | Slice                                                      |
| ------------------ | ---------------------------------------------------------- |
| `mailbox`          | comma-separated addresses — only mail addressed to them    |
| `exclude_mailbox`  | comma-separated addresses — mail addressed to none of them |
| `category`         | comma-separated buckets — only what their folders show     |
| `exclude_category` | comma-separated buckets — everything their folders do not  |
| `deleted=only`     | the trash; without it the trash is never in the answer     |
| `q`                | search: every term in the row (`utils/search-terms.ts`)    |

No filter is the whole live mailbox. The filters exist because sorting rows
into folders AFTER downloading them stops working when one mailbox outnumbers
the rest: on 2026-11-19 npm's publish notifications were 927 of 1,044 live rows
and arrived at ~200 a day, so a page of 100 was half a day of one alias.

`exclude_mailbox` keeps mail with no recipient (web-form rows); a bare SQL
`NOT IN` would drop it. Every answer carries `mailboxes` — each mailbox holding
mail and its folder's size, whatever the filter — so a client that left a
mailbox out of its read can still draw its folder.

The appointment lookup behind the list is chunked, so `limit` is no longer
capped at D1's 100 bound parameters. Pinned by
`api/test/e2e/submission-filters.test.ts`.

## Mail buckets

Every received message is filed in one bucket, `contact_submissions.category`:
`people`, `todo`, `codes`, `security`, `receipts`, `jobs`, `updates`,
`promotions`, `automated` or `other` (`MAIL_CATEGORIES`,
`api/services/mail-classifier.ts`). Sent mail has none. Spam is not a bucket:
a blocked message keeps its bucket and is shown in Spam, so it returns to the
right folder if the sender is unblocked.

**A rule names a sender, a subject phrase, or both** (`mail_rules`). The sender
is one address or a whole domain (exact or subdomain); the phrase is matched
anywhere in the subject, case ignored. The first rule that matches files the
message, and the order is derived from the rule's shape, never stored:

| Tier | Rule              | Why it sits there                                             |
| ---- | ----------------- | ------------------------------------------------------------- |
| 1    | address + subject | the most specific thing an operator can say                   |
| 2    | domain + subject  |                                                               |
| 3    | address           | "all mail from this address", and it means all                |
| 4    | subject           | the general phrases: a code, a receipt, a sign-in alert       |
| 5    | domain            | where the REST of a sender's mail goes, after the phrases ran |

A subject phrase outranks a bare domain because one domain sends several kinds
of mail. Two rules in one tier are ordered by `MAIL_CATEGORIES` (the bucket
that asks more of the reader wins), then by the longer phrase. With no rule
matching, a web-form submission is `people` and an email is `other`.

**The starting rules are in migration 0016 and are all general**: phrases that
mean the same thing whoever sends them, applicant-tracking domains, personal
mail domains, `example.com`. Rules about one deployment's own correspondents
are rows the operator adds. Nothing distinguishes the two afterwards: every
rule can be edited or deleted.

| Route                          | Does                                                        |
| ------------------------------ | ----------------------------------------------------------- |
| `GET /admin/mail-rules`        | the rules, in the order they are tried                      |
| `POST /admin/mail-rules`       | add a rule, or change the bucket of the same sender+subject |
| `DELETE /admin/mail-rules/:id` | remove a rule                                               |
| `POST /admin/mail-category`    | file messages by hand; `always: true` adds an address rule  |

**Every rule write re-files the whole mailbox before it answers**
(`reclassifyMail`), so the list read that follows already shows the result.
It reads every received row a page at a time and writes only the rows whose
bucket changed. Daily maintenance runs the same pass, which is also what files
a row stored without a bucket.

**A message filed by hand is pinned** (`category_pinned`) and no rule change
moves it. `POST /mail-category` with `always: true` does the opposite on
purpose: it derives an address rule from the message, the way the Block button
derives its pattern, and leaves the messages unpinned so that rule holds them
and a later edit to it moves them too.

A bucket's folder is `category IN (...)`, received and not quarantined;
`exclude_category` is its exact complement, so the two reads together are the
whole mailbox. Pinned by `api/test/e2e/mail-buckets.test.ts` and
`api/test/unit/mail-classifier.test.ts`.

## Mail is kept until it is thrown out, and search reaches all of it

Three clocks remove mail, and nothing else does:

| Clock  | Runs from             | Days                      | Does                  |
| ------ | --------------------- | ------------------------- | --------------------- |
| Trash  | the delete            | `TRASH_RETENTION_DAYS`    | destroys the row      |
| Spam   | the block             | `SPAM_RETENTION_DAYS`     | destroys the row      |
| Bucket | the message's arrival | `BUCKET_TRASH_AFTER_DAYS` | moves it to the trash |

Only Codes has a bucket clock (7 days): a sign-in code is dead within the
hour. `trashExpiredMail` runs in daily maintenance after the re-file, so it
reads the bucket the current rules give, and it only ever feeds the trash, so
an expired message can be read and restored for another week. A message the
operator restores is stamped `restored_at` and the clock never takes it again;
quarantined and blocked mail is skipped. Moving old mail INTO a bucket with a
clock (by hand or by a rule) trashes it on the next run. Pinned by
`api/test/unit/bucket-expiry.test.ts`.

No other sweep ages mail out of `contact_submissions`. Until 2026-12-01 daily
maintenance moved every message older than 30 days into
`contact_submissions_archive`, which nothing on the mail screen reads, so a
month-old message left the screen and its search. Migration 0014 put the
archive back and 0015 dropped the table.

`q` matches each term with `instr` over the lower-cased name, address,
recipient and stored message (subject included), so `%` and `_` are plain
characters. A client holds only the newest pages, so it must send its query
here: filtering what it holds cannot find older mail. Terms use the command
station's grammar (whitespace-separated, `"quoted phrase"`), at most
`MAX_SEARCH_TERMS`. Pinned by `api/test/e2e/submission-search.test.ts`.

## An email as it was sent: html and images

Ingest stores the text part when there is one, and a marketing sender's text
part is its html with the markup stripped (hard-wrapped lines, a bare `*` per
table cell). Two admin routes let the command station show the email as sent
instead, both reading on demand like the attachments do:

| Route                        | Answers                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /submissions/:id/html`  | `{ html }` from Resend; `null` with no received email or no html part; 404 once Resend has dropped it |
| `GET /image?url=<https url>` | a remote image the html refers to, fetched by the worker                                              |

The proxy exists so the reader's browser never contacts the sender's image
host (an IP and an open time for every tracking pixel) and so the page's CSP
keeps `img-src` to its own origin. It is a fetch of a URL a sender wrote, so it
fetches only https on a named host that is not `hadoku.me`, re-checks every
redirect hop, serves only non-SVG `image/*` up to 5 MB, and answers with
`nosniff` and a sandboxing CSP. Pinned by `api/test/e2e/image-proxy.test.ts`
and the html cases in `attachments.test.ts`.

## The mailbox export

`GET /admin/export` pages the WHOLE mailbox oldest-first, for a consumer that
keeps a second copy. hadoku_site's `contact-api:mail-mirror` job copies it into
the fleet data store through the same handler at `/internal/export`, the mount
its service-tier cron key can reach. It filters nothing: trashed, quarantined,
spam and outbound rows are all in the answer, every column as stored.

| Param    | Meaning                                                    |
| -------- | ---------------------------------------------------------- |
| `since`  | epoch millis, inclusive floor on `created_at`              |
| `cursor` | the `nextCursor` of the previous page                      |
| `limit`  | 1 to 200, default 100; anything else is a 400, not a clamp |

It exists because the retention sweeps destroy rows (trash after 7 days, spam
after 90) and this database had no
copy of its own. `created_at` is this database's clock at insert, so the
`(created_at, id)` order is insertion order and a consumer that re-reads a short
overlap behind its last cursor misses nothing. Pinned by
`api/test/e2e/export.test.ts`.

## External dependencies

- **Parent repo:** `../hadoku_site/` — mounts both UI and API exports, owns the Cloudflare Worker deployment
- **Sibling repos:** `../hadoku-themes/` (`@wolffm/themes`), task-ui-components (`@wolffm/task-ui-components`)
- **Runtime services:** Cloudflare D1 (SQL storage), Cloudflare KV (rate-limit + templates), Resend (email)

## Commands

```
pnpm build          # build both UI and API
pnpm build:ui       # Vite library build
pnpm build:api      # tsup build
pnpm test:api       # vitest with Cloudflare Workers pool (bindings in vitest.config.api.ts)
pnpm dev            # Vite dev server
pnpm lint:fix       # ESLint auto-fix
pnpm format         # Prettier
```

## Colors

All colors come from `@wolffm/themes` (consumed here as raw CSS `var(--color-*)` in `src/styles/index.css`; `entry.tsx` imports `@wolffm/themes/style.css` — this repo does not use Tailwind color classes).
Read `node_modules/@wolffm/themes/THEME_USAGE_GUIDE.md` before writing styles.

- **A token names a semantic role, not a hue.** Light/dark is automatic — never branch on theme mode or `[data-theme]`.
- `<f>` ∈ `primary | success | warning | danger | neutral`. Every family has exactly six tokens: `--color-<f>`, `-dark`, `-bg`, `-hover`, `--color-on-<f>`, `--color-on-<f>-bg`. If a name isn't in that shape, it doesn't exist (v3 removed `-light`/`-lighter`/`-darker`/`--color-muted-bg`).
- **Filled surface** → `background: var(--color-<f>)` + `color: var(--color-on-<f>)`. **Tint badge/banner/alert** → `background: var(--color-<f>-bg)` + `color: var(--color-on-<f>-bg)` (NOT `var(--color-<f>)` as text — it fails AA in most themes). **Body text** → `var(--color-text)`. **Card** → `var(--color-bg-card)`. **Border** → `var(--color-border)`.
- **Never** `var(--color-x, #hex)` fallbacks (they hide broken tokens) or hex/`white`/`var(--color-bg)` literals as text on a filled background — use `var(--color-on-<f>)`.
- `entry.tsx` must import `style.css` **unlayered** — `layer(...)` makes every color resolve to nothing.
- `--color-text-tertiary` / `--color-text-muted` are decorative-only (fail AA on most backgrounds); any text a user must read takes `--color-text` or `--color-text-secondary`.
- Verify with `pnpm run lint:css` (runs stylelint + `check-usage` from the package). A reference to a token the theme doesn't define renders as nothing — the gate is the only thing that catches it.

## Version management

The version is CI's, never a commit's — nobody edits it and no hook bumps it. The publish workflow's `Version` step (`WolffM/hadoku-actions/next-version@v1`) sets it to one patch above the registry's newest, in the CI workspace only, and nothing is committed back. A committed version above the registry is kept, so a deliberate major/minor bump stays possible.

## Does NOT

- Run as a standalone Cloudflare Worker (see `../hadoku_site/` for the host Worker)
- Have a `wrangler.toml` or a `wrangler` dependency: the host Worker deploys, and the test bindings are inline in `vitest.config.api.ts`
- Include frontend/UI tests (only API tests exist in `api/test/`)
- Use `package-lock.json` (pnpm only)

## Auth & secrets (hadoku ecosystem)

- **Browser fetches** must hit `hadoku.me/{prefix}/*` via edge-router — NEVER `*.hadoku.me` direct subdomains. The `hadoku_session` cookie (`Domain=.hadoku.me`, 30d sliding) is set on `/auth` and resolved server-side by edge-router into `X-User-Key` for the backend.
- **Secrets**: vault-broker model, NO `.env` files. Local dev fetches via `.devvault.json` + `node ../hadoku_site/scripts/secrets/dev-vault.mjs -- <cmd>`. If `pnpm dev` fails, run `node ../hadoku_site/scripts/secrets/dev-vault.mjs --check` for diagnostics. **Tutorial: `../hadoku_site/docs/child-apps/USING_VAULT.md`**. Operational reference: `../hadoku_site/docs/operations/SECRETS.md`.
- **Auth model**: 1:1 named user-keys. `/auth` accepts key + name; whoami returns the name. Admin endpoints `GET/POST/DELETE /session/admin/keys` manage the registry. See `../hadoku_site/docs/planning/next-work.md`.

## Vault — what your service-tier key can and can't do

This repo's vault key lives in `.devvault.local.json` at the repo root (gitignored, mode 0600). `dev-vault.mjs` reads it automatically. Per-key ACL is enforced as of 2026-05-04.

CAN do (no operator needed):

- `GET /api/secrets/status` — sealed/unlocked check
- `GET /api/secrets/get/:key` — fetch a value declared in this repo's `.devvault.json`
  (other repos' secrets return 403 — your key is scoped to THIS repo)
- `GET /api/secrets/acl/me` — see what your key is granted
- Verify with: `node ../hadoku_site/scripts/secrets/dev-vault.mjs --check`

CANNOT do (returns `403` — by design):

- Read secrets NOT in this repo's `.devvault.json`
- `POST /api/secrets/admin/set-many` — adding/changing secrets
- `POST /api/secrets/admin/lock` — sealing the vault
- `GET /api/secrets/list` — enumerating every secret name
- `GET /api/secrets/audit` — dead-key report

If your code reads a new `process.env.X` that isn't in `.devvault.json` yet:

1. Add the mapping to `.devvault.json` (commit-safe, no values).
2. Tell the operator: they grant the new entries via `key-acl-sync --repo ../<this-repo> --key <uuid> [--prune]`.
3. Re-run your dev command.

Operator-only operations (set / lock / audit / grant) use `HADOKU_ADMIN_KEY`. Don't try to escalate: service tier can't write, and there is no key list to add yourself to — auth resolves from the edge-router key registry, which only an admin can write.

Lost or rotating your key? Operator: `python scripts/administration.py key-generate --tier service --repo ../<repo> --name <your-name>-<repo>` then drop the new UUID in `.devvault.local.json`.

## Telemetry: where your app's data lives

What a visitor did is in monitoring-api's D1, readable with this repo's own
service key. Query it. Don't use Cloudflare Workers Logs (a normal
`wrangler login` can't read them), and don't ask the operator what a visitor
saw. If the log can't answer, add telemetry.

```sh
K=$(node -p "require('./.devvault.local.json').key")
curl -s -A "Mozilla/5.0 hadoku-agent" -H "X-User-Key: $K" -H "X-Hadoku-Install: $(cat ~/.config/hadoku/install-id 2>/dev/null)" \
  "https://hadoku.me/health/api/logs/query?path=/contact&since=2026-10-27T00:00:00Z&limit=200"
```

- Events your code posts go to `service_events`: `POST /health/api/telemetry`
  with `context.service: "contact"`, read back with
  `GET /health/api/service-events?service=contact`. Not `console.log`.
  Browser events: POST to your own `/contact/api/*` route and relay from
  the backend, which holds the key.
- Only finished requests that reach the edge are logged. A UI app's page
  is served by GitHub Pages, so only its `/contact/api/*` calls show up; a
  tunnel app's whole prefix does.
- `user_id c8c59a87-f8af-4da7-9c99-d9e536b3fca8` is the daily automated tour
  (~09:2x UTC), not a visitor.

Params, write format, caveats: `../hadoku_site/docs/child-apps/TELEMETRY.md`.
