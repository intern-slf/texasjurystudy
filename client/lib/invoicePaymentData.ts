import type Stripe from "stripe";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { syncInvoice } from "@/lib/invoiceData";
import { receiptPdfFileName, renderReceiptPdf } from "@/lib/invoicePdf";
import type { InvoiceView } from "@/lib/invoice";
import { emailWrapper, escHtml, sendEmail } from "@/lib/mail";
import { SUPPORT_EMAIL } from "@/lib/legal-constants";
import { formatCents } from "@/lib/receipt-pricing";
import { formatCentralDate } from "@/lib/timezone";
import { getStripe, onlinePaymentEnabled, stripeKeyIsLive } from "@/lib/stripe";
import {
  canMoveTo,
  checkoutEventOutcome,
  paymentMethodLabel,
  sameModeRows,
  settleOutcome,
  type InvoicePaymentRow,
  type InvoicePaymentStatus,
  type PaymentKind,
  type PaymentMethodInfo,
  type ReviewReason,
} from "@/lib/invoicePayment";

/**
 * public.invoice_payments (20261119_invoice_payments.sql), with the service
 * role. Not a server action, so nothing here can be called from a browser; the
 * firm's action checks the case is theirs, and the webhook checks Stripe's
 * signature, before calling in.
 */

const PAYMENT_COLUMNS =
  "id, case_id, invoice_id, stripe_checkout_session_id, stripe_payment_intent_id, amount_cents, payment_type, livemode, status, created_at, succeeded_at, method_type, method_brand, method_last4";

