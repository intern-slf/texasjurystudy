import Link from "next/link";
import { CreditCard, Receipt } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { formatDeadline } from "@/lib/slotBooking";
import { SLOT_TIME_ZONE } from "@/lib/requesteeTimeSlots";
import { formatCents } from "@/lib/receipt-pricing";

/**
 * Where a case's payment stands, on the firm's dashboard: a badge beside the
 * case's name, so it's seen at a glance, and a box under the case with the
 * way to pay. Nothing until the case is scheduled (`dueAt` null), since
 * payment isn't asked for before then; on the 30/70 plan the deposit is asked
 * for once the case is approved.
 */

export type CasePayment = {
  dueAt: Date | null;
  paid: boolean;
  /** The case is approved, so a deposit/full payment is due. */
  approved?: boolean;
  /** Deposit, the whole invoice at approval, or the legacy focus-group-day flow. */
  paymentPlan?: "deposit" | "full" | "scheduled";
  /** The deposit has been received (online or by check). */
  depositPaid?: boolean;
  /** The case was rejected, so nothing is asked for. */
  rejected?: boolean;
  /** 30% of the invoice, for the deposit label. */
  depositCents?: number;
  /** A bank payment clearing, or a payment we're checking. */
  underway: "processing" | "review" | null;
  nowMs: number;
};

type PaymentState = "paid" | "processing" | "review" | "overdue" | "deposit_due" | "deposit_paid" | "due";

function paymentState({ dueAt, paid, rejected, approved, paymentPlan, depositPaid, underway, nowMs }: CasePayment): PaymentState | null {
  if (paid) return "paid";
  if (rejected) return null;
  if (underway) return underway;
  const plan = paymentPlan ?? "scheduled";
  if (plan === "deposit") {
    // The deposit is due as soon as the case is approved, and stays the thing
    // being asked for until it arrives. Only then does the balance's deadline
    // drive overdue. Before approval nothing is asked for.
    if (!approved && !depositPaid) return null;
    if (!depositPaid) return "deposit_due";
    if (!dueAt) return "deposit_paid";
    return nowMs >= dueAt.getTime() ? "overdue" : "due";
  }
  // One payment chosen up front: due as soon as the case is approved, whether
  // or not the focus group has a day yet. Once that day has passed unpaid, it
  // is overdue like any other invoice.
  if (plan === "full") {
    if (approved === false) return null;
    if (!dueAt) return "due";
    return nowMs >= dueAt.getTime() ? "overdue" : "due";
  }
  // The legacy one-payment flow: nothing until the case is scheduled, then
  // the end of the focus-group day, which is what `dueAt` carries.
  if (!dueAt) return null;
  return nowMs >= dueAt.getTime() ? "overdue" : "due";
}

const shortDate = new Intl.DateTimeFormat("en-US", { timeZone: SLOT_TIME_ZONE, month: "short", day: "numeric" });

/** Beside the case's name. Says it in words, not only by color. */
export function CasePaymentBadge(payment: CasePayment) {
  const state = paymentState(payment);
  if (!state) return null;
  const [label, className] = {
    paid: ["Invoice paid", "border-green-300 bg-green-50 text-green-700"],
    processing: ["Payment processing", "border-blue-300 bg-blue-50 text-blue-700"],
    review: ["Payment received", "border-blue-300 bg-blue-50 text-blue-700"],
    overdue: ["Invoice overdue", "border-red-300 bg-red-50 text-red-700"],
    deposit_due: [
      `Deposit due${payment.depositCents ? ` ${formatCents(payment.depositCents)}` : ""}`,
      "border-amber-300 bg-amber-50 text-amber-800",
    ],
    deposit_paid: ["Deposit paid", "border-green-300 bg-green-50 text-green-700"],
    due: [
      payment.paymentPlan === "full" || !payment.dueAt
        ? "Invoice due"
        : `Invoice due ${shortDate.format(payment.dueAt)}`,
      "border-amber-300 bg-amber-50 text-amber-800",
    ],
  }[state];
  return (
    <Badge variant="outline" className={`whitespace-nowrap font-semibold ${className}`}>
      {label}
    </Badge>
  );
}

/** Under the case: the due date and Pay, or why there's nothing to pay. */
export default function CasePaymentPrompt({
  caseId,
  payOnline,
  ...payment
}: CasePayment & { caseId: string; payOnline: boolean }) {
  const state = paymentState(payment);
  if (!state) return null;
  const invoiceHref = `/invoice/${caseId}`;

  if (state === "paid") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-green-500/20 bg-green-500/10 p-3 text-green-700">
        <span className="text-sm font-medium">Invoice paid. Thank you.</span>
        <Link href={invoiceHref} className="text-sm font-medium hover:underline">
          View invoice and receipts
        </Link>
      </div>
    );
  }

  if (state === "deposit_paid") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-green-500/20 bg-green-500/10 p-3 text-green-700">
        <span className="text-sm font-medium">
          Deposit received. The remaining balance is due on the day of your focus group.
        </span>
        <Link href={invoiceHref} className="text-sm font-medium hover:underline">
          View invoice and receipt
        </Link>
      </div>
    );
  }

  if (state === "processing" || state === "review") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 p-3 text-blue-800">
        <span className="text-sm font-medium">
          {state === "processing"
            ? "Your bank payment is on its way. It usually clears in about 4 working days."
            : "We've received your payment and are checking it against the invoice."}
        </span>
        <Link href={invoiceHref} className="text-sm font-medium hover:underline">
          View invoice
        </Link>
      </div>
    );
  }

  const overdue = state === "overdue";
  const depositDue = state === "deposit_due";
  const fullDue = state === "due" && payment.paymentPlan === "full";
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3 ${
        overdue ? "border-red-200 bg-red-50 text-red-800" : "border-amber-200 bg-amber-50 text-amber-800"
      }`}
    >
      <div className="flex items-center gap-2">
        <Receipt className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="text-sm font-medium">
          {depositDue
            ? `Your 30% deposit${payment.depositCents ? ` of ${formatCents(payment.depositCents)}` : ""} is due now.`
            : fullDue
              ? "Your invoice is due now."
              : overdue
                ? `Payment was due ${formatDeadline(payment.dueAt!)}.`
                : `Payment is due by ${formatDeadline(payment.dueAt!)}.`}
        </span>
      </div>
      <Link href={invoiceHref} className={buttonVariants({ size: "sm" })}>
        {payOnline ? (
          <>
            <CreditCard className="h-4 w-4" aria-hidden="true" />
            {depositDue ? "Pay deposit (30%)" : fullDue ? "Pay in full" : "Pay invoice"}
          </>
        ) : (
          "View invoice"
        )}
      </Link>
    </div>
  );
}
