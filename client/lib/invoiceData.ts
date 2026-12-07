import { supabaseAdmin } from "@/lib/supabase/admin";
import { getBookingsForCases } from "@/lib/slotBookingData";
import { getCaseDiscount } from "@/lib/caseDiscountData";
import { caseSessionTime, type CaseSessionRow, type CaseSessionTime } from "@/lib/case/caseSessionTime";
import {
  invoiceContent,
  invoiceView,
  issuedAtFor,
  planInvoice,
  type InvoiceCase,
  type InvoiceRecord,
  type InvoiceView,
} from "@/lib/invoice";
import type { PaymentLedgerRow } from "@/lib/paymentSchedule";
import { summarizePayments } from "@/lib/paymentSchedule";
import { depositMarkerCounts, sameModeRows, type InvoicePaymentRow } from "@/lib/invoicePayment";
import { presenterDiscountFor } from "@/lib/presenterDiscountServer";
import type { SlotBookingRow } from "@/lib/slotBooking";
import type { TimeSlot } from "@/lib/requesteeTimeSlots";

/**
 * Keeps a case's invoice in public.invoices (20261023_invoices.sql) and reads
 * it, with the service role. Not a server action, so nothing here can be called
 * from a browser. The service role sees every firm's cases, so the caller
 * checks first that the reader is an admin or owns the case (`ownerIds`).
 */

export type InvoiceData = {
  /** Null while the case isn't billed yet: not approved, and no time held. */
  invoice: InvoiceView | null;
  /** Who may see it besides an admin: the case's creator and its requestee. */
  ownerIds: string[];
  /** This sync reopened a paid invoice because its price went up (20261210). */
  reopened?: boolean;
};

type CaseRow = InvoiceCase & {
  user_id: string;
  requestee_id: string | null;
  session_cases: CaseSessionRow[] | null;
};

const CASE_COLUMNS =
  "id, title, filters, hours_requested, delivery_mode, admin_status, deleted_at, approved_at, payment_plan, firm_presents, user_id, requestee_id, " +
  "session_cases (start_time, end_time, sessions (session_date))";

const INVOICE_COLUMNS =
  "id, invoice_number, case_id, issued_at, billed_to_name, billed_to_email, case_title, delivery_mode, lines, " +
  "total_cents, revised_at, voided_at";

type PaymentRowForInvoice = Pick<PaymentLedgerRow, "amount_cents" | "status" | "payment_type"> &
  Pick<InvoicePaymentRow, "livemode">;

type InvoiceInputs = {
  theCase: CaseRow;
  firmId: string;
  booking: (SlotBookingRow & { slot: TimeSlot | null }) | null;
  slot: TimeSlot | null;
  sessionTime: CaseSessionTime | null;
  content: ReturnType<typeof invoiceContent>;
  payments: PaymentRowForInvoice[];
  paidCents: number;
  stored: InvoiceRecord | null;
};

/**
 * Everything syncInvoice and invoiceTotalWithDiscount build an invoice from,
 * read the same way. `discountPercent` undefined means the discount kept on the
 * case; a number or null is what a would-be code would make it. Null when there
 * is no such case. Writes nothing; throws when a read fails.
 */