const appUrl = () => (process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000").replace(/\/$/, "");

/** Every online payment opened for the case, newest first. Throws when the read fails. */
export async function getInvoicePayments(caseId: string): Promise<InvoicePaymentRow[]> {
  const { data, error } = await supabaseAdmin
    .from("invoice_payments")
    .select(PAYMENT_COLUMNS)
    .eq("case_id", caseId)
    .order("created_at", { ascending: false });
  if (error) throw new Error(`Couldn't read the case's payments: ${error.message}`);
  return (data ?? []) as InvoicePaymentRow[];
}

/**
 * For the firm's dashboard: every payment row of these cases, so it can tell a
 * deposit paid from a balance due. Throws when the read fails.
 */
export async function getInvoicePaymentsForCases(
  caseIds: string[]
): Promise<Map<string, Pick<InvoicePaymentRow, "status" | "payment_type">[]>> {
  const byCase = new Map<string, Pick<InvoicePaymentRow, "status" | "payment_type">[]>();
  if (!caseIds.length) return byCase;
  const { data, error } = await supabaseAdmin
    .from("invoice_payments")
    .select("case_id, status, payment_type, livemode")
    .in("case_id", caseIds);
  if (error) throw new Error(`Couldn't read the cases' payments: ${error.message}`);
  const rows = (data ?? []) as {
    case_id: string;
    status: InvoicePaymentRow["status"];
    payment_type: InvoicePaymentRow["payment_type"];
    livemode: boolean;
  }[];
  // A sandbox payment doesn't mark a live case's deposit paid, nor the reverse.
  for (const row of sameModeRows(rows)) {
    byCase.set(row.case_id, [...(byCase.get(row.case_id) ?? []), row]);
  }
  return byCase;
}

/**
 * For the firm's dashboard: which of these cases have money on its way (a bank
 * payment clearing) or held for review, so they aren't asked to pay again.
 * Throws when the read fails.
 */
export async function getPaymentsUnderway(caseIds: string[]): Promise<Map<string, "processing" | "review">> {
  const underway = new Map<string, "processing" | "review">();
  if (!caseIds.length) return underway;
  const { data, error } = await supabaseAdmin
    .from("invoice_payments")
    .select("case_id, status, livemode")
    .in("case_id", caseIds)
    .in("status", ["processing", "review"]);
  if (error) throw new Error(`Couldn't read the cases' payments: ${error.message}`);
  const rows = (data ?? []) as { case_id: string; status: "processing" | "review"; livemode: boolean }[];
  for (const row of sameModeRows(rows)) {
    if (underway.get(row.case_id) !== "review") underway.set(row.case_id, row.status);
  }
  return underway;
}

/** Moves a row to `next`, only from a status that allows it. Returns the row if it moved, null if not. */
export async function moveInvoicePayment(
  sessionId: string,
  next: InvoicePaymentStatus,
  changes: Partial<Pick<InvoicePaymentRow, "stripe_payment_intent_id" | "amount_cents" | "succeeded_at">> &
    Partial<PaymentMethodInfo> = {}
): Promise<InvoicePaymentRow | null> {
  const { data, error } = await supabaseAdmin
    .from("invoice_payments")
    .update({ status: next, updated_at: new Date().toISOString(), ...changes })
    .eq("stripe_checkout_session_id", sessionId)
    .in("status", canMoveTo(next))
    .select(PAYMENT_COLUMNS);
  if (error) throw new Error(`Couldn't update the payment: ${error.message}`);
  return ((data ?? [])[0] as InvoicePaymentRow | undefined) ?? null;
}

/**
 * What the firm paid with, from the payment's charge: the card brand or bank,
 * and the last 4 digits. Empty when there's no charge yet or Stripe can't be
 * reached: it's only for the invoice to show, so it never holds up recording
 * the payment.
 */
export async function readPaymentMethod(paymentIntentId: string | null): Promise<Partial<PaymentMethodInfo>> {
  if (!paymentIntentId) return {};
  try {
    const intent = await getStripe().paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
    const charge = typeof intent.latest_charge === "object" ? intent.latest_charge : null;
    const details = charge?.payment_method_details;
    if (!details) return {};
    const last4 = (s: string | null | undefined) => (s && /^[0-9]{4}$/.test(s) ? s : null);
    if (details.card) {
      return { method_type: "card", method_brand: details.card.brand ?? null, method_last4: last4(details.card.last4) };
    }
    if (details.us_bank_account) {
      return {
        method_type: "us_bank_account",
        method_brand: details.us_bank_account.bank_name ?? null,
        method_last4: last4(details.us_bank_account.last4),
      };
    }
    return { method_type: details.type, method_brand: null, method_last4: null };
  } catch (err) {
    console.error("[invoicePayment] couldn't read how the payment was made:", err);
    return {};
  }
}

/**
 * Marks the case paid, as an admin's Mark paid does (requestee_slot_bookings.paid_at),
 * with no paid_by. Brings the invoice up to date first, as Mark paid does, since a
 * paid invoice is frozen. Inserts a slot-less row for a case that holds no time.
 * Does nothing if it's already paid. Throws when a write fails.
 */
export async function markCasePaidOnline(caseId: string, paidAt: string): Promise<void> {
  try {
    await syncInvoice(caseId);
  } catch (err) {
    // The payment is real either way; the invoice page catches up when opened.
    console.error("[markCasePaidOnline] couldn't bring the invoice up to date:", err);
  }

  const update = () =>
    supabaseAdmin
      .from("requestee_slot_bookings")
      .update({ paid_at: paidAt, paid_by: null, updated_at: paidAt })
      .eq("case_id", caseId)
      .is("paid_at", null)
      .select("case_id");

  const first = await update();
  if (first.error) throw new Error(`Couldn't mark the case paid: ${first.error.message}`);
  if (first.data?.length) return;

  const { data: existing, error: readError } = await supabaseAdmin
    .from("requestee_slot_bookings")
    .select("case_id")
    .eq("case_id", caseId)
    .maybeSingle();
  if (readError) throw new Error(`Couldn't read the booking: ${readError.message}`);
  if (existing) return; // already paid

  const insert = await supabaseAdmin
    .from("requestee_slot_bookings")
    .insert({ case_id: caseId, paid_at: paidAt, updated_at: paidAt });
  if (!insert.error) return;
  // A booking appeared in between (the firm took a time just now): mark that one.
  if (insert.error.code === "23505") {
    const retry = await update();
    if (retry.error) throw new Error(`Couldn't mark the case paid: ${retry.error.message}`);
    return;
  }
  throw new Error(`Couldn't mark the case paid: ${insert.error.message}`);
}

/**
 * Records a deposit paid online. Unlike a full/balance payment, it does not
 * touch paid_at: the invoice stays unpaid until the balance arrives. It does
 * leave a marker on the booking so admin and calendar views can show it.
 */
export async function markCaseDepositPaidOnline(
  caseId: string,
  paidAt: string,
  livemode: boolean,
  amountCents: number
): Promise<void> {
  const update = () =>
    supabaseAdmin
      .from("requestee_slot_bookings")
      .update({
        deposit_paid_at: paidAt,
        deposit_paid_by: null,
        deposit_livemode: livemode,
        deposit_cents: amountCents,
        updated_at: paidAt,
      })
      .eq("case_id", caseId)
      .is("deposit_paid_at", null)
      .select("case_id");

  const first = await update();
  if (first.error) throw new Error(`Couldn't record the deposit: ${first.error.message}`);
  if (first.data?.length) return;

  const { data: existing, error: readError } = await supabaseAdmin
    .from("requestee_slot_bookings")
    .select("case_id")
    .eq("case_id", caseId)
    .maybeSingle();
  if (readError) throw new Error(`Couldn't read the booking: ${readError.message}`);
  if (existing) return; // already recorded

  const insert = await supabaseAdmin
    .from("requestee_slot_bookings")
    .insert({
      case_id: caseId,
      deposit_paid_at: paidAt,
      deposit_livemode: livemode,
      deposit_cents: amountCents,
      updated_at: paidAt,
    });
  if (!insert.error) return;
  if (insert.error.code === "23505") {
    const retry = await update();
    if (retry.error) throw new Error(`Couldn't record the deposit: ${retry.error.message}`);
    return;
  }
  throw new Error(`Couldn't record the deposit: ${insert.error.message}`);
}

/**
 * Expires the case's open Checkout sessions (all but `keep`), so a payment
 * page left open in another tab can't be paid once the case is paid or its
 * amount is about to change. Returns `in_flight` when money is already on its
 * way: a bank payment processing, or a session paid whose webhook hasn't been
 * recorded yet. Throws when Stripe or the database can't be reached.
 */
export async function closeOpenPayments(caseId: string, keep?: string): Promise<"clear" | "in_flight"> {
  // The other Stripe mode's rows are invisible to this key (a live key can't
  // retrieve a test session), so leave them alone; they expire on their own in Stripe.
  const payments = sameModeRows(await getInvoicePayments(caseId)).filter(
    (p) => p.stripe_checkout_session_id !== keep
  );
  let inFlight = payments.some((p) => p.status === "processing");
  const open = payments.filter((p) => p.status === "open");
  if (!open.length) return inFlight ? "in_flight" : "clear";
  // Online payment turned off since: nothing here can expire them, so treat them as under way.
  if (!onlinePaymentEnabled()) return "in_flight";

  const stripe = getStripe();
  for (const p of open) {
    const id = p.stripe_checkout_session_id;
    let session = await stripe.checkout.sessions.retrieve(id);
    if (session.status === "open") {
      try {
        await stripe.checkout.sessions.expire(id);
      } catch (err) {
        // The firm finished paying between the two calls.
        session = await stripe.checkout.sessions.retrieve(id);
        if (session.status !== "complete") throw err;
      }
    }
    if (session.status === "complete") inFlight = true;
    else await moveInvoicePayment(id, "expired");
  }
  return inFlight ? "in_flight" : "clear";
}

/** closeOpenPayments, for after the case is settled: only logs a failure, since nothing is waiting on it. */
export async function closeOpenPaymentsQuietly(caseId: string, keep?: string): Promise<void> {
  try {
    await closeOpenPayments(caseId, keep);
  } catch (err) {
    console.error("[invoicePayment] couldn't close the case's other open payments:", err);
  }
}

/**
 * Applies a verified Checkout webhook event. Returns what it did, for the log.
 * Safe to run twice for the same event: rows only move forward, and paying an
 * already-paid case changes nothing. Throws on a failed write, so the webhook
 * answers 500 and Stripe retries.
 *
 * Money only marks the case paid when it's exactly what the invoice says now
 * (settleOutcome). Otherwise the row goes to `review`, the case stays unpaid,
 * and info@ is told why.
 */
export async function applyCheckoutEvent(event: Stripe.Event): Promise<string> {
  const outcome = checkoutEventOutcome(event.type, (event.data.object as { payment_status?: string }).payment_status);
  if (!outcome) return "ignored";
  // A sandbox event never touches a live payment, nor a live one a sandbox's.
  if (event.livemode !== stripeKeyIsLive()) return "ignored (test/live mismatch)";
  const session = event.data.object as Stripe.Checkout.Session;

  const { data: row, error } = await supabaseAdmin
    .from("invoice_payments")
    .select(PAYMENT_COLUMNS)
    .eq("stripe_checkout_session_id", session.id)
    .maybeSingle();
  if (error) throw new Error(`Couldn't read the payment: ${error.message}`);
  // Not one of ours (another integration on the account), or its case is gone.
  if (!row) return "unknown session";
  const payment = row as InvoicePaymentRow;
  if (payment.livemode !== event.livemode) return "ignored (test/live mismatch)";
  // An event Stripe delivers again after this payment was recorded: the invoice
  // already counts it, so settling it a second time would count it twice (and
  // could mark a reopened case paid while it still owes the difference).
  if (outcome === "paid" && payment.status === "succeeded") return "already paid";

  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent?.id ?? null);
  // A bank transfer has its charge (and so its bank and last 4) from the start.
  const method = outcome === "paid" || outcome === "processing" ? await readPaymentMethod(paymentIntentId) : {};

  if (outcome === "paid") {
    const paidAt = new Date(event.created * 1000).toISOString();
    const charged = session.amount_total ?? payment.amount_cents;
    const settled = { stripe_payment_intent_id: paymentIntentId, amount_cents: charged, ...method };
    const kind: PaymentKind = payment.payment_type ?? "full";

    // The invoice as it stands now: the case may have changed since Checkout opened.
    const invoice = payment.case_id ? ((await syncInvoice(payment.case_id))?.invoice ?? null) : null;
    // Only money from the event's own Stripe mode settles this payment: a
    // sandbox payment never counts toward a live one, nor the reverse.
    const alreadyPaidCents = payment.case_id
      ? (await getInvoicePayments(payment.case_id))
          .filter((p) => p.status === "succeeded" && p.livemode === event.livemode && p.id !== payment.id)
          .reduce((sum, p) => sum + p.amount_cents, 0)
      : 0;
    // The invoice's own figure also includes a deposit an admin recorded as
    // paid by check, which has no payment row to add up.
    let paidBefore = Math.max(alreadyPaidCents, invoice?.paidCents ?? 0);
    if (kind === "deposit" && payment.case_id) {
      const { data: booking, error: bookingError } = await supabaseAdmin
        .from("requestee_slot_bookings")
        .select("deposit_paid_at, deposit_paid_by")
        .eq("case_id", payment.case_id)
        .maybeSingle();
      if (bookingError) throw new Error(`Couldn't read the booking: ${bookingError.message}`);
      // A retry of this same event finds the deposit marker its first delivery
      // wrote, which syncInvoice counts as a deposit; don't treat it as money
      // already received or the only deposit goes to review.
      if (
        booking?.deposit_paid_by === null &&
        booking.deposit_paid_at != null &&
        Date.parse(booking.deposit_paid_at) === Date.parse(paidAt)
      ) {
        paidBefore = alreadyPaidCents;
      }
    }
    const verdict = settleOutcome(invoice, charged, paidAt, kind, paidBefore);

    if (verdict !== "pay" && verdict !== "deposit") {
      const moved = await moveInvoicePayment(session.id, "review", settled);
      if (moved) await notifyAdminQuietly(moved, verdict, invoice);
      if (payment.case_id) await closeOpenPaymentsQuietly(payment.case_id, session.id);
      return moved ? `review (${verdict})` : `no change (${payment.status})`;
    }

    const caseId = payment.case_id!;
    // The case first: if this fails, the row stays unpaid and Stripe's retry
    // does both. A deposit leaves paid_at null and records the deposit marker.
    if (verdict === "pay") await markCasePaidOnline(caseId, paidAt);
    else await markCaseDepositPaidOnline(caseId, paidAt, event.livemode, charged);
    const moved = await moveInvoicePayment(session.id, "succeeded", { ...settled, succeeded_at: paidAt });
    // Only the delivery that moves the row sends these, so a retry never repeats them.
    if (moved) {
      const paidKind = verdict === "deposit" ? "deposit" : "paid";
      await Promise.all([
        notifyAdminQuietly(moved, paidKind, invoice),
        confirmToFirmQuietly(moved, paidKind, invoice, paidAt),
      ]);
    }
    await closeOpenPaymentsQuietly(caseId, session.id);
    return moved ? (verdict === "deposit" ? "deposit paid" : "paid") : "already paid";
  }

  const moved = await moveInvoicePayment(session.id, outcome, { stripe_payment_intent_id: paymentIntentId, ...method });
  if (moved && outcome === "failed") await notifyAdminQuietly(moved, "failed", null);
  return moved ? outcome : `no change (${payment.status})`;
}

