-- =============================================================================
-- FIRM PRESENTS: the firm's own attorney presents the case
--
--   cases.firm_presents
--                        the firm's choice on the new-case form: its own
--                        attorney presents the case to the participants, which
--                        may earn the presenter discount. Existing cases keep
--                        the default false, so Texas Jury Study presents.
--
--   protect_case_firm_presents()
--                        a firm may choose while it submits the case, but once
--                        the case exists only staff may change who presents:
--                        otherwise a firm could switch the discount on after
--                        the invoice is issued. An unchanged value passes, so
--                        a firm can still edit other columns. After approval,
--                        protect_case_admin_fields locks the column anyway.
--
-- Run this BEFORE deploying the app change. Safe to re-run. Run in Supabase SQL
-- Editor; the query at the end shows the result.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.cases') IS NULL THEN
    RAISE EXCEPTION 'public.cases is missing; nothing changed';
  END IF;
END $$;

ALTER TABLE public.cases ADD COLUMN IF NOT EXISTS firm_presents boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.cases.firm_presents IS
  'The firm''s own attorney presents the case; may earn the presenter discount.';

-- -----------------------------------------------------------------------------
-- A firm chooses who presents while submitting the case. Afterwards only staff
-- may change it: the choice drives the presenter discount, and a firm must not
-- switch it on under an invoice already issued. An unchanged value passes, so a
-- firm can still edit other columns. After approval,
-- protect_case_admin_fields locks the column anyway.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.protect_case_firm_presents()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN RETURN NEW; END IF;
  IF current_user = 'authenticated' THEN IF public.caller_is_admin() THEN RETURN NEW; END IF; END IF;
  IF TG_OP = 'UPDATE' AND NEW.firm_presents IS DISTINCT FROM OLD.firm_presents THEN
    RAISE EXCEPTION 'Only staff can change whether the firm presents once the case is submitted.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cases_protect_firm_presents ON public.cases;
CREATE TRIGGER cases_protect_firm_presents
  BEFORE INSERT OR UPDATE ON public.cases
  FOR EACH ROW EXECUTE FUNCTION public.protect_case_firm_presents();

COMMIT;

SELECT firm_presents, count(*)
  FROM public.cases
 GROUP BY firm_presents
 ORDER BY firm_presents;