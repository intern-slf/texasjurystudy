import { emailWrapper, escHtml, sendEmail } from "@/lib/mail";
import { SUPPORT_EMAIL } from "@/lib/legal-constants";
import { INVOICE_STATUS_LABEL, invoiceAmountDueNow, invoiceCheckPayable, type InvoiceView } from "@/lib/invoice";
import { formatCents } from "@/lib/receipt-pricing";
import { formatDeadline } from "@/lib/slotBooking";
import { formatCentralDate } from "@/lib/timezone";
import { invoicePdfFileName } from "@/lib/invoicePdf";
import { STRIPE_MIN_CHARGE_CENTS } from "@/lib/invoicePayment";
import { onlinePaymentEnabled } from "@/lib/stripe";
import type { InvoicePaymentRow } from "@/lib/invoicePayment";
import { invoiceReceipts, onlinePaymentBlock, sameModeRows } from "@/lib/invoicePayment";

/**
 * The invoice, emailed to the firm by an admin (lib/actions/adminInvoice.ts),
 * with the PDF attached (lib/invoicePdf.ts). The email also carries the
 * invoice itself, the same rows and total as app/invoice/[caseId], and links
 * to that page, where the firm can pay it online while it's owed (once Stripe
 * is set up). Every value a firm typed is escaped.
 */

type EmailPayment = Pick<InvoicePaymentRow, "status" | "amount_cents" | "payment_type" | "livemode"> &
  Partial<Pick<InvoicePaymentRow, "succeeded_at" | "method_type" | "method_brand" | "method_last4">>;

