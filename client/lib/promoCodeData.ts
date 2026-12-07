import { invoiceTotalWithDiscount } from "@/lib/invoiceData";
import { SUPPORT_EMAIL } from "@/lib/legal-constants";
import { supabaseAdmin } from "@/lib/supabase/admin";

export type PromoCheck = {
  /** check_promo_code's outcome: ok, not_found, inactive, ... */
  outcome: string;
  /** The percentage the code would take off, when the outcome is ok. */
  percentOff: number | null;
};

/**
 * check_promo_code (20261027_promo_codes.sql) with the service role, the same
 * call the new-case form's "check code" makes. `caseId` is passed when there is
 * a case, so the case's own use doesn't count against the code's limit: applying
 * the code it already holds is a replacement, not a new use. Null when the call
 * fails.
 */
export async function checkPromoForFirm(
  code: string,
  firmId: string,
  caseId?: string
): Promise<PromoCheck | null> {
  const args: Record<string, unknown> = { p_code: code, p_firm_id: firmId };
  if (caseId) args.p_case_id = caseId;
  const { data, error } = await supabaseAdmin.rpc("check_promo_code", args).maybeSingle();
  if (error) {
    console.error("[promo code] check failed:", error);
    return null;
  }
  const result = data as { outcome: string; percent_off: number | null } | null;
  return { outcome: result?.outcome ?? "", percentOff: result?.percent_off ?? null };
}

/**
 * True when `percentOff` would take the case's invoice below the money already
 * received, so the code may not be applied. No payment, or no such case, is
 * never below. Throws when the invoice can't be read.
 */
export async function discountGoesBelowPaid(caseId: string, percentOff: number): Promise<boolean> {
  const totals = await invoiceTotalWithDiscount(caseId, percentOff);
  if (!totals) return false;
  return totals.paidCents > 0 && totals.totalCents < totals.paidCents;
}

/** A code may follow a deposit, but never take the invoice below what has arrived. */
export const BELOW_PAID_MESSAGE = `That code would bring this invoice below what has already been paid. Questions? Email ${SUPPORT_EMAIL}.`;

/**
 * Refusal when a code would take an invoice with money in below what was
 * received, else null. A failure to read the invoice is a refusal: better to
 * stop than to apply blind.
 */
export async function belowPaidFloor(caseId: string, percentOff: number | null): Promise<string | null> {
  if (percentOff === null) return null;
  try {
    return (await discountGoesBelowPaid(caseId, percentOff)) ? BELOW_PAID_MESSAGE : null;
  } catch (err) {
    console.error("[promo code] couldn't check the invoice total:", err);
    return "Couldn't change the discount right now. Try again in a minute.";
  }
}