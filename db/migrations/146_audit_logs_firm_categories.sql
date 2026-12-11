-- Allow firm-local audit_logs categories prefixed with x_ (lowercase letters, digits,
-- underscores, non-empty suffix, up to the column's varchar(20) limit).
--
-- Firms customizing More-In-Philippines need to write audit events for their own features
-- without editing our category list (which would conflict on every upstream merge). Any
-- future migration that rewrites audit_logs_category_check MUST keep both the full union
-- of our categories AND this x_ arm: a firm with existing x_ rows would otherwise fail
-- every update on a CHECK violation.
--
-- Idempotent: DROP CONSTRAINT IF EXISTS then ADD CONSTRAINT. No BEGIN/COMMIT.

ALTER TABLE public.audit_logs DROP CONSTRAINT IF EXISTS audit_logs_category_check;
ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_category_check CHECK (
    category IN ('auth','account_admin','ticket','sla','badge','session','attachment','other')
    OR category ~ '^x_[a-z0-9_]+$'
);
