-- =============================================================================
-- REOPEN A PAID INVOICE WHEN THE PRICE GOES UP
--
-- A firm on the pay-in-full plan pays right after approval, but can still edit
-- participant filters (which add to the price) until a session is scheduled.
-- paid_at used to freeze the invoice for good, so the extra filters were free.
-- Now planInvoice reopens a paid invoice when the new total is higher: the
-- booking's paid_at is cleared, and the part of the frozen total that no online
-- payment row or recorded check deposit explains was paid offline (by check).
-- It is kept on the booking so the invoice credits it and asks for the
-- difference.
--
--   requestee_slot_bookings.offline_paid_cents
--                        money received offline (by check) beyond a recorded
--                        check deposit, kept when a paid case reopens. No
--                        backfill: only a reopen records it.
--
-- keep_paid_slot_booking_on_case_delete() is the version from
-- 20261203_invoice_installments.sql, plus that offline money and any succeeded
-- invoice_payments row as payment records a firm may not delete.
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
  IF to_regclass('public.invoice_payments') IS NULL THEN
    RAISE EXCEPTION 'Run 20261119_invoice_payments.sql first; nothing changed';
  END IF;
END $$;

ALTER TABLE public.requestee_slot_bookings ADD COLUMN IF NOT EXISTS offline_paid_cents integer;

COMMENT ON COLUMN public.requestee_slot_bookings.offline_paid_cents IS
  'Money received offline (by check) beyond a recorded check deposit, kept when a paid case reopens.';

-- -----------------------------------------------------------------------------
-- A firm's delete is refused once any payment is recorded: paid_at, the check
-- deposit marker, offline money kept from a reopen, or a succeeded online
-- payment row. Replaces the version in 20261203_invoice_installments.sql; the
-- trigger keeps pointing at it.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.keep_paid_slot_booking_on_case_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  caller text := current_setting('role');
  paid timestamptz;
  deposit_paid timestamptz;
  offline_paid integer;
  has_payment boolean;
BEGIN
  IF caller NOT IN ('authenticated', 'anon') THEN
    RETURN OLD;
  END IF;
  IF caller = 'authenticated' THEN
    IF public.caller_is_admin() THEN
      RETURN OLD;
    END IF;
  END IF;
  -- Locked, so an admin marking it paid can't slip in between this check and
  -- the cascade that deletes it: their update waits, then finds it gone.
  SELECT b.paid_at, b.deposit_paid_at, b.offline_paid_cents INTO paid, deposit_paid, offline_paid
    FROM public.requestee_slot_bookings b
   WHERE b.case_id = OLD.id
     FOR SHARE;
  SELECT EXISTS (
    SELECT 1 FROM public.invoice_payments p
     WHERE p.case_id = OLD.id AND p.status = 'succeeded'
  ) INTO has_payment;
  IF paid IS NOT NULL OR deposit_paid IS NOT NULL OR offline_paid IS NOT NULL OR has_payment THEN
    RAISE EXCEPTION 'This case has a payment recorded, so only staff can delete it.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.keep_paid_slot_booking_on_case_delete() FROM PUBLIC, anon, authenticated;

COMMIT;

SELECT column_name, data_type
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND table_name = 'requestee_slot_bookings'
   AND column_name = 'offline_paid_cents';