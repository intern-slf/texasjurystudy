import { calculateReceiptPrice, formatCents } from "@/lib/receipt-pricing";
import { formatMinutes } from "@/lib/case/paidTime";
import { firmLabel, formatDeadline, paymentDueAt, type SlotBookingRow } from "@/lib/slotBooking";
import { LEGAL_ENTITY, MAILING_ADDRESS, SUPPORT_EMAIL } from "@/lib/legal-constants";
import {
  SLOT_TIME_ZONE_LABEL,
  formatDateKey,
  formatSlotRange,
  slotDateKey,
  type TimeSlot,
} from "@/lib/requesteeTimeSlots";
import { normalizeDeliveryMode, type DeliveryMode } from "@/lib/case/deliveryMode";
import { OFFLINE_VENUE } from "@/lib/constants/offline-catchment";
import type { CaseSessionTime } from "@/lib/case/caseSessionTime";
import type { CaseFilters } from "@/lib/filter-utils";
import { discountLabel } from "@/lib/promoCode";
import { presenterDiscountLabel } from "@/lib/presenterDiscount";
import {
  summarizePayments,
  type PaymentLedgerRow,
  type PaymentPlan,
} from "@/lib/paymentSchedule";
import { depositMarkerCounts, paymentMethodLabel, sameModeRows, type InvoicePaymentRow } from "@/lib/invoicePayment";

/**
 * The invoice a law firm gets for a case (app/invoice/[caseId]), kept in
 * public.invoices once issued (20261023_invoices.sql). Nothing here touches
 * the database, so lib/invoiceData.ts, the page and the tests share it.
 *
 * Every amount comes from calculateReceiptPrice, the same numbers the firm saw
 * in "Receipt Value" when it created the case, row for row: the base hours at
 * the case's rate, then one row per filter, then the promo discount, if the
 * case has one (lib/promoCode.ts), as a negative amount.
 *
 * An invoice is issued once the case is approved or its firm holds a time. It
 * follows the case while unpaid, so it keeps matching the receipt, and is
 * frozen once paid. If the case is rejected or archived before payment it is
 * voided. Its number and issue date never change.
 *
 * Payment is only asked for once the case is scheduled (a held slot or a
 * session), and is due by the end of that day (paymentDueAt). On the 30/70
 * plan the deposit is due as soon as the case is approved; the balance keeps
 * that focus-group-day deadline.
 */

export type InvoiceCase = {
  id: string;
  title: string;
  filters: CaseFilters | null;
  hours_requested: number | null;
  /** How long the focus group actually ran, once staff record it; null bills the hours asked for (20261222). */
  billed_minutes?: number | null;
  delivery_mode: string | null;
  admin_status: string | null;
  deleted_at: string | null;
  approved_at: string | null;
  /** Missing on old test fixtures and rows before 20261203: the old one-payment flow. */
  payment_plan?: PaymentPlan;
  /** The firm's own attorney presents the case; the discount it earns, when switched on. */
  firm_presents?: boolean | null;
};

export type InvoiceLine = {
  description: string;
  /** Muted lines under the description: when and where. */
  details: string[];
  /** "2 hours × $850.00/hr", as the receipt words it. Null for a flat fee. */
  quantity: string | null;
  /** Negative for the discount. */
  amountCents: number;
};

/** What an invoice says, as kept in public.invoices. */
export type InvoiceContent = {
  case_title: string;
  delivery_mode: DeliveryMode;
  billed_to_name: string | null;
  billed_to_email: string | null;
  lines: InvoiceLine[];
  total_cents: number;
};

/** A row of public.invoices. */
export type InvoiceRecord = InvoiceContent & {
  id: string;
  invoice_number: string;
  case_id: string | null;
  issued_at: string;
  revised_at: string | null;
  voided_at: string | null;
};

export type InvoiceStatus = "paid" | "unpaid" | "overdue" | "void";