async function loadInvoiceInputs(
  caseId: string,
  discountPercent?: number | null
): Promise<InvoiceInputs | null> {
  const { data, error } = await supabaseAdmin.from("cases").select(CASE_COLUMNS).eq("id", caseId).maybeSingle();
  if (error) throw new Error(`Couldn't read the case: ${error.message}`);
  if (!data) return null;
  const theCase = data as unknown as CaseRow;

  // The firm the case belongs to: requestee_id when set, else the creator.
  const firmId = theCase.requestee_id || theCase.user_id;
  // A discount that can't be read throws, rather than revising the invoice without it.
  const [bookings, discount, { data: agreement }, { data: role }, { data: stored, error: invoiceError }, { data: paymentRows, error: paymentsError }] = await Promise.all([
    getBookingsForCases([caseId]),
    discountPercent === undefined ? getCaseDiscount(caseId) : Promise.resolve(null),
    supabaseAdmin
      .from("confidentiality_agreements_requestee")
      .select("first_name, last_name")
      .eq("user_id", firmId)
      .maybeSingle(),
    supabaseAdmin.from("roles").select("email").eq("user_id", firmId).maybeSingle(),
    supabaseAdmin.from("invoices").select(INVOICE_COLUMNS).eq("case_id", caseId).maybeSingle(),
    // Read here rather than importing invoicePaymentData, which imports this
    // module: the succeeded rows are what the invoice credits as received.
    supabaseAdmin
      .from("invoice_payments")
      .select("amount_cents, status, payment_type, livemode")
      .eq("case_id", caseId),
  ]);
  if (invoiceError) throw new Error(`Couldn't read the invoice: ${invoiceError.message}`);
  if (paymentsError) throw new Error(`Couldn't read the case's payments: ${paymentsError.message}`);

  const booking = bookings.get(caseId) ?? null;
  const slot = booking?.slot ?? null;
  const sessionTime = caseSessionTime(theCase.session_cases);
  const content = invoiceContent({
    theCase,
    slot,
    sessionTime,
    firm: {
      name: agreement ? `${agreement.first_name ?? ""} ${agreement.last_name ?? ""}`.trim() || null : null,
      email: (role?.email as string | null) ?? null,
    },
    discountPercent: discountPercent === undefined ? discount?.percentOff ?? null : discountPercent,
    presenterDiscountPercent: presenterDiscountFor(theCase),
  });

  const payments = sameModeRows((paymentRows ?? []) as PaymentRowForInvoice[]);
  // What has actually arrived, so an invoice can follow a price change without
  // ever being revised below the money already received.
  const paidCents = summarizePayments(
    content.total_cents,
    payments,
    depositMarkerCounts(booking),
    booking?.deposit_cents ?? null,
    booking?.offline_paid_cents ?? null
  ).paidCents;

  return {
    theCase,
    firmId,
    booking,
    slot,
    sessionTime,
    content,
    payments,
    paidCents,
    stored: (stored as InvoiceRecord | null) ?? null,
  };
}

/**
 * The invoice total a code would leave, and the money already received, without
 * writing anything. For the promo actions: a code that would take the invoice
 * below what has been paid is refused. Null when there is no such case.
 */
export async function invoiceTotalWithDiscount(
  caseId: string,
  percentOff: number | null
): Promise<{ totalCents: number; paidCents: number } | null> {
  const inputs = await loadInvoiceInputs(caseId, percentOff);
  if (!inputs) return null;
  return { totalCents: inputs.content.total_cents, paidCents: inputs.paidCents };
}

/**
 * Brings the case's invoice up to date (issues, revises or voids it, as
 * planInvoice says) and returns it with where payment stands. Null when there
 * is no such case. Throws when a read or write fails.
 */