/** What info@ is told when money arrived but didn't mark the case paid. */
function reviewText(reason: ReviewReason, paid: string, owed: string | null): string {
  switch (reason) {
    case "amount":
      return `The firm paid ${paid}, but the invoice now says ${owed}: the case changed after they opened the payment page (a discount, hours or filters). Mark it paid if that's fine, or refund the payment in Stripe and ask them to pay again.`;
    case "already_paid":
      return `The invoice was already marked paid, so this may be a second payment. If so, refund it in Stripe.`;
    case "deposit_already_paid":
      return `The 30% deposit had already been received (online or by check), so this looks like a second deposit. Refund it in Stripe, or keep it toward the balance and let the firm know.`;
    case "void":
      return `The invoice is void, so nothing was owed. Refund the payment in Stripe.`;
    case "no_invoice":
      return `The case or its invoice no longer exists. Match the payment up by hand, or refund it in Stripe.`;
  }
}

/**
 * Tells info@ that money arrived, that a payment needs checking before the
 * case counts as paid, or that a bank payment bounced. Only logs a failure:
 * the payment is recorded either way.
 */
async function notifyAdminQuietly(
  payment: InvoicePaymentRow,
  kind: "paid" | "deposit" | "failed" | ReviewReason,
  invoice: InvoiceView | null
): Promise<void> {
  try {
    const title = invoice?.caseTitle ?? "a case";
    const invoiceLine = invoice
      ? `Invoice ${escHtml(invoice.number)}, billed to ${escHtml(invoice.billedTo.name)}.`
      : "";
    const amount = formatCents(payment.amount_cents);
    const method = paymentMethodLabel(payment);
    const methodLine = method ? ` Paid with ${escHtml(method)}.` : "";

    const link = payment.case_id
      ? `<p style="margin:0;font-size:14px;"><a href="${appUrl()}/invoice/${encodeURIComponent(payment.case_id)}" style="color:#1e3a8a;">Open the invoice</a></p>`
      : "";

    const [subject, heading, text] =
      kind === "paid" || kind === "deposit"
        ? [
            kind === "deposit" ? `Deposit paid: ${amount} for ${title}` : `Paid online: ${amount} for ${title}`,
            kind === "deposit" ? "Deposit paid online" : "Invoice paid online",
            kind === "deposit"
              ? `Stripe received a <strong>${amount}</strong> deposit for <strong>${escHtml(title)}</strong>. The remaining balance is due on the day of the focus group.`
              : `Stripe received <strong>${amount}</strong> for <strong>${escHtml(title)}</strong>. The case is now marked paid.`,
          ]
        : kind === "failed"
          ? [
              `Bank payment failed: ${title}`,
              "A bank payment failed",
              `The bank payment of <strong>${amount}</strong> for <strong>${escHtml(title)}</strong> did not go through. The invoice is still unpaid, and the firm can try again from it.`,
            ]
          : [
              `Check this payment: ${amount} for ${title}`,
              "A payment needs checking",
              `Stripe received <strong>${amount}</strong> for <strong>${escHtml(title)}</strong>, but the case has <strong>not</strong> been marked paid. ${reviewText(
                kind,
                amount,
                invoice ? formatCents(invoice.totalCents) : null
              )}`,
            ];

    await sendEmail({
      to: SUPPORT_EMAIL,
      subject,
      html: emailWrapper(`
        <h2 style="margin:0 0 8px;font-size:20px;font-weight:700;color:#1e3a8a;">${heading}</h2>
        <p style="margin:0 0 16px;font-size:15px;color:#475569;">
          ${text}
          ${invoiceLine}${methodLine}
        </p>
        ${link}
      `),
    });
  } catch (err) {
    console.error("[invoicePayment] couldn't email the admin:", err);
  }
}