export type InvoiceView = {
  number: string;
  caseTitle: string;
  issuedAt: string;
  /** When payment is (or was) due, while unpaid. Null until the case is scheduled: nothing is asked for yet. */
  dueAt: string | null;
  paidAt: string | null;
  status: InvoiceStatus;
  billedTo: { name: string; email: string | null };
  lines: InvoiceLine[];
  totalCents: number;
  /** The case is approved, so a deposit/full payment is due. */
  approved: boolean;
  /** Which payment schedule the firm chose for this case. */
  paymentPlan: PaymentPlan;
  /** 30% of the invoice, due once the case is approved. */
  depositCents: number;
  /** The 70% balance, due on the day of the focus group. */
  balanceCents: number;
  /** Money received so far (succeeded online payments and a check deposit). */
  paidCents: number;
  /** The deposit has been received, online or by check. */
  depositPaid: boolean;
  /** What's left to pay on the invoice. */
  remainingCents: number;
  /** A bank payment clearing, or a payment held for review. */
  underway: "processing" | "review" | null;
  /** Money received beyond the invoice total, after its price fell: staff refund it by hand. 0 otherwise. */
  overpaidCents: number;
  /** Every payment received, oldest first. Each has its own receipt. */
  receipts: PaymentReceipt[];
};

/**
 * A payment received on an invoice, and the receipt for it. Our standard: one
 * invoice per case for the whole amount, every payment listed against it, and
 * a numbered receipt for each.
 */
export type PaymentReceipt = {
  /** The invoice's number and the payment's place on it: "INV-2026-0026-1". */
  number: string;
  /** "30% deposit", "70% balance", "Payment in full". */
  label: string;
  paidAt: string | null;
  /** "Visa ending in 9668"; for money an admin recorded, who recorded it. */
  method: string | null;
  amountCents: number;
  /** What was left to pay on the invoice after this payment. */
  balanceAfterCents: number;
  /** Its invoice_payments row; null for money an admin recorded. */
  paymentId: string | null;
};

type ViewPaymentRow = Pick<PaymentLedgerRow, "amount_cents" | "status" | "payment_type"> & { livemode: boolean } & Partial<
    Pick<InvoicePaymentRow, "id" | "succeeded_at" | "method_type" | "method_brand" | "method_last4">
  >;

type Booking = Pick<SlotBookingRow, "held_since" | "paid_at"> & {
  /** A deposit paid by check, recorded by an admin. */
  deposit_paid_at?: string | null;
  /** Null for a check deposit; the Stripe mode for an online one. */
  deposit_livemode?: boolean | null;
  /** What the recorded deposit was for, so a price change doesn't change it. */
  deposit_cents?: number | null;
  /** Money received offline (by check) beyond a recorded deposit, kept when a paid case reopens (20261210). */
  offline_paid_cents?: number | null;
  /** When that offline money was recorded as received: the Mark paid it came from (20261222). */
  offline_paid_at?: string | null;
};

const DATE_WITH_YEAR: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric", year: "numeric" };

export const INVOICE_STATUS_LABEL: Record<InvoiceStatus, string> = {
  paid: "Paid",
  unpaid: "Unpaid",
  overdue: "Overdue",
  void: "Void",
};

/** What's left to pay: nothing once paid or void. */
export function invoiceBalanceDue(invoice: Pick<InvoiceView, "status" | "remainingCents">): number {
  return invoice.status === "paid" || invoice.status === "void" ? 0 : invoice.remainingCents;
}

/**
 * The figures under the invoice's rows, in the order the page, the PDF and the
 * email all show them: the invoice total, each payment (invoice.receipts), the
 * total paid, then `due`, the highlighted box. That is the balance due, except
 * while a 30% deposit is what's being asked for: then it's the deposit, with
 * the whole balance noted beside it.
 */
export function invoiceSummary(
  invoice: Pick<
    InvoiceView,
    "status" | "approved" | "paymentPlan" | "totalCents" | "depositCents" | "depositPaid" | "paidCents" | "remainingCents" | "receipts"
  >
): { paidCents: number; due: { label: string; amountCents: number; note: string | null } } {
  const paidCents = invoice.receipts.reduce((sum, r) => sum + r.amountCents, 0);
  const balance = invoiceBalanceDue(invoice);
  if (invoice.status === "void") return { paidCents, due: { label: "Balance due (void)", amountCents: 0, note: null } };
  const depositDueNow =
    invoice.status !== "paid" &&
    invoice.paymentPlan === "deposit" &&
    invoice.approved &&
    !invoice.depositPaid &&
    invoice.paidCents === 0;
  return {
    paidCents,
    due: depositDueNow
      ? { label: "30% deposit due now", amountCents: invoice.depositCents, note: `Balance due ${formatCents(balance)}` }
      : { label: "Balance due", amountCents: balance, note: null },
  };
}

