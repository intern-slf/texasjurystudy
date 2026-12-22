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
import { depositCentsFor, summarizePayments } from "@/lib/paymentSchedule";
import { emailWrapper, escHtml, sendEmail } from "@/lib/mail";
import { SUPPORT_EMAIL } from "@/lib/legal-constants";
import { formatCents } from "@/lib/receipt-pricing";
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

const appUrl = () => (process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000").replace(/\/$/, "");

export type InvoiceData = {
  /** Null while the case isn't billed yet: not approved, and no time held. */
  invoice: InvoiceView | null;
  /** Who may see it besides an admin: the case's creator and its requestee. */
  ownerIds: string[];
  /** This sync reopened a paid invoice because its price went up (20261210). */
  reopened?: boolean;
  /** This sync left the invoice paid with this much received beyond its new total: staff refund it by hand. */
  refundDueCents?: number;
};

type CaseRow = InvoiceCase & {
  user_id: string;
  requestee_id: string | null;
  session_cases: CaseSessionRow[] | null;
};

const CASE_COLUMNS =
  "id, title, filters, hours_requested, billed_minutes, delivery_mode, admin_status, deleted_at, approved_at, payment_plan, firm_presents, user_id, requestee_id, " +
  "session_cases (start_time, end_time, sessions (session_date))";

const INVOICE_COLUMNS =
  "id, invoice_number, case_id, issued_at, billed_to_name, billed_to_email, case_title, delivery_mode, lines, " +
  "total_cents, revised_at, voided_at";

type PaymentRowForInvoice = Pick<PaymentLedgerRow, "amount_cents" | "status" | "payment_type"> &
  Pick<InvoicePaymentRow, "id" | "livemode" | "succeeded_at" | "method_type" | "method_brand" | "method_last4">;

type InvoiceInputs = {
  theCase: CaseRow;
  firmId: string;
  booking: (SlotBookingRow & { slot: TimeSlot | null }) | null;
  slot: TimeSlot | null;
  sessionTime: CaseSessionTime | null;
  content: ReturnType<typeof invoiceContent>;
  payments: PaymentRowForInvoice[];
  /** Online money received in either Stripe mode, for telling offline money apart from it. */
  onlineCentsAnyMode: number;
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
      .select("id, amount_cents, status, payment_type, livemode, succeeded_at, method_type, method_brand, method_last4")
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

  const allRows = (paymentRows ?? []) as PaymentRowForInvoice[];
  const payments = sameModeRows(allRows);
  const onlineCentsAnyMode = allRows
    .filter((p) => p.status === "succeeded")
    .reduce((sum, p) => sum + p.amount_cents, 0);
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
    onlineCentsAnyMode,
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
 * What a paid invoice's money came to offline (a check an admin marked paid),
 * worked out before its total changes: the part of what it says that no online
 * payment and no recorded check deposit explains. Online money counts in
 * either Stripe mode, so a preview on the sandbox never mistakes a live card
 * payment for a check (nor production a sandbox one). Never less than what is
 * already kept.
 */
function offlineCentsOf(
  record: InvoiceRecord,
  booking: NonNullable<InvoiceInputs["booking"]>,
  onlineCentsAnyMode: number
): number {
  const checkDepositCents =
    booking.deposit_paid_by != null && booking.deposit_paid_at
      ? (booking.deposit_cents ?? depositCentsFor(record.total_cents))
      : 0;
  return Math.max(0, record.total_cents - onlineCentsAnyMode - checkDepositCents, booking.offline_paid_cents ?? 0);
}

/**
 * Keeps a paid case's offline money on its booking, with when and by whom it
 * was marked paid, so the record of a check survives the invoice changing.
 * `clearPaid` also takes the paid mark off (a reopen). Only while the booking
 * still carries the paid mark that was read. Throws when a write fails.
 */
async function keepOfflineMoney(
  caseId: string,
  booking: NonNullable<InvoiceInputs["booking"]>,
  offlineCents: number,
  nowIso: string,
  clearPaid: boolean
): Promise<{ offline_paid_cents: number | null; offline_paid_at: string | null }> {
  const kept = booking.offline_paid_cents ?? 0;
  const changes: Record<string, unknown> = { updated_at: nowIso };
  let offlinePaidAt = booking.offline_paid_at ?? null;
  if (offlineCents > kept) {
    // paid_by isn't in the booking read; it is who marked this money received.
    const { data: mark, error: markError } = await supabaseAdmin
      .from("requestee_slot_bookings")
      .select("paid_by")
      .eq("case_id", caseId)
      .maybeSingle();
    if (markError) throw new Error(`Couldn't read who marked the case paid: ${markError.message}`);
    offlinePaidAt = booking.paid_at;
    changes.offline_paid_cents = offlineCents;
    changes.offline_paid_at = offlinePaidAt;
    changes.offline_paid_by = (mark?.paid_by as string | null) ?? null;
  }
  if (clearPaid) {
    changes.paid_at = null;
    changes.paid_by = null;
  }
  const { error } = await supabaseAdmin
    .from("requestee_slot_bookings")
    .update(changes)
    .eq("case_id", caseId)
    .eq("paid_at", booking.paid_at);
  if (error) throw new Error(`Couldn't update the paid booking: ${error.message}`);
  return { offline_paid_cents: offlineCents > 0 ? offlineCents : null, offline_paid_at: offlinePaidAt };
}

/** Marks an unpaid case paid because money already received covers it. Throws when a write fails. */
async function markPaidByMoneyReceived(caseId: string, nowIso: string): Promise<void> {
  const paidMark = { paid_at: nowIso, paid_by: null, updated_at: nowIso };
  const { data, error } = await supabaseAdmin
    .from("requestee_slot_bookings")
    .update(paidMark)
    .eq("case_id", caseId)
    .is("paid_at", null)
    .select("case_id");
  if (error) throw new Error(`Couldn't mark the case paid: ${error.message}`);
  if (data?.length) return;
  // No booking at all (the money is an online payment on a case that never held
  // a time): a slot-less row, as an online payment makes. One that exists is paid.
  const { error: insertError } = await supabaseAdmin
    .from("requestee_slot_bookings")
    .insert({ case_id: caseId, ...paidMark });
  if (insertError && insertError.code !== "23505") {
    throw new Error(`Couldn't mark the case paid: ${insertError.message}`);
  }
}

/** Tells info@ a paid case reopened, or that a refund is owed. Only logs a failure. */
async function notifyPriceChangeQuietly(
  invoice: InvoiceView,
  caseId: string,
  change: { reopened: boolean; refundDueCents: number }
): Promise<void> {
  if (!change.reopened && change.refundDueCents <= 0) return;
  try {
    const title = escHtml(invoice.caseTitle);
    const link = `<p style="margin:0;font-size:14px;"><a href="${appUrl()}/invoice/${encodeURIComponent(caseId)}" style="color:#1e3a8a;">Open the invoice</a></p>`;
    const [subject, heading, text] = change.reopened
      ? [
          `Paid case reopened: ${invoice.caseTitle}`,
          "Paid case reopened",
          `The price of <strong>${title}</strong> went up after it was paid in full (its filters changed, or its focus group ran longer than was billed). Invoice ${escHtml(
            invoice.number
          )} is now ${formatCents(invoice.totalCents)}, and the remaining <strong>${formatCents(
            invoice.remainingCents
          )}</strong> is due.`,
        ]
      : [
          `Refund due: ${formatCents(change.refundDueCents)} for ${invoice.caseTitle}`,
          "A refund is due",
          `The price of <strong>${title}</strong> came down after money was received (its filters changed, or its focus group ran shorter than was billed). Invoice ${escHtml(
            invoice.number
          )} is now ${formatCents(invoice.totalCents)} and ${formatCents(
            invoice.paidCents
          )} has been received, so <strong>${formatCents(
            change.refundDueCents
          )}</strong> is owed back to ${escHtml(invoice.billedTo.name)}. Nothing is refunded automatically: issue it in Stripe (or by check) and let the firm know.`,
        ];
    await sendEmail({
      to: SUPPORT_EMAIL,
      subject,
      html: emailWrapper(`
        <h2 style="margin:0 0 8px;font-size:20px;font-weight:700;color:#1e3a8a;">${heading}</h2>
        <p style="margin:0 0 16px;font-size:15px;color:#475569;">${text}</p>
        ${link}
      `),
    });
  } catch (err) {
    console.error("[syncInvoice] couldn't email the price change:", err);
  }
}

/**
 * Brings the case's invoice up to date (issues, revises, reopens, settles or
 * voids it, as planInvoice says) and returns it with where payment stands. Null
 * when there is no such case. Throws when a read or write fails.
 *
 * `allowReopen` marks a sync that follows a deliberate price change (the firm
 * saving filters, staff recording the time a focus group ran): only then does a
 * paid invoice move. info@ is told when one reopens, and when a refund is owed.
 */
export async function syncInvoice(
  caseId: string,
  nowMs: number = Date.now(),
  { allowReopen = false }: { allowReopen?: boolean } = {}
): Promise<InvoiceData | null> {
  const inputs = await loadInvoiceInputs(caseId);
  if (!inputs) return null;
  const { theCase, firmId, booking, slot, sessionTime, content, payments, onlineCentsAnyMode, paidCents } = inputs;

  let record = inputs.stored;
  const nowIso = new Date(nowMs).toISOString();
  const approved = theCase.admin_status === "approved" || theCase.admin_status === "submitted";
  let reopened = false;
  let refundDueCents = 0;
  // The booking the returned view reads: a reopen or a settle changes its paid
  // mark and the offline money kept on it, so it is no longer the one read.
  let viewBooking: Parameters<typeof invoiceView>[0]["booking"] = booking;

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
      // The stored invoice says what was paid in full. Keep the part of it that
      // was paid offline as a credit, then take the paid mark off.
      const offline = offlineCentsOf(record!, booking!, onlineCentsAnyMode);
      const kept = await keepOfflineMoney(caseId, booking!, offline, nowIso, true);
      viewBooking = { ...booking!, paid_at: null, ...kept };
      record = await updateInvoice(record!.id, { ...content, revised_at: nowIso, voided_at: null });
      reopened = true;
      break;
    }
    case "settle": {
      if (booking?.paid_at) {
        // Paid, and the new price is still covered. The invoice is about to stop
        // saying what was received, so keep the offline part on the booking.
        const offline = offlineCentsOf(record!, booking, onlineCentsAnyMode);
        const kept = await keepOfflineMoney(caseId, booking, offline, nowIso, false);
        viewBooking = { ...booking, ...kept };
        refundDueCents = Math.max(record!.total_cents, paidCents) - content.total_cents;
      } else {
        // Unpaid, and what has come in covers the new price: it is paid.
        await markPaidByMoneyReceived(caseId, nowIso);
        viewBooking = { held_since: null, ...(booking ?? {}), paid_at: nowIso };
        refundDueCents = paidCents - content.total_cents;
      }
      record = await updateInvoice(record!.id, { ...content, revised_at: nowIso, voided_at: null });
      break;
    }
    case "void":
      record = await updateInvoice(record!.id, { voided_at: nowIso });
      break;
  }

  const invoice = record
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
    : null;
  if (invoice) await notifyPriceChangeQuietly(invoice, caseId, { reopened, refundDueCents });

  return {
    invoice,
    ownerIds: [theCase.user_id, theCase.requestee_id].filter((id): id is string => !!id),
    ...(reopened ? { reopened: true } : {}),
    ...(refundDueCents > 0 ? { refundDueCents } : {}),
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
