import type { InvoiceView } from "@/lib/invoice";
import {
  balanceCentsFor,
  depositCentsFor,
  paymentAmountFor,
  summarizePayments,
  type PaymentKind,
  type PaymentSummary,
} from "@/lib/paymentSchedule";
import { deploymentIsLive } from "@/lib/stripe";
import { formatCentralDate } from "@/lib/timezone";

export type { PaymentKind } from "@/lib/paymentSchedule";

export const PAYMENT_KIND_LABEL: Record<PaymentKind, string> = {
  deposit: "30% deposit",
  balance: "Balance",
  full: "Paid in full",
};

/**
 * Paying an invoice online with Stripe Checkout: the rules, with no I/O.
 * The data side is lib/invoicePaymentData.ts, the firm's action
 * lib/actions/requesteeInvoicePayment.ts, and the webhook
 * app/api/stripe/webhook/route.ts.
 */

/** A row of public.invoice_payments (20261119_invoice_payments.sql). */
export type InvoicePaymentStatus = "open" | "processing" | "succeeded" | "failed" | "expired" | "review";

export type InvoicePaymentRow = {
  id: string;
  case_id: string | null;
  invoice_id: string | null;
  stripe_checkout_session_id: string;
  stripe_payment_intent_id: string | null;
  amount_cents: number;
  /** Which part of the invoice this Checkout payment is for (20261203). */
  payment_type: PaymentKind;
  /** Made with a live key; a test (sandbox) payment never counts as a live one (20261121). */
  livemode: boolean;
  status: InvoicePaymentStatus;
  created_at: string;
  succeeded_at: string | null;
  /** What the firm paid with, copied from Stripe's charge (20261120_invoice_payment_method.sql). */
  method_type: string | null;
  /** The card brand ("visa"), or the bank's name. */
  method_brand: string | null;
  method_last4: string | null;
};

/**
 * The payment rows made in this deployment's Stripe mode. A sandbox
 * payment never counts as a live one, nor a live one as a sandbox's.
 */
export function sameModeRows<T extends Pick<InvoicePaymentRow, "livemode">>(rows: T[]): T[] {
  const livemode = deploymentIsLive();
  return rows.filter((p) => p.livemode === livemode);
}

/**
 * Whether a booking's deposit marker counts in this deployment's Stripe mode.
 * A check deposit (livemode null) is real money in every mode; an online one
 * only counts in the mode it was paid in, so a test card on a preview sharing
 * the database never counts as a live deposit.
 */
export function depositMarkerCounts(
  b: { deposit_paid_at?: string | null; deposit_livemode?: boolean | null } | null | undefined
): boolean {
  return !!b?.deposit_paid_at && (b.deposit_livemode == null || b.deposit_livemode === deploymentIsLive());
}

/** What a payment was made with: the three method_ columns. */
export type PaymentMethodInfo = Pick<InvoicePaymentRow, "method_type" | "method_brand" | "method_last4">;

/** Stripe won't charge less than 50 cents. */
export const STRIPE_MIN_CHARGE_CENTS = 50;

/** How long a Checkout session stays open. Short, so a firm can't pay an amount the invoice has since moved on from. */
export const CHECKOUT_TTL_MINUTES = 60;

/** Tags our sessions in the Stripe Dashboard. One fixed label for this flow. */
export const CHECKOUT_INTEGRATION_ID = "tjs_invoice_pay_kqwhrzvm";

/**
 * Whether a firm can pay this invoice online now: it's owed, the case is
 * scheduled (so the invoice has a due date), it's not tiny, and no bank payment
 * for it is already on its way. Returns why not, for the page.
 */
