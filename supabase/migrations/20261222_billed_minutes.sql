-- =============================================================================
-- BILLED TIME: bill a focus group for how long it actually ran
--
-- A case is priced per hour for the hours its firm asked for. A focus group can
-- run over that, and until now the extra time could not be charged. Staff now
-- record how long it ran on the admin case page; the invoice follows, to the
-- minute, and never for less than one hour.
--
--   cases.billed_minutes
--                        how long the focus group ran, in minutes, as staff
--                        recorded it. NULL (every existing case) bills the
--                        hours requested, exactly as before.
--
--   protect_case_billed_minutes()
--                        only staff may set it: it is the price. Server code
--                        (service role) and admins pass; a firm's own login is
--                        refused, on insert and on update.
--
--   requestee_slot_bookings.offline_paid_at / offline_paid_by
--                        when a paid case's price changes, the money an admin
--                        had marked paid (a check) is kept as offline_paid_cents
--                        (20261210). These keep when it was marked paid and by
--                        whom, which reopening used to erase.
--
-- Run this BEFORE deploying the app change (the app reads these columns). Safe
-- to re-run. Run in Supabase SQL Editor; the query at the end shows the result.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.requestee_slot_bookings') IS NULL THEN
    RAISE EXCEPTION 'Run 20261016_requestee_slot_bookings.sql first; nothing changed';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'requestee_slot_bookings' AND column_name = 'offline_paid_cents'
  ) THEN
    RAISE EXCEPTION 'Run 20261210_reopen_paid_invoice.sql first; nothing changed';
  END IF;
  IF to_regprocedure('public.caller_is_admin()') IS NULL THEN
    RAISE EXCEPTION 'Run 20261005_protect_case_admin_fields.sql first; nothing changed';
  END IF;
END $$;

ALTER TABLE public.cases ADD COLUMN IF NOT EXISTS billed_minutes integer;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cases_billed_minutes_range') THEN
    ALTER TABLE public.cases
      ADD CONSTRAINT cases_billed_minutes_range CHECK (billed_minutes IS NULL OR billed_minutes BETWEEN 1 AND 1440);
  END IF;
END $$;

COMMENT ON COLUMN public.cases.billed_minutes IS
  'How long the focus group ran, in minutes, recorded by staff. NULL bills the hours requested. Billed to the minute, never under 60.';

CREATE OR REPLACE FUNCTION public.protect_case_billed_minutes()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN RETURN NEW; END IF;
  IF current_user = 'authenticated' THEN IF public.caller_is_admin() THEN RETURN NEW; END IF; END IF;
  IF TG_OP = 'INSERT' AND NEW.billed_minutes IS NOT NULL THEN
    RAISE EXCEPTION 'Only staff can set the time a case is billed for.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.billed_minutes IS DISTINCT FROM OLD.billed_minutes THEN
    RAISE EXCEPTION 'Only staff can set the time a case is billed for.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cases_protect_billed_minutes ON public.cases;
CREATE TRIGGER cases_protect_billed_minutes
  BEFORE INSERT OR UPDATE ON public.cases
  FOR EACH ROW EXECUTE FUNCTION public.protect_case_billed_minutes();

ALTER TABLE public.requestee_slot_bookings ADD COLUMN IF NOT EXISTS offline_paid_at timestamptz;
ALTER TABLE public.requestee_slot_bookings ADD COLUMN IF NOT EXISTS offline_paid_by uuid;

COMMENT ON COLUMN public.requestee_slot_bookings.offline_paid_at IS
  'When the money in offline_paid_cents was marked paid, kept when the paid case''s price changed.';
COMMENT ON COLUMN public.requestee_slot_bookings.offline_paid_by IS
  'The admin who marked the money in offline_paid_cents paid.';

COMMIT;

SELECT table_name, column_name, data_type
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND ((table_name = 'cases' AND column_name = 'billed_minutes')
     OR (table_name = 'requestee_slot_bookings' AND column_name IN ('offline_paid_at', 'offline_paid_by')))
 ORDER BY table_name, column_name;
