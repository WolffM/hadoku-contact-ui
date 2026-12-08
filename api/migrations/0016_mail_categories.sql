-- Migration: mail buckets, and the rules that fill them
-- Created: 2026-12-08
--
-- The mail screen was organised by which of the operator's addresses a message
-- was sent to. Counted over the whole mailbox on 2026-12-07 (3,260 received
-- messages), 87% were publish notices to one alias, and the question a folder
-- answered ("which address?") was never the one being asked ("does this need
-- me?"). A message now carries a bucket instead.
--
-- `category` is one of MAIL_CATEGORIES (api/services/mail-classifier.ts). No
-- CHECK constraint, for the reason 0007 gave for `filtered_reason`: D1 cannot
-- ALTER one, so the list could never grow without rebuilding the table. NULL
-- on an outbound row, and on a received row not yet sorted (daily maintenance
-- sorts those; see `reclassifyMail`).
--
-- `category_pinned` is 1 when the operator moved this one message by hand. A
-- pinned message keeps its bucket when the rules change.
ALTER TABLE contact_submissions ADD COLUMN category TEXT;
ALTER TABLE contact_submissions ADD COLUMN category_pinned INTEGER NOT NULL DEFAULT 0;

-- A folder is paged newest-first over one bucket.
CREATE INDEX idx_contact_category ON contact_submissions(category, created_at);

-- A rule names a sender, a subject phrase, or both. `sender` is a lower-cased
-- address when `sender_kind` is 'address' and a bare host when it is 'domain';
-- `subject` is a lower-cased phrase the subject line must contain. Precedence
-- is derived from which fields a rule sets (`ruleTier`), so there is no order
-- column to maintain.
CREATE TABLE mail_rules (
    id TEXT PRIMARY KEY,
    sender TEXT,
    sender_kind TEXT CHECK(sender_kind IN ('address', 'domain')),
    subject TEXT,
    category TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK (sender IS NOT NULL OR subject IS NOT NULL),
    CHECK ((sender IS NULL) = (sender_kind IS NULL))
);

-- One rule per (sender, subject) pair: writing the same pair again changes its
-- bucket instead of adding a second rule that disagrees with the first.
CREATE UNIQUE INDEX idx_mail_rules_match ON mail_rules(coalesce(sender, ''), coalesce(subject, ''));

-- The starting rules. Every one is general: a phrase that means the same thing
-- whoever sends it, an applicant-tracking domain, a personal-mail domain, the
-- reserved test domain. Rules about one deployment's own correspondents are
-- data the operator adds, not part of the package. All of these can be edited
-- or deleted from the mail screen; `created_at = 0` marks the ones that came
-- from here.
INSERT INTO mail_rules (id, sender, sender_kind, subject, category, created_at) VALUES
    (lower(hex(randomblob(8))), NULL, NULL, 'action required', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'action needed', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'response required', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'about to expire', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'expiring', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'has expired', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'expired', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'deadline', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'incomplete', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'suspended', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'suspension', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'payment failed', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'payment issue', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'problem billing', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'billing problem', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'past due', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'overdue', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'invited you to', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'is requesting', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'requires your attention', 'todo', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'verification code', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'security code', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'confirmation code', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'login code', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'sign-in code', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'sign in code', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'one-time', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'your code', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'verify your email', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'verify email', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'email verification', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'confirm your email', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'email confirmation', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'password reset', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'reset your', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'sign in link', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'sign-in link', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'login link', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'magic link', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'to sign in', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'to change your password', 'codes', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'new sign-in', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'new sign in', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'new login', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'login from', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'unrecognized login', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'new device', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'new computer', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'access token', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'two-factor', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'security key', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'recovery code', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'password has been', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'password change', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'oauth application', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'public key was added', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'trusted publisher', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'secrets detected', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'security alert', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'security notice', 'security', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'receipt', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'invoice', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'account statement', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'statement is available', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'payment', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'purchase', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'order #', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'your order', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'order confirmation', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'your tickets', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'membership confirmation', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'auto pay', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'auto-renew', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'refund', 'receipts', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'your application', 'jobs', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'applying', 'jobs', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'application received', 'jobs', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'interview', 'jobs', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'terms of service', 'updates', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'terms of use', 'updates', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'privacy policy', 'updates', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'newsletter', 'promotions', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'webinar', 'promotions', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'giveaway', 'promotions', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'sweepstakes', 'promotions', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'successfully published', 'automated', 0),
    (lower(hex(randomblob(8))), NULL, NULL, 'report domain:', 'automated', 0),
    (lower(hex(randomblob(8))), 'greenhouse-mail.io', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'greenhouse-jobs.com', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'greenhouse.io', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'ashbyhq.com', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'lever.co', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'myworkday.com', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'smartrecruiters.com', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'icims.com', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'workable.com', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'jobvite.com', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'bamboohr.com', 'domain', NULL, 'jobs', 0),
    (lower(hex(randomblob(8))), 'gmail.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'googlemail.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'outlook.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'hotmail.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'live.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'yahoo.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'icloud.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'me.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'proton.me', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'protonmail.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'pm.me', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'aol.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'fastmail.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'hey.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'gmx.com', 'domain', NULL, 'people', 0),
    (lower(hex(randomblob(8))), 'example.com', 'domain', NULL, 'automated', 0);
