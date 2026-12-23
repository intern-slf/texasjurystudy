-- =============================================================================
-- DEPOSIT CENTS: what the recorded deposit was actually for
--
--   requestee_slot_bookings.deposit_cents
--                        the amount the recorded deposit was for. Filters can
--                        still change after a deposit is paid (until a session
--                        is scheduled), which changes the invoice total; the
--                        30% that would be due on the new total is not what was
--                        received. Keeping the amount here lets the invoice
--                        credit the real deposit and ask for the rest.
--
-- Existing markers are backfilled from the invoice as it stands, at the 30%
-- the firm was asked for. Rows marked from now on record the amount at the
-- time it was paid.
--
-- Run this BEFORE deploying the app change. Safe to re-run. Run in Supabase SQL
-- Editor; the query at the end shows the result.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.requestee_slot_bookings') IS NULL THEN
    RAISE EXCEPTION 'Run 20261016_requestee_slot_bookings.sql first; nothing changed';
  END IF;
  IF to_regclass('public.invoices') IS NULL THEN
    RAISE EXCEPTION 'Run 20261023_invoices.sql first; nothing changed';
  END IF;
END $$;

ALTER TABLE public.requestee_slot_bookings ADD COLUMN IF NOT EXISTS deposit_cents integer;

COMMENT ON COLUMN public.requestee_slot_bookings.deposit_cents IS
  'The amount the recorded deposit was for, so a later price change does not change what was paid.';

UPDATE public.requestee_slot_bookings b
   SET deposit_cents = round(i.total_cents * 30 / 100.0)::integer
  FROM public.invoices i
 WHERE i.case_id = b.case_id
   AND b.deposit_paid_at IS NOT NULL
   AND b.deposit_cents IS NULL;

COMMIT;

SELECT count(*) FILTER (WHERE deposit_paid_at IS NOT NULL) AS deposits_recorded,
       count(*) FILTER (WHERE deposit_paid_at IS NOT NULL AND deposit_cents IS NULL) AS deposits_missing_cents
  FROM public.requestee_slot_bookings;