/** Every payment received on the invoice, as receipts. The amounts add up to what has been received. */
function paymentReceipts({
  record,
  booking,
  payments,
  depositCents,
  balanceCents,
  paidCents,
}: {
  record: InvoiceRecord;
  booking: Booking | null;
  /** This Stripe mode's rows. */
  payments: ViewPaymentRow[];
  depositCents: number;
  balanceCents: number;
  /** Payment rows and a check deposit, from summarizePayments. */
  paidCents: number;
}): PaymentReceipt[] {
  const total = record.total_cents;
  const received = payments
    .filter((p) => p.status === "succeeded")
    .map((p) => ({
      kind: p.payment_type ?? "full",
      paidAt: p.succeeded_at ?? null,
      method: paymentMethodLabel({
        method_type: p.method_type ?? null,
        method_brand: p.method_brand ?? null,
        method_last4: p.method_last4 ?? null,
      }),
      amountCents: p.amount_cents,
      paymentId: p.id ?? null,
    }));
  const sum = () => received.reduce((cents, r) => cents + r.amountCents, 0);
  // Money with no payment row: a check deposit an admin recorded, then
  // whatever an admin's "Mark paid" covered.
  const byAdmin = { method: `Recorded by ${LEGAL_ENTITY}`, paymentId: null };
  // Offline money kept from a paid case whose price then changed is a payment
  // of its own, not part of the check deposit.
  const offlineCents = Math.max(0, booking?.offline_paid_cents ?? 0);
  const checkDeposit = paidCents - sum() - offlineCents;
  if (checkDeposit > 0) {
    received.push({ ...byAdmin, kind: "deposit", paidAt: booking?.deposit_paid_at ?? null, amountCents: checkDeposit });
  }
  if (offlineCents > 0) {
    received.push({
      ...byAdmin,
      kind: checkDeposit > 0 ? "balance" : "full",
      paidAt: booking?.offline_paid_at ?? null,
      amountCents: offlineCents,
    });
  }
  const markedPaid = booking?.paid_at ? total - sum() : 0;
  if (markedPaid > 0) {
    received.push({
      ...byAdmin,
      kind: markedPaid === total ? "full" : "balance",
      paidAt: booking!.paid_at,
      amountCents: markedPaid,
    });
  }

  const at = (iso: string | null) => (iso ? Date.parse(iso) : Number.MAX_SAFE_INTEGER);
  received.sort((a, b) => at(a.paidAt) - at(b.paidAt));
  let balance = total;
  return received.map(({ kind, ...r }, i) => {
    balance = Math.max(0, balance - r.amountCents);
    const label =
      kind === "deposit"
        ? r.amountCents === depositCents
          ? "30% deposit"
          : "Deposit"
        : kind === "balance"
          ? r.amountCents === balanceCents
            ? "70% balance"
            : "Balance"
          : r.amountCents === total
            ? "Payment in full"
            : "Payment";
    return { ...r, number: `${record.invoice_number}-${i + 1}`, label, balanceAfterCents: balance };
  });
}

/** The line at the foot of the invoice: where payment stands, and who to ask. Shared by the page and the PDF. */
export function invoiceFooterNote(
  invoice: Pick<
    InvoiceView,
    "status" | "dueAt" | "approved" | "paymentPlan" | "depositCents" | "balanceCents" | "depositPaid" | "remainingCents"
  > &
    Partial<Pick<InvoiceView, "overpaidCents">>
): string {
  if (invoice.status === "paid" && (invoice.overpaidCents ?? 0) > 0) {
    return `This invoice has been paid in full — thank you. You paid ${formatCents(
      invoice.overpaidCents!
    )} more than its final total, which ${LEGAL_ENTITY} refunds to you. Questions? Email ${SUPPORT_EMAIL}.`;
  }
  if (invoice.status === "paid") return "This invoice has been paid in full — thank you.";
  if (invoice.status === "void") return `This invoice has been voided — nothing is owed. Questions? Email ${SUPPORT_EMAIL}.`;
  if (invoice.paymentPlan === "deposit") {
    const deposit = formatCents(invoice.depositCents);
    const balance = formatCents(invoice.balanceCents);
    const remaining = formatCents(invoice.remainingCents);
    if (invoice.depositPaid) {
      return invoice.dueAt
        ? `Deposit received. The remaining ${remaining} is due by ${formatDeadline(invoice.dueAt)}. Questions? Email ${SUPPORT_EMAIL}.`
        : `Deposit received. The remaining ${remaining} is due on the day of your focus group. Questions? Email ${SUPPORT_EMAIL}.`;
    }
    if (!invoice.approved) {
      return `Once approved, 30% (${deposit}) is due; the remaining ${balance} is due on the day of your focus group. Questions? Email ${SUPPORT_EMAIL}.`;
    }
    return `Your 30% deposit (${deposit}) is due now; the remaining ${balance} is due on the day of your focus group. Questions? Email ${SUPPORT_EMAIL}.`;
  }
  if (invoice.paymentPlan === "full") {
    return invoice.approved
      ? `Your invoice is ready to pay now. Questions? Email ${SUPPORT_EMAIL}.`
      : `Once your case is approved, your invoice is due. Questions? Email ${SUPPORT_EMAIL}.`;
  }
  if (invoice.status === "overdue" && invoice.dueAt) {
    return `Payment was due ${formatDeadline(invoice.dueAt)}. Questions? Email ${SUPPORT_EMAIL}.`;
  }
  if (invoice.dueAt) return `Payment is due by ${formatDeadline(invoice.dueAt)}. Questions? Email ${SUPPORT_EMAIL}.`;
  if (invoice.status === "unpaid") {
    return `Payment will be due on the day of your focus group, once it's scheduled. Questions? Email ${SUPPORT_EMAIL}.`;
  }
  return `Questions about this invoice? Email ${SUPPORT_EMAIL}.`;
}