export function onlinePaymentBlock(
  invoice: Pick<InvoiceView, "status" | "totalCents" | "dueAt"> & {
    approved?: boolean;
    paymentPlan?: "deposit" | "full" | "scheduled";
    /** A check deposit, which has no payment row to find below. */
    depositPaid?: boolean;
    /** Succeeded money so far, for a check deposit the rows don't show. */
    paidCents?: number;
  },
  payments: (Pick<InvoicePaymentRow, "status" | "livemode"> &
    Partial<Pick<InvoicePaymentRow, "amount_cents" | "payment_type">>)[],
  kind: PaymentKind = "full"
): "paid" | "void" | "review" | "processing" | "not_scheduled" | "too_small" | "not_due" | null {
  // A sandbox payment says nothing about a live invoice, nor the reverse.
  const rows = sameModeRows(payments);
  if (
    invoice.status === "paid" ||
    rows.some((p) => p.status === "succeeded" && (p.payment_type ?? "full") === "full")
  ) {
    return "paid";
  }
  if (invoice.status === "void") return "void";
  if (rows.some((p) => p.status === "review")) return "review";
  if (rows.some((p) => p.status === "processing")) return "processing";

  const plan = invoice.paymentPlan;
  const approved = invoice.approved ?? true;
  const summary = summarizePayments(
    invoice.totalCents,
    rows.map((p) => ({
      amount_cents: p.amount_cents ?? 0,
      status: p.status,
      payment_type: p.payment_type ?? "full",
    })),
    // The invoice's own flag also covers a check deposit, which has no row.
    !!invoice.depositPaid
  );
  // The invoice's own figure also includes a check deposit, which has no
  // payment row; never double-count the online rows in it.
  const paidCents = Math.max(summary.paidCents, invoice.paidCents ?? 0);
  const depositPaid = !!invoice.depositPaid || summary.depositPaid || paidCents >= summary.depositCents;

  // The deposit is a 30/70-plan installment. The balance only exists once the
  // deposit has been received; legacy one-payment invoices never have one.
  if (kind === "deposit") {
    if (plan && plan !== "deposit") return "not_due";
    if (!approved) return "not_due";
    if (depositPaid) return "paid";
  }
  if (kind === "balance") {
    if (plan && plan !== "deposit") return "not_due";
    if (!invoice.dueAt) return "not_scheduled";
    if (plan === "deposit" && !depositPaid) return "not_due";
    if (summary.fullyPaid) return "paid";
  }
  if (kind === "full") {
    // Paying up front (the full plan, or the "pay in full instead" option on
    // the 30/70 plan) is due once the case is approved. Legacy "scheduled"
    // invoices keep their old rule: the focus-group day.
    if (plan === "scheduled" && !invoice.dueAt) return "not_scheduled";
    if (plan !== "scheduled" && !approved) return "not_due";
  }

  const amount = paymentAmountFor(kind, invoice.totalCents, paidCents);
  if (amount < STRIPE_MIN_CHARGE_CENTS) return "too_small";
  return null;
}

/** The amount a new Checkout session should charge for this invoice and kind. */
export function amountToPay(
  invoice: Pick<InvoiceView, "totalCents">,
  payments: (Pick<InvoicePaymentRow, "status" | "livemode"> & Partial<Pick<InvoicePaymentRow, "amount_cents">>)[],
  kind: PaymentKind
): number {
  const paidCents = sameModeRows(payments)
    .filter((p) => p.status === "succeeded")
    .reduce((sum, p) => sum + (p.amount_cents ?? 0), 0);
  return paymentAmountFor(kind, invoice.totalCents, paidCents);
}

/** The two installment amounts shown on the invoice. */
export function installmentAmounts(totalCents: number): { depositCents: number; balanceCents: number } {
  return { depositCents: depositCentsFor(totalCents), balanceCents: balanceCentsFor(totalCents) };
}

export type { PaymentSummary };

/**
 * What a Checkout webhook event means for our row. Only `paid` marks the case
 * paid: a bank (ACH) payment completes the session while still unpaid, and
 * succeeds or fails days later.
 */
export function checkoutEventOutcome(
  type: string,
  paymentStatus: string | null | undefined
): "paid" | "processing" | "failed" | "expired" | null {
  switch (type) {
    case "checkout.session.completed":
      return paymentStatus === "unpaid" ? "processing" : "paid";
    case "checkout.session.async_payment_succeeded":
      return "paid";
    case "checkout.session.async_payment_failed":
      return "failed";
    case "checkout.session.expired":
      return "expired";
    default:
      return null;
  }
}

/**
 * The statuses a row may move to `next` from. A row only moves forward, so an
 * event Stripe delivers late or twice can't undo a later one: an `expired`
 * that arrives after `succeeded` changes nothing.
 */
export function canMoveTo(next: InvoicePaymentStatus): InvoicePaymentStatus[] {
  switch (next) {
    case "processing":
      return ["open"];
    case "succeeded":
      return ["open", "processing", "failed", "expired"];
    case "failed":
      return ["open", "processing"];
    case "expired":
      return ["open"];
    case "review":
      return ["open", "processing", "failed", "expired"];
    case "open":
      return [];
  }
}

/** Why money that arrived didn't mark the case paid, for an admin to sort out. */
export type ReviewReason = "amount" | "already_paid" | "deposit_already_paid" | "void" | "no_invoice";

/**
 * Whether money Stripe received (`chargedCents`, at `paidAt`) pays the
 * invoice as it stands now, or needs an admin to look first. The amount was
 * fixed when Checkout opened, and the case can change after that (a discount
 * removed, hours added) until it's paid, so a payment only marks the case paid
 * when it's exactly what's owed. `pay` also when this same payment already
 * marked it paid (a retried event).
 */