export async function syncInvoice(
  caseId: string,
  nowMs: number = Date.now(),
  { allowReopen = false }: { allowReopen?: boolean } = {}
): Promise<InvoiceData | null> {
  const inputs = await loadInvoiceInputs(caseId);
  if (!inputs) return null;
  const { theCase, firmId, booking, slot, sessionTime, content, payments, paidCents } = inputs;

  let record = inputs.stored;
  const nowIso = new Date(nowMs).toISOString();
  const approved = theCase.admin_status === "approved" || theCase.admin_status === "submitted";
  let reopened = false;
  // The booking the returned view reads: a reopen clears paid_at and keeps the
  // offline money, so it is no longer the one that was read.
  let viewBooking = booking;

  switch (planInvoice({ record, content, theCase, booking, paidCents, allowReopen })) {
    case "issue": {
      const { data: issued, error: issueError } = await supabaseAdmin
        .rpc("issue_invoice", {
          p_case_id: caseId,
          p_firm_id: firmId,
          p_issued_at: issuedAtFor(theCase, booking, nowMs),
          p_billed_to_name: content.billed_to_name,
          p_billed_to_email: content.billed_to_email,
          p_case_title: content.case_title,
          p_delivery_mode: content.delivery_mode,
          p_lines: content.lines,
          p_total_cents: content.total_cents,
        })
        .single();
      if (issueError) throw new Error(`Couldn't issue the invoice: ${issueError.message}`);
      record = issued as InvoiceRecord;
      break;
    }
    // A revision also clears voided_at: a voided invoice is only revised when its case is back.
    case "revise":
      record = await updateInvoice(record!.id, { ...content, revised_at: nowIso, voided_at: null });
      break;
    case "reopen": {
      // paid_at freezes the stored invoice at exactly what was paid in full.
      // What no online payment row or recorded check deposit explains was paid
      // offline (by check); keep it as a credit before clearing paid_at.
      const onlineCents = payments
        .filter((p) => p.status === "succeeded")
        .reduce((sum, p) => sum + p.amount_cents, 0);
      const checkDepositCents =
        booking!.deposit_paid_by != null && booking!.deposit_paid_at ? (booking!.deposit_cents ?? 0) : 0;
      const offline = Math.max(0, record!.total_cents - onlineCents - checkDepositCents);
      const offlinePaidCents = offline > 0 ? offline : booking!.offline_paid_cents ?? null;
      const { error: reopenError } = await supabaseAdmin
        .from("requestee_slot_bookings")
        .update({ paid_at: null, paid_by: null, offline_paid_cents: offlinePaidCents, updated_at: nowIso })
        .eq("case_id", caseId)
        .eq("paid_at", booking!.paid_at);
      if (reopenError) throw new Error(`Couldn't reopen the paid invoice: ${reopenError.message}`);
      viewBooking = { ...booking!, paid_at: null, offline_paid_cents: offlinePaidCents };
      record = await updateInvoice(record!.id, { ...content, revised_at: nowIso, voided_at: null });
      reopened = true;
      break;
    }
    case "void":
      record = await updateInvoice(record!.id, { voided_at: nowIso });
      break;
  }

  return {
    invoice: record
      ? invoiceView({
          record,
          booking: viewBooking,
          slot,
          sessionTime,
          nowMs,
          paymentPlan: theCase.payment_plan ?? "scheduled",
          approved,
          payments,
        })
      : null,
    ownerIds: [theCase.user_id, theCase.requestee_id].filter((id): id is string => !!id),
    ...(reopened ? { reopened: true } : {}),
  };
}

async function updateInvoice(id: string, changes: Partial<InvoiceRecord>): Promise<InvoiceRecord> {
  const { data, error } = await supabaseAdmin.from("invoices").update(changes).eq("id", id).select(INVOICE_COLUMNS).single();
  if (error) throw new Error(`Couldn't update the invoice: ${error.message}`);
  return data as unknown as InvoiceRecord;
}

/**
 * For the actions that bill a case (approving it, holding a time): issues or
 * updates its invoice then, so it's numbered in the order cases are billed. The
 * action has already done its job, so a failure is only logged; the invoice
 * page catches up the next time it's opened.
 */
export async function syncInvoiceQuietly(caseId: string): Promise<InvoiceData | null> {
  try {
    return await syncInvoice(caseId);
  } catch (err) {
    console.error("[syncInvoice] couldn't bring the invoice up to date:", err);
    return null;
  }
}

/**
 * For the firm's dashboard: each case's kept invoice total, so a payment badge
 * can show the 30% deposit without rebuilding the invoice. Throws when the
 * read fails; a caller that only needs the badge can log and carry on.
 */
export async function getInvoiceTotalsForCases(caseIds: string[]): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  if (!caseIds.length) return totals;
  const { data, error } = await supabaseAdmin
    .from("invoices")
    .select("case_id, total_cents")
    .in("case_id", caseIds);
  if (error) throw new Error(`Couldn't read the cases' invoices: ${error.message}`);
  for (const row of (data ?? []) as { case_id: string | null; total_cents: number }[]) {
    if (row.case_id) totals.set(row.case_id, row.total_cents);
  }
  return totals;
}
