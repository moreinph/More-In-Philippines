-- 147_calendar_sources.sql
-- A lawyer's existing calendar (an ICS link from Google Calendar, Outlook or a firm's website),
-- read into the database as busy blocks, so booked time can't be booked again on web or mobile.
-- calendar_sources holds the link (encrypted: a secret calendar address is a password) and the
-- fetch bookkeeping; external_blocks holds what was read. The calendar-sync worker writes both;
-- the lawyer's calendar and the booking pages read external_blocks through
-- /db_api/lawyer_unavailable_slots.
-- Additive only. Idempotent. No BEGIN/COMMIT: deploy-migrate.sh supplies the transaction.

CREATE TABLE IF NOT EXISTS public.calendar_sources (
    id              bigserial PRIMARY KEY,
    lawyer_id       integer NOT NULL REFERENCES public.lawyer_profiles(user_id) ON DELETE CASCADE,
    label           text NOT NULL DEFAULT 'Calendar',    -- shown to the lawyer on its blocks
    kind            text NOT NULL DEFAULT 'ics',
    url_enc         bytea NOT NULL,                      -- nonce || AES-256-GCM(link), CHAT_ENCRYPTION_KEY
    fallback_tz     text NOT NULL DEFAULT 'UTC',         -- zone for source times that carry none
    detail_level    text NOT NULL DEFAULT 'busy',        -- busy: times only; full: title and link too
    enabled         boolean NOT NULL DEFAULT TRUE,
    etag            text,                                -- for If-None-Match on the next fetch
    last_modified   text,                                -- for If-Modified-Since
    last_attempt_at timestamptz,                         -- last time the worker picked this up
    last_ok_at      timestamptz,                         -- last fully successful run; drives "last synced"
    last_full_at    timestamptz,                         -- last run that read the whole body (not a 304)
    last_error      text,                                -- short code of the last failed run, never text from the source
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT calendar_sources_kind_check CHECK (kind IN ('ics')),
    CONSTRAINT calendar_sources_detail_check CHECK (detail_level IN ('busy', 'full')),
    CONSTRAINT calendar_sources_label_check CHECK (char_length(label) BETWEEN 1 AND 60),
    CONSTRAINT calendar_sources_error_check CHECK (
        last_error IS NULL
        OR last_error IN ('unreachable', 'http', 'invalid', 'too_large', 'unsafe_url', 'storage', 'config'))
);

CREATE INDEX IF NOT EXISTS ix_calendar_sources_lawyer
    ON public.calendar_sources (lawyer_id);
CREATE INDEX IF NOT EXISTS ix_calendar_sources_due
    ON public.calendar_sources (last_attempt_at NULLS FIRST) WHERE enabled;

CREATE TABLE IF NOT EXISTS public.external_blocks (
    id          bigserial PRIMARY KEY,
    source_id   bigint NOT NULL REFERENCES public.calendar_sources(id) ON DELETE CASCADE,
    external_id text NOT NULL,                           -- the source's own id (ICS UID, plus the start for one repeat)
    start_time  timestamptz NOT NULL,
    end_time    timestamptz NOT NULL,                    -- exclusive
    all_day     boolean NOT NULL DEFAULT FALSE,
    tentative   boolean NOT NULL DEFAULT FALSE,
    title       text,                                    -- only when the source's detail_level is 'full'
    link        text,                                    -- only when the source's detail_level is 'full'
    CONSTRAINT external_blocks_window_check CHECK (end_time > start_time),
    CONSTRAINT external_blocks_source_external_key UNIQUE (source_id, external_id)
);

CREATE INDEX IF NOT EXISTS ix_external_blocks_window
    ON public.external_blocks (source_id, end_time);