/**
 * Tells the firm its payment arrived: a card payment at once, a bank payment
 * once it clears. `invoice` is as it stood before this payment. The receipt is
 * attached; if it can't be made, the email still goes without it. Only logs a
 * failure: the payment is recorded either way. Money held for review isn't
 * confirmed here, since info@ has to settle it first.
 */
async function confirmToFirmQuietly(
  payment: InvoicePaymentRow,
  kind: "paid" | "deposit",
  invoice: InvoiceView | null,
  paidAt: string
): Promise<void> {
  try {
    const to = invoice?.billedTo.email;
    if (!invoice || !to || !payment.case_id) {
      console.error(`[invoicePayment] no firm email to confirm payment ${payment.id} to`);
      return;
    }

    const amount = formatCents(payment.amount_cents);
    const deposit = kind === "deposit";
    const receipt = await receiptFor(payment);
    const rows: [string, string | null][] = [
      ["Case", invoice.caseTitle],
      ["Invoice", invoice.number],
      ["Receipt", receipt?.number ?? null],
      [deposit ? "Deposit paid" : "Amount paid", amount],
      ["Paid with", paymentMethodLabel(payment)],
      ["Date", formatCentralDate(paidAt)],
      ["Balance due", formatCents(deposit ? invoice.totalCents - payment.amount_cents : 0)],
    ];
    const details = rows
      .filter(([, value]) => value)
      .map(
        ([label, value]) => `
          <tr>
            <td style="padding:8px 16px 8px 0;font-size:14px;color:#64748b;border-bottom:1px solid #e2e8f0;">${label}</td>
            <td style="padding:8px 0;font-size:14px;font-weight:600;color:#1e293b;text-align:right;border-bottom:1px solid #e2e8f0;">${escHtml(value!)}</td>
          </tr>`
      )
      .join("");

    // A sandbox payment on a preview moved no money, so the email says so.
    const test = payment.livemode ? "" : "[Test] ";
    await sendEmail({
      to,
      subject: `${test}${deposit ? "Deposit received" : "Payment received"}: ${amount} for ${invoice.caseTitle}`,
      html: emailWrapper(`
        <h2 style="margin:0 0 8px;font-size:20px;font-weight:700;color:#1e3a8a;">${test}${deposit ? "We received your deposit" : "We received your payment"}</h2>
        <p style="margin:0 0 16px;font-size:15px;color:#475569;">
          ${
            deposit
              ? "Thank you. The remaining balance is due on the day of your focus group."
              : "Thank you. Your invoice is paid in full."
          }${receipt ? " Your receipt is attached." : ""}
        </p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">${details}
        </table>
        <p style="margin:0 0 16px;font-size:14px;"><a href="${appUrl()}/invoice/${encodeURIComponent(payment.case_id)}" style="color:#1e3a8a;font-weight:600;">View your invoice</a></p>
        <p style="margin:0;font-size:14px;color:#475569;">Questions? Email <a href="mailto:${SUPPORT_EMAIL}" style="color:#1e3a8a;">${SUPPORT_EMAIL}</a>.</p>
      `),
      ...(receipt
        ? { attachments: [{ filename: receipt.fileName, contentType: "application/pdf", contentBase64: receipt.pdfBase64 }] }
        : {}),
    });
  } catch (err) {
    console.error("[invoicePayment] couldn't email the firm its confirmation:", err);
  }
}

/** The receipt for a payment just recorded, as a PDF. Null, and logged, when it can't be made. */
async function receiptFor(
  payment: InvoicePaymentRow
): Promise<{ number: string; fileName: string; pdfBase64: string } | null> {
  try {
    // Read again: this payment is on the invoice now.
    const invoice = (await syncInvoice(payment.case_id!))?.invoice;
    const receipt = invoice?.receipts.find((r) => r.paymentId === payment.id);
    if (!invoice || !receipt) throw new Error("the payment isn't on its invoice");
    const pdf = await renderReceiptPdf(invoice, receipt);
    return { number: receipt.number, fileName: receiptPdfFileName(receipt), pdfBase64: Buffer.from(pdf).toString("base64") };
  } catch (err) {
    console.error(`[invoicePayment] couldn't make the receipt for payment ${payment.id}:`, err);
    return null;
  }
}