/**
 * Who a check is made out to and where to mail it, the street and the city a
 * line each, while payment is asked for. Null once paid or void, before payment
 * is due, or with no MAILING_ADDRESS. Shared by the page, the PDF and the email.
 *
 * On the 30/70 plan a check is for the installment due now: the deposit once
 * the case is approved, then the balance once the focus group has a day.
 * Existing full-plan invoices keep their old rule: once a due date exists.
 */
export function invoiceCheckPayable(
  invoice: Pick<InvoiceView, "status" | "dueAt"> &
    Partial<Pick<InvoiceView, "approved" | "paymentPlan" | "depositPaid">>
): { payee: string; addressLines: string[] } | null {
  if (invoice.status === "paid" || invoice.status === "void" || !MAILING_ADDRESS) return null;
  if (invoice.paymentPlan === "deposit") {
    if (!invoice.approved) return null;
    // A check is for the installment due now: the deposit once approved, then
    // the balance once the focus group has its day.
    if (invoice.depositPaid && !invoice.dueAt) return null;
  } else if (invoice.paymentPlan === "full") {
    if (!invoice.approved) return null;
  } else if (!invoice.dueAt) {
    // The old one-payment flow: a check was only asked for once scheduled.
    return null;
  }
  // "402 Simonton St, Conroe, TX 77301" splits at its first comma.
  const comma = MAILING_ADDRESS.indexOf(", ");
  const addressLines = comma < 0 ? [MAILING_ADDRESS] : [MAILING_ADDRESS.slice(0, comma), MAILING_ADDRESS.slice(comma + 2)];
  return { payee: LEGAL_ENTITY, addressLines };
}

/** Rejected or archived: it can't run, so nothing is owed unless it was already paid. */
export function isCancelled(theCase: Pick<InvoiceCase, "admin_status" | "deleted_at">): boolean {
  return theCase.admin_status === "rejected" || !!theCase.deleted_at;
}

/** Whether the case is billed yet: approved, or its firm holds (or held) a time, and not cancelled. */
export function isInvoiceable(theCase: Pick<InvoiceCase, "admin_status" | "deleted_at">, booking: Booking | null): boolean {
  if (isCancelled(theCase)) return false;
  return theCase.admin_status === "approved" || theCase.admin_status === "submitted" || !!booking?.held_since;
}

/** The date a new invoice carries: when the firm took its time, else when the case was approved, else now. */
export function issuedAtFor(theCase: Pick<InvoiceCase, "approved_at">, booking: Booking | null, nowMs: number): string {
  return booking?.held_since ?? theCase.approved_at ?? new Date(nowMs).toISOString();
}

