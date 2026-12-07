-- =============================================================================
-- PROMO AFTER DEPOSIT: a discount can change until the case is paid in full
--
-- 20261203_invoice_installments.sql made lock_case_discount() refuse any promo
-- change once ANY money had arrived: paid_at, deposit_paid_at, or a succeeded
-- invoice_payments row. But a deposit is only part of the invoice. The invoice
-- now follows price changes after a deposit and credits what was paid
-- (planInvoice/summarizePayments), so a code may be applied, replaced or
-- removed after a deposit, as long as it never takes the invoice total below
-- the money already received. The app checks that floor before it calls the
-- apply function; this function keeps only the paid-in-full lock (paid_at).
--
--   lock_case_discount(p_case_id)
--                        same signature, advisory lock and FOR SHARE read of
--                        the booking as before, but true only once the
--                        booking's paid_at is set. deposit_paid_at and
--                        invoice_payments no longer block a promo.
--
-- Run this BEFORE deploying the app change. Safe to re-run. Run in the
-- Supabase SQL Editor; the query at the end shows the function.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.requestee_slot_bookings') IS NULL THEN
    RAISE EXCEPTION 'Run 20261016_requestee_slot_bookings.sql first; nothing changed';
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- Only a case paid in full locks its discount. A deposit leaves it editable:
-- the invoice is revised to the new total and still credits the deposit.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lock_case_discount(p_case_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  paid timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('case_discount:' || p_case_id::text, 0));
  SELECT b.paid_at INTO paid
    FROM public.requestee_slot_bookings b WHERE b.case_id = p_case_id FOR SHARE;
  RETURN paid IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.lock_case_discount(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lock_case_discount(uuid) TO service_role;

COMMIT;

SELECT p.proname AS function_name,
       pg_get_function_identity_arguments(p.oid) AS arguments,
       l.lanname AS language,
       p.proconfig AS settings
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_language l ON l.oid = p.prolang
 WHERE n.nspname = 'public'
   AND p.proname = 'lock_case_discount';