-- 150_calendar_source_owner.sql
-- A Host or a paralegal can connect a calendar too, to see it in their own Calendar tab. Neither
-- has a lawyer_profiles row, so calendar_sources.lawyer_id now points at users(id): the account
-- that owns the link. The column keeps its name so the previous image still runs on this schema;
-- for a Host or paralegal it holds that user's id, and their blocks are shown to them only and
-- never reach a booking page.
-- The cascade moves from "lawyer profile removed" to "user removed". The worker only reads a
-- source whose owner is a lawyer, host or paralegal, so a demoted account stops syncing.
-- Idempotent: constraints are dropped if present, then added. No BEGIN/COMMIT: deploy-migrate.sh
-- supplies the transaction.

ALTER TABLE public.calendar_sources DROP CONSTRAINT IF EXISTS calendar_sources_lawyer_id_fkey;
ALTER TABLE public.calendar_sources DROP CONSTRAINT IF EXISTS calendar_sources_owner_fkey;
ALTER TABLE public.calendar_sources ADD CONSTRAINT calendar_sources_owner_fkey
    FOREIGN KEY (lawyer_id) REFERENCES public.users(id) ON DELETE CASCADE;