/** What the invoice for this case says, from the case as it is now. */
export function invoiceContent({
  theCase,
  slot,
  sessionTime,
  firm,
  discountPercent = null,
  presenterDiscountPercent = null,
}: {
  theCase: InvoiceCase;
  slot: Pick<TimeSlot, "starts_at" | "ends_at"> | null;
  sessionTime: Pick<CaseSessionTime, "sessionDate" | "time"> | null;
  firm: { name: string | null; email: string | null };
  /** The case's promo discount (public.case_discounts), or null for none. */
  discountPercent?: number | null;
  /** The presenter discount (lib/presenterDiscountServer.ts), or null for none. */
  presenterDiscountPercent?: number | null;
}): InvoiceContent {
  const breakdown = calculateReceiptPrice(
    theCase.filters,
    theCase.hours_requested,
    theCase.delivery_mode,
    discountPercent,
    presenterDiscountPercent,
    theCase.billed_minutes
  );
  const offline = breakdown.deliveryMode === "offline";

  // The exact time once the case is in a session, else the time the firm holds:
  // "Thu, Oct 29, 2026 · 9:00 AM – 12:00 PM CT". With the year, as an invoice is kept.
  const when = sessionTime
    ? `${formatDateKey(sessionTime.sessionDate, DATE_WITH_YEAR)}${sessionTime.time ? ` · ${sessionTime.time}` : ""}`
    : slot
      ? `${formatDateKey(slotDateKey(slot.starts_at), DATE_WITH_YEAR)} · ${formatSlotRange(slot)} ${SLOT_TIME_ZONE_LABEL}`
      : null;
  const where = offline ? `${OFFLINE_VENUE.name} · ${OFFLINE_VENUE.address}` : null;

  const lines: InvoiceLine[] = [
    {
      description: `${offline ? "In-person" : "Online"} focus group — ${theCase.title}`,
      details: [when, where].filter((d): d is string => !!d),
      // "2 hours × $850.00/hr"; "1 hour 30 minutes × $850.00/hr" once the time
      // billed is what the focus group ran, to the minute.
      quantity: `${
        breakdown.minutes % 60 === 0
          ? `${breakdown.hours} ${breakdown.hours === 1 ? "hour" : "hours"}`
          : formatMinutes(breakdown.minutes)
      } × ${formatCents(breakdown.baseRatePerHourCents)}/hr`,
      amountCents: breakdown.baseCostCents,
    },
    ...breakdown.filterItems.map((item) => ({
      description: `${item.label} filter`,
      details: [],
      quantity: null,
      amountCents: item.costCents,
    })),
  ];
  if (breakdown.presenterDiscountPercent) {
    lines.push({
      description: presenterDiscountLabel(),
      details: [],
      quantity: null,
      amountCents: -breakdown.presenterDiscountCents,
    });
  }
  if (breakdown.discountPercent) {
    lines.push({
      description: discountLabel(breakdown.discountPercent),
      details: [],
      quantity: null,
      amountCents: -breakdown.discountCents,
    });
  }

  return {
    case_title: theCase.title,
    delivery_mode: breakdown.deliveryMode,
    billed_to_name: firm.name,
    billed_to_email: firm.email,
    lines,
    total_cents: breakdown.totalCostCents,
  };
}

/** Same lines, field by field: the database hands jsonb back with its keys in its own order. */
function sameLines(a: InvoiceLine[], b: InvoiceLine[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (line, i) =>
        line.description === b[i].description &&
        (line.quantity ?? null) === (b[i].quantity ?? null) &&
        line.amountCents === b[i].amountCents &&
        (line.details ?? []).join("\n") === (b[i].details ?? []).join("\n")
    )
  );
}

export function sameContent(a: InvoiceContent, b: InvoiceContent): boolean {
  return (
    a.case_title === b.case_title &&
    normalizeDeliveryMode(a.delivery_mode) === normalizeDeliveryMode(b.delivery_mode) &&
    (a.billed_to_name ?? null) === (b.billed_to_name ?? null) &&
    (a.billed_to_email ?? null) === (b.billed_to_email ?? null) &&
    a.total_cents === b.total_cents &&
    sameLines(a.lines, b.lines)
  );
}

/**
 * What to do with a case's invoice now:
 *   issue      none yet, and the case is billed
 *   revise     unpaid, and the case has changed (or it was voided and the case is
 *               back, even after a deposit: payment freezes an invoice only while
 *               it stands)
 *   reopen     paid in full, and the price is now MORE than was received: the
 *               invoice opens again for the difference
 *   settle     the price is now covered by money already received. The invoice
 *               takes the new price and is (or stays) paid; anything received
 *               beyond it is a refund staff make by hand. Unpaid, that is a
 *               price that fell to or below what came in. Paid, it is a price
 *               change that what was received still covers.
 *   void       the case was rejected or archived, and the invoice is not fully paid
 *   none       nothing: no invoice is due yet, it already matches, or it is
 *               paid and this is not a price change
 *
 * A paid invoice only moves (reopen, settle) when `allowReopen` says this sync
 * follows a deliberate price change: the firm saving its filters, or staff
 * recording how long the focus group ran.
 */
