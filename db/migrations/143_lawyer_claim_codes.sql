-- 143_lawyer_claim_codes.sql
--
-- A Host creates up to 10,000 pre-verified lawyer accounts at once and hands each lawyer a
-- one-time claim code; the lawyer claims it at /claim with their IBP roll number and their own
-- key. Only an HMAC of each code is kept (CLAIM_CODE_HMAC_KEY), so a leaked table can't be turned
-- back into codes. No users row exists until the claim.
--
-- At the claim the roll number comes from the QR on the lawyer's IBP card, checked against IBP's
-- records (roll_source 'ibp'). If the QR can't be read or IBP is down, the lawyer types it
-- ('typed') and the Host sees "Roll number not verified". A typed roll, or one from a card
-- whose IBP name differs from the Host's, stays in unverified_roll_hmac, not lawyer_profiles, so
-- someone else's number can't lock out the lawyer who later proves it with their own card. ibp_name_mismatch holds IBP's name only
-- when it differs from the Host's, for the "Name differs from IBP" flag; nothing else from the
-- IBP check is kept.
--
-- retired_lawyer_keys: npubs a lawyer replaced with "Change my key"; logins with them are refused.
--
-- account_badge_relay_deliveries: what each relay answered for a badge. The outbox used to call
-- a badge delivered when any one relay accepted it and never retried the others. A relay that
-- missed is now retried on later sweeps, then marked 'partial'. account_badges keeps
-- 'delivered' on the first accept, because login renewal and the watermark re-send requeue only
-- 'delivered' rows.
--
-- host_group_roster_state.dirty_since: the roster is republished at most once a minute while
-- dirty, not on every approval (10,000 claims would mean 10,000 full republishes).
--
-- Re-runnable; additive only.

CREATE TABLE IF NOT EXISTS public.lawyer_account_batches (
    id bigserial PRIMARY KEY,
    label text NOT NULL,
    created_by_user_id integer REFERENCES public.users(id) ON DELETE SET NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.provisioned_lawyer_accounts (
    id bigserial PRIMARY KEY,
    batch_id bigint NOT NULL REFERENCES public.lawyer_account_batches(id) ON DELETE CASCADE,
    full_name text NOT NULL
        CONSTRAINT provisioned_lawyer_accounts_full_name_check
        CHECK (btrim(full_name) <> '' AND length(full_name) <= 200),
    group_label text,
    email text,
    code_hmac text NOT NULL UNIQUE,
    code_expires_at timestamp with time zone NOT NULL,
    status text NOT NULL DEFAULT 'awaiting'
        CONSTRAINT provisioned_lawyer_accounts_status_check
        CHECK (status IN ('awaiting', 'claimed', 'revoked')),
    roll_conflict_at timestamp with time zone,
    roll_source text
        CONSTRAINT provisioned_lawyer_accounts_roll_source_check
        CHECK (roll_source IN ('ibp', 'typed')),
    ibp_name_mismatch text,
    unverified_roll_hmac text,
    user_id integer REFERENCES public.users(id) ON DELETE SET NULL,
    claimed_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_provisioned_lawyer_accounts_batch_status
    ON public.provisioned_lawyer_accounts (batch_id, status, id);
CREATE INDEX IF NOT EXISTS idx_provisioned_lawyer_accounts_group
    ON public.provisioned_lawyer_accounts (group_label);
CREATE INDEX IF NOT EXISTS idx_provisioned_lawyer_accounts_name_prefix
    ON public.provisioned_lawyer_accounts (lower(full_name) text_pattern_ops);

CREATE TABLE IF NOT EXISTS public.retired_lawyer_keys (
    npub text PRIMARY KEY,
    user_id integer REFERENCES public.users(id) ON DELETE CASCADE,
    retired_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.account_badge_relay_deliveries (
    badge_id bigint NOT NULL REFERENCES public.account_badges(id) ON DELETE CASCADE,
    relay_url text NOT NULL,
    status text NOT NULL DEFAULT 'pending'
        CONSTRAINT account_badge_relay_deliveries_status_check
        CHECK (status IN ('pending', 'delivered', 'partial')),
    attempts integer NOT NULL DEFAULT 0,
    last_error text,
    next_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
    delivered_at timestamp with time zone,
    PRIMARY KEY (badge_id, relay_url)
);

CREATE INDEX IF NOT EXISTS idx_account_badge_relay_deliveries_due
    ON public.account_badge_relay_deliveries (next_attempt_at)
    WHERE status = 'pending';

ALTER TABLE public.host_group_roster_state
    ADD COLUMN IF NOT EXISTS dirty_since timestamp with time zone;