const appUrl = () => (process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000").replace(/\/$/, "");

const LABEL = "margin:0 0 2px;font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.08em;";

export function invoiceEmailSubject(invoice: Pick<InvoiceView, "number" | "caseTitle">): string {
  return `Invoice ${invoice.number}: ${invoice.caseTitle} | Texas Jury Study`;
}

export function invoiceEmailHtml(
  caseId: string,
  invoice: InvoiceView,
  payments: EmailPayment[] | null = []
): string {
  const paid = invoice.status === "paid";
  const overdue = invoice.status === "overdue";
  // The payment the firm can make from this email: the deposit once approved,
  // otherwise the balance/full amount. Mirrors onlinePaymentBlock so the
  // email never offers a payment the invoice page would refuse. Null means
  // the payments couldn't be read, so no online payment is offered: one may
  // be processing.
  const schedule = invoice.paymentPlan === "deposit";
  // The installment table is for money still owed: a paid or void invoice has
  // no "Due now" or "Received so far" left to show.
  const scheduleShown =
    invoice.paymentPlan === "deposit" && invoice.status !== "paid" && invoice.status !== "void";
  const kind = schedule ? (invoice.depositPaid ? "balance" : "deposit") : "full";
  const payable =
    payments !== null &&
    onlinePaymentEnabled() &&
    (invoice.paymentPlan === "scheduled"
      ? // The old one-payment flow: payable once the focus group has a day.
        invoice.totalCents >= STRIPE_MIN_CHARGE_CENTS &&
        (invoice.status === "unpaid" || overdue) &&
        !!invoice.dueAt &&
        // Its own checks miss a bank payment already on its way.
        onlinePaymentBlock(invoice, payments, "full") === null
      : onlinePaymentBlock(invoice, payments, kind) === null);

  const facts: Array<[label: string, value: string]> = [
    ["Invoice #", invoice.number],
    ["Issued", formatCentralDate(invoice.issuedAt) ?? "—"],
    ["Status", INVOICE_STATUS_LABEL[invoice.status]],
  ];
  if (paid && invoice.paidAt) facts.push(["Paid", formatCentralDate(invoice.paidAt) ?? "—"]);
  if (!paid && invoice.dueAt) facts.push([overdue ? "Was due" : "Due", formatDeadline(invoice.dueAt)]);

  const rows = invoice.lines
    .map(
      (line) => `
        <tr>
          <td style="padding:14px 0;border-bottom:1px solid #e2e8f0;vertical-align:top;">
            <p style="margin:0;font-size:15px;font-weight:600;color:#1e293b;">${escHtml(line.description)}</p>
            ${line.details.map((d) => `<p style="margin:2px 0 0;font-size:13px;color:#64748b;">${escHtml(d)}</p>`).join("")}
            ${line.quantity ? `<p style="margin:6px 0 0;font-size:13px;color:#334155;">${escHtml(line.quantity)}</p>` : ""}
          </td>
          <td style="padding:14px 0 14px 16px;border-bottom:1px solid #e2e8f0;vertical-align:bottom;text-align:right;white-space:nowrap;font-size:15px;font-weight:600;color:#1e293b;">
            ${formatCents(line.amountCents)}
          </td>
        </tr>`
    )
    .join("");

  const deposit = formatCents(invoice.depositCents);
  const balance = formatCents(invoice.balanceCents);
  const remaining = formatCents(invoice.remainingCents);
  const closing = paid
    ? "This invoice has been paid in full, thank you. We're sending it for your records."
    : schedule && invoice.depositPaid
      ? `Your deposit is received. The remaining <strong>${remaining}</strong> is due ${
          invoice.dueAt ? `by <strong>${escHtml(formatDeadline(invoice.dueAt))}</strong>` : "on the day of your focus group"
        }.`
      : schedule && invoice.approved
        ? `Your 30% deposit of <strong>${deposit}</strong> is due now. The remaining ${balance} is due on the day of your focus group.`
        : schedule
          ? `Once your case is approved, a 30% deposit of <strong>${deposit}</strong> is due; the remaining ${balance} is due on the day of your focus group.`
          : invoice.paymentPlan === "full"
            ? invoice.approved
              ? "Your invoice is ready to pay now."
              : "Once your case is approved, your invoice is due."
            : overdue && invoice.dueAt
              ? `Payment was due ${escHtml(formatDeadline(invoice.dueAt))}. Please pay it as soon as you can.`
              : invoice.dueAt
                ? `Please pay it by <strong>${escHtml(formatDeadline(invoice.dueAt))}</strong>.`
                : invoice.status === "unpaid"
                  ? "Nothing is due yet: payment will be due on the day of your focus group, once it's scheduled."
                  : "";

  const receipts = invoiceReceipts(invoice, payments && sameModeRows(payments));
  const receiptsBlock = receipts.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:6px;margin:0 0 16px;">
      <tr><td colspan="2" style="padding:12px 20px 4px;${LABEL}">Payments received</td></tr>
      ${receipts
        .map(
          (r) => `
      <tr>
        <td style="padding:6px 20px;font-size:14px;color:#475569;">${escHtml(r.label)}${r.detail ? ` <span style="color:#64748b;">(${escHtml(r.detail)})</span>` : ""}</td>
        <td style="padding:6px 20px;text-align:right;font-size:14px;font-weight:600;color:#1e293b;">${formatCents(r.amountCents)}</td>
      </tr>`
        )
        .join("")}
    </table>`
    : "";

  const checks = invoiceCheckPayable(invoice);
  const checksBlock = checks
    ? `
    <div style="margin:0 0 24px;">
      <p style="margin:0 0 4px;font-size:14px;color:#475569;">Please make checks payable to:</p>
      <p style="margin:0;font-size:15px;font-weight:700;color:#1e3a8a;">${escHtml(checks.payee)}</p>
      ${checks.addressLines.map((l) => `<p style="margin:0;font-size:14px;color:#334155;">${escHtml(l)}</p>`).join("")}
    </div>`
    : "";

  return emailWrapper(`
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#1e3a8a;">Your Invoice from Texas Jury Study</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Here is the invoice for your focus group, <strong>${escHtml(invoice.caseTitle)}</strong>, billed to ${escHtml(invoice.billedTo.name)}. A PDF copy is attached.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;margin:0 0 24px;">
      <tr>
        ${facts
          .map(
            ([label, value]) => `
        <td style="padding:12px 16px;vertical-align:top;">
          <p style="${LABEL}">${escHtml(label)}</p>
          <p style="margin:0;font-size:14px;font-weight:600;color:#1e293b;">${escHtml(value)}</p>
        </td>`
          )
          .join("")}
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;">
      <tr>
        <td style="padding:0 0 8px;border-bottom:2px solid #ad8a37;"><p style="${LABEL}">Description</p></td>
        <td style="padding:0 0 8px;border-bottom:2px solid #ad8a37;text-align:right;"><p style="${LABEL}">Amount</p></td>
      </tr>
      ${rows}
    </table>

    ${
      scheduleShown
        ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:6px;margin:0 0 16px;">
      <tr><td colspan="2" style="padding:12px 20px 4px;${LABEL}">Payment schedule</td></tr>
      <tr>
        <td style="padding:6px 20px;font-size:14px;color:#475569;">30% deposit <span style="color:#64748b;">${invoice.depositPaid ? "(received)" : invoice.approved ? "(due now)" : "(due when approved)"}</span></td>
        <td style="padding:6px 20px;text-align:right;font-size:14px;font-weight:600;color:#1e293b;">${deposit}</td>
      </tr>
      <tr>
        <td style="padding:6px 20px;font-size:14px;color:#475569;">70% balance <span style="color:#64748b;">${invoice.dueAt ? `(due ${escHtml(formatDeadline(invoice.dueAt))})` : "(due on focus-group day)"}</span></td>
        <td style="padding:6px 20px;text-align:right;font-size:14px;font-weight:600;color:#1e293b;">${balance}</td>
      </tr>
      <tr>
        <td style="padding:6px 20px 14px;font-size:14px;color:#475569;">Received so far</td>
        <td style="padding:6px 20px 14px;text-align:right;font-size:14px;font-weight:600;color:#1e293b;">${formatCents(invoice.paidCents)}</td>
      </tr>
    </table>`
        : receiptsBlock
    }
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;font-size:15px;font-weight:700;color:#2563eb;">${
          paid
            ? "Total paid"
            : schedule
              ? invoice.approved && !invoice.depositPaid && invoice.paidCents === 0
                ? "30% deposit due now"
                : invoice.depositPaid || invoice.paidCents > 0
                  ? "Remaining balance"
                  : "Invoice total"
              : "Amount due"
        }</td>
        <td style="padding:16px 20px;text-align:right;font-size:22px;font-weight:700;color:#2563eb;">${
          formatCents(invoiceAmountDueNow(invoice))
        }${
          invoiceAmountDueNow(invoice) !== invoice.totalCents
            ? `<span style="display:block;font-size:11px;font-weight:500;color:#3b82f6;">Invoice total ${formatCents(invoice.totalCents)}</span>`
            : ""
        }</td>
      </tr>
    </table>
${checksBlock}

    <p style="margin:0 0 24px;font-size:14px;color:#475569;">
      ${closing}${closing ? " " : ""}${payable ? "You can pay online by card or bank transfer, or by check. " : ""}Questions? Email us at <a href="mailto:${SUPPORT_EMAIL}" style="color:#1e3a8a;">${SUPPORT_EMAIL}</a>.
    </p>

    <table role="presentation" cellpadding="0" cellspacing="0">
      <tr>
        <td style="border-radius:6px;background-color:#2563eb;">
          <a href="${appUrl()}/invoice/${encodeURIComponent(caseId)}"
             style="display:inline-block;padding:12px 28px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">
            ${payable ? "View &amp; Pay Online" : "View Invoice Online"}
          </a>
        </td>
      </tr>
    </table>
  `);
}

/** Sends it with `pdf` attached. Returns whether the mailer attached it (an older one sends without). */
export async function sendInvoiceEmail(args: {
  to: string;
  caseId: string;
  invoice: InvoiceView;
  pdf: Uint8Array;
  payments?: EmailPayment[] | null;
}): Promise<{ attached: boolean }> {
  const result = await sendEmail({
    to: args.to,
    subject: invoiceEmailSubject(args.invoice),
    html: invoiceEmailHtml(args.caseId, args.invoice, args.payments),
    attachments: [
      {
        filename: invoicePdfFileName(args.invoice),
        contentType: "application/pdf",
        contentBase64: Buffer.from(args.pdf).toString("base64"),
      },
    ],
  });
  return { attached: result.attachments === 1 };
}
