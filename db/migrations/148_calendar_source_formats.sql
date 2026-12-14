-- 148_calendar_source_formats.sql
-- A connected calendar can now be a CSV or JSON link as well as ICS: firms whose appointments
-- live in a spreadsheet or a CMS (e.g. Strapi) expose a small endpoint in the format documented
-- in webrtc/docs/calendar/calendar-feed-formats.md. The calendar-sync worker picks the reader
-- from calendar_sources.kind.
-- Additive only (widens a CHECK). Idempotent: DROP CONSTRAINT IF EXISTS then ADD CONSTRAINT.
-- No BEGIN/COMMIT: deploy-migrate.sh supplies the transaction.

ALTER TABLE public.calendar_sources DROP CONSTRAINT IF EXISTS calendar_sources_kind_check;
ALTER TABLE public.calendar_sources ADD CONSTRAINT calendar_sources_kind_check
    CHECK (kind IN ('ics', 'csv', 'json'));
