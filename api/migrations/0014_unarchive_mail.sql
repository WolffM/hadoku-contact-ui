-- Mail is kept forever, in one table.
-- Created: 2026-12-01
--
-- Daily maintenance used to MOVE every message older than 30 days into
-- contact_submissions_archive. Nothing on the mail screen reads that table, so
-- a month after it arrived every message left the screen and its search: on
-- 2026-12-01 a search for a sender that had written five times found nothing.
-- The archive also had none of the columns added after 0001, so a row lost its
-- recipient, direction, Resend id and quarantine stamp on the way in.
--
-- This puts every archived row back. The sweep is gone from the code that ships
-- with it, and the empty table is dropped one release later, once no deployed
-- code reads it (export and mailfeed still UNION it until then).
--
-- What the archive no longer knows is rebuilt from what it kept:
--   direction        `user_agent` NULL is an operator send (the send route
--                    writes NULL; inbound mail and web forms always carry one).
--   resend_email_id  the inbound ledger, which outlived the row by design.
--   recipient        not recoverable here; NULL files the row in the Inbox.
--   deleted_at       a trashed row comes back to the Trash with a fresh 7 days,
--                    so the purge treats it like any other deletion.
--
-- INSERT OR IGNORE, and the DELETE names only ids now in the live table: a row
-- already in both (a sweep interrupted between its copy and its delete) keeps
-- the live copy, which is the complete one, and nothing leaves the archive that
-- did not land.

INSERT OR IGNORE INTO contact_submissions
    (id, name, email, message, status, created_at, deleted_at, ip_address, user_agent, referrer,
     recipient, direction, resend_email_id)
SELECT a.id, a.name, a.email, a.message, a.status, a.created_at,
       CASE WHEN a.status = 'deleted' THEN unixepoch() * 1000 END,
       a.ip_address, a.user_agent, a.referrer,
       NULL,
       CASE WHEN a.user_agent IS NULL THEN 'outbound' ELSE 'inbound' END,
       (SELECT l.resend_email_id FROM inbound_email_ledger l WHERE l.submission_id = a.id LIMIT 1)
FROM contact_submissions_archive a;

DELETE FROM contact_submissions_archive
WHERE id IN (SELECT id FROM contact_submissions);