export function planInvoice({
  record,
  content,
  theCase,
  booking,
  paidCents = 0,
  allowReopen = false,
}: {
  record: Pick<InvoiceRecord, keyof InvoiceContent | "voided_at"> | null;
  content: InvoiceContent;
  theCase: Pick<InvoiceCase, "admin_status" | "deleted_at">;
  booking: Booking | null;
  /** Money received so far, as the payment rows and the booking record it. */
  paidCents?: number;
  /**
   * Only a deliberate price change may move a paid invoice. Any other sync (a
   * page view) leaves a paid case alone, so a pricing change made since an old
   * case was paid never bills it again.
   */
  allowReopen?: boolean;
}): "issue" | "revise" | "reopen" | "settle" | "void" | "none" {
  if (!record) return isInvoiceable(theCase, booking) ? "issue" : "none";
  if (booking?.paid_at) {
    if (!allowReopen || !isInvoiceable(theCase, booking) || record.voided_at) return "none";
    // What a paid invoice says is what was received, unless its price has
    // already fallen once: then the booking's records say more.
    const received = Math.max(record.total_cents, paidCents);
    if (content.total_cents > received) return "reopen";
    return content.total_cents === record.total_cents ? "none" : "settle";
  }
  if (isCancelled(theCase)) return record.voided_at ? "none" : "void";
  // A voided invoice is revived once the case is billable again, even after a
  // deposit: the deposit was taken on a case that then went away, so the
  // restored invoice has to be re-issued before the balance can be collected.
  if (record.voided_at) return isInvoiceable(theCase, booking) ? "revise" : "none";
  // Money already in covers the price as it is now: nothing is left to ask for.
  if (paidCents > 0 && content.total_cents <= paidCents) return "settle";
  return sameContent(record, content) ? "none" : "revise";
}

/** The invoice as the page shows it: what it says, and where payment stands now. */
export function invoiceView({
  record,
  booking,
  slot,
  sessionTime,
  nowMs,
  paymentPlan = "scheduled",
  approved = true,
  payments = [],
}: {
  record: InvoiceRecord;
  booking: Booking | null;
  slot: Pick<TimeSlot, "starts_at"> | null;
  sessionTime: Pick<CaseSessionTime, "sessionDate"> | null;
  nowMs: number;
  paymentPlan?: PaymentPlan;
  approved?: boolean;
  payments?: ViewPaymentRow[];
}): InvoiceView {
  const paidAt = booking?.paid_at ?? null;
  const due = !paidAt && !record.voided_at ? paymentDueAt({ slot, sessionDate: sessionTime?.sessionDate }) : null;
  // Only rows from this deployment's Stripe mode count: a sandbox payment
  // never pays a live invoice, nor a live one a sandbox's.
  const modeRows = sameModeRows(payments);
  const summary = summarizePayments(
    record.total_cents,
    modeRows,
    depositMarkerCounts(booking),
    booking?.deposit_cents ?? null,
    booking?.offline_paid_cents ?? null
  );

  let status: InvoiceStatus;
  if (paidAt) status = "paid";
  else if (record.voided_at) status = "void";
  else status = due && nowMs >= due.getTime() ? "overdue" : "unpaid";

  return {
    number: record.invoice_number,
    caseTitle: record.case_title,
    issuedAt: record.issued_at,
    dueAt: due ? due.toISOString() : null,
    paidAt,
    status,
    billedTo: { name: firmLabel(record.billed_to_name, record.billed_to_email), email: record.billed_to_email },
    lines: record.lines,
    totalCents: record.total_cents,
    approved,
    paymentPlan,
    depositCents: summary.depositCents,
    balanceCents: summary.balanceCents,
    paidCents: summary.paidCents,
    depositPaid: summary.depositPaid,
    remainingCents: summary.remainingCents,
    underway: summary.underway,
    overpaidCents: record.voided_at ? 0 : Math.max(0, summary.paidCents - record.total_cents),
    receipts: paymentReceipts({
      record,
      booking,
      payments: modeRows,
      depositCents: summary.depositCents,
      balanceCents: summary.balanceCents,
      paidCents: summary.paidCents,
    }),
  };
}
