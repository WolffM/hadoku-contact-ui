-- The archive table, empty since 0014 put its rows back.
-- Created: 2026-12-01
--
-- No deployed code reads it: export and mailfeed read contact_submissions
-- alone from this release on. Its two indexes go with it.

DROP TABLE contact_submissions_archive;
