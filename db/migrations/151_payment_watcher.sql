-- 151_payment_watcher.sql
-- Sweep F10: the paywall watches XBTPay payments itself, so a payment that reaches a lawyer is
-- never lost: it books a held slot when the client's tab is gone, or is recorded as a stray with
-- a refund for the client. Payments to a lawyer's static address that match no request are
-- recorded for the lawyer.
--   resolution: what the XBTPay watcher concluded, so it stops asking XBTPay (booked | stray | dead).
--   unmatched_payments: one row per output to a static address that no request claimed.
--   refund_requests.cancelled_by 'system': a refund for a stray payment, which nobody cancelled.
-- Idempotent. No BEGIN/COMMIT: deploy-migrate.sh supplies the transaction.

ALTER TABLE public.btcpay_onchain_payments ADD COLUMN IF NOT EXISTS resolution text;
ALTER TABLE public.btcpay_onchain_payments DROP CONSTRAINT IF EXISTS btcpay_onchain_payments_resolution_check;
ALTER TABLE public.btcpay_onchain_payments ADD CONSTRAINT btcpay_onchain_payments_resolution_check
    CHECK (resolution IS NULL OR resolution IN ('booked', 'stray', 'dead'));
CREATE INDEX IF NOT EXISTS ix_btcpay_onchain_payments_xbtpay_open
    ON public.btcpay_onchain_payments (created_at)
    WHERE resolution IS NULL AND watch_status IS NULL AND bolt12_invoice IS NULL
      AND bridge_status IS NULL;

CREATE TABLE IF NOT EXISTS public.unmatched_payments (
    id          bigserial PRIMARY KEY,
    lawyer_id   integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    address     text    NOT NULL,
    txid        text    NOT NULL,
    vout        integer NOT NULL,
    amount_sats bigint  NOT NULL,
    height      integer,
    seen_at     timestamptz NOT NULL DEFAULT now(),
    UNIQUE (txid, vout)
);
CREATE INDEX IF NOT EXISTS ix_unmatched_payments_lawyer ON public.unmatched_payments (lawyer_id, seen_at DESC);

ALTER TABLE public.refund_requests DROP CONSTRAINT IF EXISTS rr_cancelled_by_check;
ALTER TABLE public.refund_requests ADD CONSTRAINT rr_cancelled_by_check
    CHECK (cancelled_by IN ('client', 'lawyer', 'system'));

-- Sweep wording round: a hold the sweeper cancelled because it ran out unpaid. The client's
-- booking card says "Expired · not paid" for it instead of "Cancelled".
ALTER TABLE public.lawyer_time_slots ADD COLUMN IF NOT EXISTS lapsed_at timestamptz;
