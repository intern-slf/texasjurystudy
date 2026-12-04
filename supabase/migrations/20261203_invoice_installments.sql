-- =============================================================================
-- INVOICE INSTALLMENTS: 30% at approval, 70% on the focus-group day
--
-- Once an admin approves a case, its firm pays a 30% deposit, or the whole
-- invoice if it chooses. The remaining 70% is due on the day of its focus
-- group. A deposit is a payment against the invoice; it does not mark the
-- booking paid (paid_at stays the fully-paid marker).
--
--   cases.payment_plan   the firm's choice: 'deposit' (30% at approval, 70%
--                        on the focus-group day) or 'full' (the whole invoice
--                        at approval). Existing cases were billed under the
--                        old one-payment flow, so they're set to 'scheduled':
--                        the whole invoice on the focus-group day. Firms may
--                        only choose 'deposit' or 'full'; 'scheduled' is
--                        staff-only, enforced by a trigger below.
--
--   invoice_payments.payment_type
--                        deposit: the 30%; balance: what's left; full: the
--                        whole invoice. Existing rows were whole-invoice
--                        payments, so they become 'full'.
--
--   requestee_slot_bookings.deposit_paid_at
--                        a deposit paid by check, recorded by an admin. Stripe
--                        deposits live in invoice_payments; this marker lets
--                        the admin calendar show a check deposit too, and the
--                        promo-code lock refuses changes once it is set.
--
-- lock_case_discount() now refuses promo changes once ANY money has arrived:
-- paid_at, deposit_paid_at, or a succeeded invoice_payments row. Without that,
-- a firm could pay a deposit and then change the invoice underneath it.
--
-- Run this BEFORE deploying the app change. Safe to re-run. Run in Supabase SQL
-- Editor; the query at the end shows the result.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.invoice_payments') IS NULL THEN
    RAISE EXCEPTION 'Run 20261119_invoice_payments.sql first; nothing changed';
  END IF;
  IF to_regclass('public.cases') IS NULL THEN
    RAISE EXCEPTION 'public.cases is missing; nothing changed';
  END IF;
  IF to_regclass('public.requestee_slot_bookings') IS NULL THEN
    RAISE EXCEPTION 'Run 20261016_requestee_slot_bookings.sql first; nothing changed';
  END IF;
END $$;

ALTER TABLE public.invoice_payments ADD COLUMN IF NOT EXISTS payment_type text;
UPDATE public.invoice_payments SET payment_type = 'full' WHERE payment_type IS NULL;
ALTER TABLE public.invoice_payments ALTER COLUMN payment_type SET DEFAULT 'full';
ALTER TABLE public.invoice_payments ALTER COLUMN payment_type SET NOT NULL;

ALTER TABLE public.invoice_payments DROP CONSTRAINT IF EXISTS invoice_payments_payment_type_check;
ALTER TABLE public.invoice_payments
  ADD CONSTRAINT invoice_payments_payment_type_check
  CHECK (payment_type IN ('deposit', 'balance', 'full'));

ALTER TABLE public.cases ADD COLUMN IF NOT EXISTS payment_plan text;
UPDATE public.cases SET payment_plan = 'scheduled' WHERE payment_plan IS NULL;
ALTER TABLE public.cases ALTER COLUMN payment_plan SET DEFAULT 'deposit';
ALTER TABLE public.cases ALTER COLUMN payment_plan SET NOT NULL;

ALTER TABLE public.cases DROP CONSTRAINT IF EXISTS cases_payment_plan_check;
ALTER TABLE public.cases
  ADD CONSTRAINT cases_payment_plan_check
  CHECK (payment_plan IN ('deposit', 'full', 'scheduled'));

ALTER TABLE public.requestee_slot_bookings ADD COLUMN IF NOT EXISTS deposit_paid_at timestamptz;
ALTER TABLE public.requestee_slot_bookings ADD COLUMN IF NOT EXISTS deposit_paid_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;
-- Null for a check deposit, which is real money in every Stripe mode; the Stripe mode for an online one.
ALTER TABLE public.requestee_slot_bookings ADD COLUMN IF NOT EXISTS deposit_livemode boolean;

ALTER TABLE public.requestee_slot_bookings
  DROP CONSTRAINT IF EXISTS requestee_slot_bookings_deposit_paid_by_needs_paid_at;
ALTER TABLE public.requestee_slot_bookings
  ADD CONSTRAINT requestee_slot_bookings_deposit_paid_by_needs_paid_at
  CHECK (deposit_paid_by IS NULL OR deposit_paid_at IS NOT NULL);

-- -----------------------------------------------------------------------------
-- A discount is only editable while no money has arrived. Lock the booking row
-- as before, and also look at the payment rows: a succeeded deposit freezes
-- the invoice just as a full payment does.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lock_case_discount(p_case_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  paid timestamptz;
  deposit_paid timestamptz;
  has_payment boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('case_discount:' || p_case_id::text, 0));
  SELECT b.paid_at, b.deposit_paid_at INTO paid, deposit_paid
    FROM public.requestee_slot_bookings b WHERE b.case_id = p_case_id FOR SHARE;
  IF paid IS NOT NULL OR deposit_paid IS NOT NULL THEN
    RETURN true;
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM public.invoice_payments p
     WHERE p.case_id = p_case_id AND p.status = 'succeeded'
  ) INTO has_payment;
  RETURN has_payment;
END;
$$;

-- -----------------------------------------------------------------------------
-- Only staff may put a case on the legacy 'scheduled' plan. A firm picking its
-- payment plan may only choose 'deposit' or 'full'; without this, it could
-- insert or update a case to 'scheduled' and skip the deposit. Existing
-- 'scheduled' cases keep working: an unchanged value passes, so a firm can
-- still edit other columns. After approval, protect_case_admin_fields locks
-- the column anyway.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.protect_case_payment_plan()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN RETURN NEW; END IF;
  IF current_user = 'authenticated' THEN IF public.caller_is_admin() THEN RETURN NEW; END IF; END IF;
  IF TG_OP = 'INSERT'
     OR (TG_OP = 'UPDATE' AND NEW.payment_plan IS DISTINCT FROM OLD.payment_plan) THEN
    IF NEW.payment_plan NOT IN ('deposit', 'full') THEN
      RAISE EXCEPTION 'Only staff can set payment_plan to %.', NEW.payment_plan;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cases_protect_payment_plan ON public.cases;
CREATE TRIGGER cases_protect_payment_plan
  BEFORE INSERT OR UPDATE ON public.cases
  FOR EACH ROW EXECUTE FUNCTION public.protect_case_payment_plan();

COMMIT;

SELECT payment_plan, count(*)
  FROM public.cases
 GROUP BY payment_plan
 ORDER BY payment_plan;

-- -----------------------------------------------------------------------------
-- A check deposit lives only on the booking (deposit_paid_at), so the paid-case
-- guard must see it too. This replaces the version in
-- 20261016_requestee_slot_bookings.sql; the trigger keeps pointing at it.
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
  SELECT b.paid_at, b.deposit_paid_at INTO paid, deposit_paid
    FROM public.requestee_slot_bookings b
   WHERE b.case_id = OLD.id
     FOR SHARE;
  IF paid IS NOT NULL OR deposit_paid IS NOT NULL THEN
    RAISE EXCEPTION 'This case has a payment recorded, so only staff can delete it.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.keep_paid_slot_booking_on_case_delete() FROM PUBLIC, anon, authenticated;
