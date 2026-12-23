/**
 * The payment schedule for a case's invoice: once the case is approved, the
 * firm pays a 30% deposit, or the whole invoice if it prefers, and the
 * remaining 70% is due on the day of its focus group.
 *
 * Amounts are in cents. The deposit is rounded to the nearest cent and the
 * balance is what's left, so the two always add up to the invoice total.
 *
 * Nothing here touches the database, so the server actions, the screens and the
 * tests share these rules.
 */

export const DEPOSIT_PERCENT = 30;

/**
 * Which payment plan the case is on.
 *
 *   deposit    30% once approved, 70% on the focus-group day (the default).
 *   full       the whole invoice once approved, chosen instead of the deposit.
 *   scheduled  the old one-payment flow: the whole invoice on the focus-group
 *              day. Kept for cases billed before installments existed.
 */
export type PaymentPlan = "deposit" | "full" | "scheduled";

export function isPaymentPlan(value: unknown): value is PaymentPlan {
  return value === "deposit" || value === "full" || value === "scheduled";
}

/** Which part of the invoice a Checkout payment is for. */
export type PaymentKind = "deposit" | "balance" | "full";

export const PAYMENT_KINDS: readonly PaymentKind[] = ["deposit", "balance", "full"];

export function isPaymentKind(value: unknown): value is PaymentKind {
  return typeof value === "string" && (PAYMENT_KINDS as readonly string[]).includes(value);
}

/** 30% of the invoice, rounded to the nearest cent. */
export function depositCentsFor(totalCents: number): number {
  return Math.round((totalCents * DEPOSIT_PERCENT) / 100);
}

/** The 70% balance on an invoice with no payments yet. */
export function balanceCentsFor(totalCents: number): number {
  return Math.max(0, totalCents - depositCentsFor(totalCents));
}

/**
 * What a payment of `kind` should charge now, given what has already been
 * received. A balance payment is whatever remains after earlier payments.
 */
export function paymentAmountFor(kind: PaymentKind, totalCents: number, paidCents: number): number {
  switch (kind) {
    case "deposit":
      return depositCentsFor(totalCents);
    case "balance":
      return Math.max(0, totalCents - paidCents);
    case "full":
      return Math.max(0, totalCents - paidCents);
  }
}

/** The payment rows the schedule needs; structural so invoice.ts can use it too. */
export type PaymentLedgerRow = {
  amount_cents: number;
  status: string;
  payment_type: PaymentKind;
};

export type PaymentSummary = {
  /** 30% of the current invoice total. */
  depositCents: number;
  /** 70% of the current invoice total, before any payments. */
  balanceCents: number;
  /** Money received so far (succeeded payments). */
  paidCents: number;
  /** What's left to pay on the invoice. */
  remainingCents: number;
  /** A deposit (or more) has been received. */
  depositPaid: boolean;
  /** The whole invoice has been received. */
  fullyPaid: boolean;
  /** A bank payment clearing, or a payment held for review. */
  underway: "processing" | "review" | null;
};

/**
 * Where the invoice stands, from its total and its payment rows.
 *
 * `offlineDepositPaid` covers a deposit the firm paid by check, which the
 * admin records on the booking rather than in invoice_payments. Once the
 * deposit (or the whole invoice) has also arrived online, that row is the
 * record of it and the check marker stops counting, so it isn't counted twice.
 *
 * `offlineDepositCents` is what that check was for. Filters can change the
 * total after a deposit is paid, so it is the amount recorded when the check
 * arrived, not 30% of the new total. Null for rows recorded before the amount
 * was kept: then it falls back to 30% of the current total.
 *
 * `offlinePaidCents` is money received offline (by check) beyond the recorded
 * deposit, kept on the booking when a fully paid case reopens because its
 * price rose. It is separate from the deposit and counts directly.
 */
export function summarizePayments(
  totalCents: number,
  payments: Pick<PaymentLedgerRow, "amount_cents" | "status" | "payment_type">[],
  offlineDepositPaid = false,
  offlineDepositCents?: number | null,
  offlinePaidCents?: number | null
): PaymentSummary {
  const succeeded = payments.filter((p) => p.status === "succeeded");
  const depositCents = depositCentsFor(totalCents);
  const offlineAmount = offlineDepositCents ?? depositCents;
  const hasType = (type: PaymentKind) => succeeded.some((p) => (p.payment_type ?? "full") === type);
  // A check deposit counts only while no online payment covers that same
  // installment: once the deposit arrives online, or the whole invoice was
  // paid online, the Stripe row is the record and the check marker must not
  // count it twice. A later online balance payment is a separate 70%.
  const onlineDepositPaid = hasType("deposit");
  const onlineFullPaid = hasType("full");
  // A "full" row can be for just the remainder when the check already covered
  // the deposit, so it only stands in for the check once full-type rows add up
  // to the whole invoice.
  const onlineFullCents = succeeded.reduce(
    (sum, p) => sum + ((p.payment_type ?? "full") === "full" ? p.amount_cents : 0),
    0
  );
  const offlineCounts = offlineDepositPaid && !onlineDepositPaid && onlineFullCents < totalCents;
  const paidCents =
    succeeded.reduce((sum, p) => sum + p.amount_cents, 0) +
    (offlineCounts ? offlineAmount : 0) +
    (offlinePaidCents ?? 0);
  const depositPaid =
    offlineCounts ||
    onlineDepositPaid ||
    onlineFullPaid ||
    // A deposit is at least 30% of the invoice, however it arrived: online, or
    // offline money kept from a paid case that reopened.
    ((succeeded.length > 0 || (offlinePaidCents ?? 0) > 0) && paidCents >= depositCents);
  // Once received, the deposit is what actually arrived, not 30% of a total
  // that may have changed since: the online deposit rows, else the check.
  const onlineDepositCents = succeeded.reduce(
    (sum, p) => sum + ((p.payment_type ?? "full") === "deposit" ? p.amount_cents : 0),
    0
  );
  const receivedDepositCents = onlineDepositPaid
    ? onlineDepositCents
    : offlineCounts
      ? offlineAmount
      : depositCents;
  return {
    depositCents: depositPaid ? receivedDepositCents : depositCents,
    balanceCents: depositPaid ? Math.max(0, totalCents - receivedDepositCents) : balanceCentsFor(totalCents),
    paidCents,
    remainingCents: Math.max(0, totalCents - paidCents),
    depositPaid,
    fullyPaid: paidCents >= totalCents,
    underway: payments.some((p) => p.status === "review")
      ? "review"
      : payments.some((p) => p.status === "processing")
        ? "processing"
        : null,
  };
}
