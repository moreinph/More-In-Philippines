-- 149_calendar_write_targets.sql
-- Two-way calendar sync, the outbound half: a lawyer can authorise a calendar (CalDAV first) that
-- MoreInLaw writes its own bookings into, so they show up in the firm's calendar without anyone
-- copying them by hand. calendar_write_targets holds the credential (encrypted: an app password
-- is a password) and the run bookkeeping; calendar_written_events remembers which event each
-- booking was written as, so a reschedule updates it, a cancellation deletes it, and an event the
-- firm deleted is noticed instead of re-created.
-- Additive only. Idempotent. No BEGIN/COMMIT: deploy-migrate.sh supplies the transaction.

CREATE TABLE IF NOT EXISTS public.calendar_write_targets (
    id              bigserial PRIMARY KEY,
    lawyer_id       integer NOT NULL UNIQUE REFERENCES public.lawyer_profiles(user_id) ON DELETE CASCADE,
    kind            text NOT NULL DEFAULT 'caldav',
    credential_enc  bytea NOT NULL,                      -- nonce || AES-256-GCM({url, username, password}), CHAT_ENCRYPTION_KEY
    target_host     text NOT NULL,                       -- the only part of the address shown back to the lawyer
    state           text NOT NULL DEFAULT 'active',      -- paused: outbound stopped until the lawyer reconnects; removing: delete our events, then this row
    paused_reason   text,                                -- why it is paused
    wanted_at       timestamptz NOT NULL DEFAULT now(),  -- a booking changed; the worker runs this target soon
    last_attempt_at timestamptz,                         -- last time the worker picked this up
    last_ok_at      timestamptz,                         -- last run that finished without a target-wide error
    last_error      text,                                -- short code of the last failed run, never text from the target
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT calendar_write_targets_kind_check CHECK (kind IN ('caldav')),
    CONSTRAINT calendar_write_targets_state_check CHECK (state IN ('active', 'paused', 'removing')),
    CONSTRAINT calendar_write_targets_paused_check CHECK (
        (state = 'paused') = (paused_reason IS NOT NULL)
        AND (paused_reason IS NULL OR paused_reason IN ('auth', 'config'))),
    CONSTRAINT calendar_write_targets_error_check CHECK (
        last_error IS NULL
        OR last_error IN ('auth', 'unreachable', 'http', 'rate_limited', 'invalid', 'too_large', 'storage', 'config'))
);

CREATE INDEX IF NOT EXISTS ix_calendar_write_targets_due
    ON public.calendar_write_targets (last_attempt_at NULLS FIRST) WHERE state <> 'paused';

CREATE TABLE IF NOT EXISTS public.calendar_written_events (
    target_id      bigint NOT NULL REFERENCES public.calendar_write_targets(id) ON DELETE CASCADE,
    booking_id     bigint NOT NULL,                      -- no FK: the row must outlive a deleted booking so its event can still be removed
    remote_href    text NOT NULL,                        -- where the event lives at the target
    etag           text,                                 -- its version when last seen
    start_time     timestamptz NOT NULL,                 -- what was last written
    end_time       timestamptz NOT NULL,
    title_hash     bigint NOT NULL,                      -- hashes, so no title or link is stored here
    link_hash      bigint NOT NULL,
    gone_at_target timestamptz,                          -- the firm deleted the event; not re-created, lawyer alerted once
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (target_id, booking_id)
);