export function settleOutcome(
  invoice: Pick<InvoiceView, "status" | "totalCents" | "paidAt"> | null,
  chargedCents: number,
  paidAt: string,
  kind: PaymentKind = "full",
  alreadyPaidCents = 0
): "pay" | "deposit" | ReviewReason {
  if (!invoice) return "no_invoice";
  if (invoice.status === "paid") {
    return invoice.paidAt && Date.parse(invoice.paidAt) === Date.parse(paidAt) ? "pay" : "already_paid";
  }
  if (invoice.status === "void") return "void";
  if (kind === "deposit") {
    if (chargedCents !== depositCentsFor(invoice.totalCents)) return "amount";
    // A second deposit (the first by check, or a page left open) is money an
    // admin has to sort out, not another deposit.
    if (alreadyPaidCents >= depositCentsFor(invoice.totalCents)) return "deposit_already_paid";
    return "deposit";
  }
  if (alreadyPaidCents + chargedCents !== invoice.totalCents) return "amount";
  return "pay";
}

const CARD_BRANDS: Record<string, string> = {
  amex: "American Express",
  cartes_bancaires: "Cartes Bancaires",
  diners: "Diners Club",
  discover: "Discover",
  eftpos_au: "eftpos",
  jcb: "JCB",
  mastercard: "Mastercard",
  unionpay: "UnionPay",
  visa: "Visa",
};

/**
 * How the invoice says it was paid, the way a receipt does: "Visa ending in
 * 4242", "Bank transfer (ACH) · STRIPE TEST BANK ending in 6789". Null when
 * Stripe didn't say. Shared by the page and the PDF.
 */
export function paymentMethodLabel(method: PaymentMethodInfo): string | null {
  const ending = method.method_last4 ? ` ending in ${method.method_last4}` : "";
  switch (method.method_type) {
    case null:
    case undefined:
      return null;
    case "card": {
      const brand = method.method_brand
        ? (CARD_BRANDS[method.method_brand] ?? method.method_brand.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()))
        : "Card";
      return `${brand}${ending}`;
    }
    case "us_bank_account": {
      const account = method.method_brand ? `${method.method_brand}${ending}` : ending ? `Account${ending}` : "";
      return account ? `Bank transfer (ACH) · ${account}` : "Bank transfer (ACH)";
    }
    case "link":
      return "Link";
    default:
      return `${method.method_type.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())}${ending}`;
  }
}

/** How a paid invoice was paid online, from its payments: the one that succeeded. Null when none says. */
export function invoicePaidWith(payments: (PaymentMethodInfo & Pick<InvoicePaymentRow, "status">)[] | null): string | null {
  const paid = payments?.find((p) => p.status === "succeeded");
  return paid ? paymentMethodLabel(paid) : null;
}

/** One payment on a paid invoice: "30% deposit", "Dec 15, 2026 · Visa ending in 9668", $127.50. */
export type InvoiceReceipt = { label: string; detail: string | null; amountCents: number };

/**
 * The separate payments behind a paid invoice, oldest first, for the invoice
 * page, its PDF and its email. Empty unless it was paid in more than one part:
 * one payment is just the total, which those already show. Money with no
 * payment row (a check an admin recorded) is the last line, so the lines
 * always add up to the total. `payments` is this Stripe mode's rows.
 */
export function invoiceReceipts(
  invoice: Pick<InvoiceView, "status" | "totalCents" | "balanceCents">,
  payments:
    | (Pick<InvoicePaymentRow, "status" | "amount_cents" | "payment_type"> &
        Partial<Pick<InvoicePaymentRow, "succeeded_at" | "method_type" | "method_brand" | "method_last4">>)[]
    | null
): InvoiceReceipt[] {
  if (invoice.status !== "paid" || !payments) return [];
  const receipts: InvoiceReceipt[] = payments
    .filter((p) => p.status === "succeeded")
    .sort((a, b) => Date.parse(a.succeeded_at ?? "") - Date.parse(b.succeeded_at ?? "") || 0)
    .map((p) => {
      const method = paymentMethodLabel({
        method_type: p.method_type ?? null,
        method_brand: p.method_brand ?? null,
        method_last4: p.method_last4 ?? null,
      });
      return {
        label:
          p.payment_type === "deposit"
            ? "30% deposit"
            : p.payment_type === "balance"
              ? p.amount_cents === invoice.balanceCents
                ? "70% balance"
                : "Balance"
              : "Payment",
        detail: [formatCentralDate(p.succeeded_at), method].filter(Boolean).join(" · ") || null,
        amountCents: p.amount_cents,
      };
    });
  if (!receipts.length) return [];
  const rest = invoice.totalCents - receipts.reduce((sum, r) => sum + r.amountCents, 0);
  if (rest > 0) receipts.push({ label: "Other payment received", detail: null, amountCents: rest });
  return receipts.length > 1 ? receipts : [];
}
