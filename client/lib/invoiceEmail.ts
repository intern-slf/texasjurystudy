import { emailWrapper, escHtml, sendEmail } from "@/lib/mail";
import { SUPPORT_EMAIL } from "@/lib/legal-constants";
import { INVOICE_STATUS_LABEL, invoiceCheckPayable, invoiceSummary, type InvoiceView } from "@/lib/invoice";
import { formatCents } from "@/lib/receipt-pricing";
import { formatMinutes } from "@/lib/case/paidTime";
import { formatDeadline } from "@/lib/slotBooking";
import { formatCentralDate } from "@/lib/timezone";
import { invoicePdfFileName } from "@/lib/invoicePdf";
import { STRIPE_MIN_CHARGE_CENTS } from "@/lib/invoicePayment";
import { onlinePaymentEnabled } from "@/lib/stripe";
import type { InvoicePaymentRow } from "@/lib/invoicePayment";
import { onlinePaymentBlock } from "@/lib/invoicePayment";

/**
 * The invoice, emailed to the firm by an admin (lib/actions/adminInvoice.ts),
 * with the PDF attached (lib/invoicePdf.ts). The email also carries the
 * invoice itself, the same rows and total as app/invoice/[caseId], and links
 * to that page, where the firm can pay it online while it's owed (once Stripe
 * is set up). Every value a firm typed is escaped.
 */

type EmailPayment = Pick<InvoicePaymentRow, "status" | "amount_cents" | "payment_type" | "livemode">;

const appUrl = () => (process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000").replace(/\/$/, "");

const LABEL = "margin:0 0 2px;font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.08em;";

export function invoiceEmailSubject(invoice: Pick<InvoiceView, "number" | "caseTitle">): string {
  return `Invoice ${invoice.number}: ${invoice.caseTitle} | Texas Jury Study`;
}

export function invoiceEmailHtml(
  caseId: string,
  invoice: InvoiceView,
  payments: EmailPayment[] | null = [],
  { note, copyOf }: { note?: string; copyOf?: string } = {}
): string {
  // Staff-typed, so escaped; its line breaks are kept.
  const noteBlock = note?.trim()
    ? `
    <div style="margin:0 0 24px;padding:16px 20px;background-color:#f8fafc;border-left:3px solid #ad8a37;border-radius:4px;font-size:15px;line-height:1.55;color:#334155;">
      ${escHtml(note.trim()).replace(/\r?\n/g, "<br />")}
    </div>`
    : "";
  const copyBlock = copyOf
    ? `<p style="margin:0 0 16px;font-size:12px;color:#64748b;">You are copied on this email, which was sent to ${escHtml(copyOf)}.</p>`
    : "";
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

  const summary = invoiceSummary(invoice);
  const amountRow = (label: string, value: string) => `
      <tr>
        <td style="padding:8px 0;font-size:15px;font-weight:700;color:#1e293b;">${label}</td>
        <td style="padding:8px 0;text-align:right;font-size:15px;font-weight:700;color:#1e293b;">${value}</td>
      </tr>`;
  // The same order as the invoice page and PDF: total, each payment, total paid, then the balance due.
  const summaryBlock = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;">
      ${amountRow("Invoice total", formatCents(invoice.totalCents))}
      ${invoice.receipts
        .map(
          (r, i) => `
      <tr>
        <td style="padding:6px 0;font-size:14px;color:#1e293b;">${escHtml(r.label)}
          <span style="display:block;font-size:12px;color:#64748b;">${[formatCentralDate(r.paidAt), r.method].filter(Boolean).map((part) => `${escHtml(part!)} · `).join("")}<a href="${appUrl()}/invoice/${encodeURIComponent(caseId)}/receipt/${i + 1}" style="color:#1e3a8a;">Receipt ${escHtml(r.number)}</a></span>
        </td>
        <td style="padding:6px 0;text-align:right;vertical-align:top;font-size:14px;font-weight:600;color:#1e293b;">-${formatCents(r.amountCents)}</td>
      </tr>`
        )
        .join("")}
      ${amountRow("Total paid", formatCents(summary.paidCents))}
    </table>`;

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
    ${copyBlock}<h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#1e3a8a;">Your Invoice from Texas Jury Study</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#475569;">
      Here is the invoice for your focus group, <strong>${escHtml(invoice.caseTitle)}</strong>, billed to ${escHtml(invoice.billedTo.name)}. A PDF copy is attached.
    </p>
${noteBlock}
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

    ${summaryBlock}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#eff6ff;border-radius:6px;margin:0 0 24px;">
      <tr>
        <td style="padding:16px 20px;font-size:15px;font-weight:700;color:#2563eb;">${summary.due.label}</td>
        <td style="padding:16px 20px;text-align:right;font-size:22px;font-weight:700;color:#2563eb;">${formatCents(summary.due.amountCents)}${
          summary.due.note ? `<span style="display:block;font-size:11px;font-weight:500;color:#3b82f6;">${summary.due.note}</span>` : ""
        }</td>
      </tr>
    </table>
    ${
      scheduleShown
        ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:6px;margin:0 0 16px;">
      <tr><td colspan="2" style="padding:12px 20px 4px;${LABEL}">Payment schedule</td></tr>
      <tr>
        <td style="padding:6px 20px;font-size:14px;color:#475569;">${invoice.depositPaid ? "Deposit" : "30% deposit"} <span style="color:#64748b;">${invoice.depositPaid ? "(received)" : invoice.approved ? "(due now)" : "(due when approved)"}</span></td>
        <td style="padding:6px 20px;text-align:right;font-size:14px;font-weight:600;color:#1e293b;">${deposit}</td>
      </tr>
      <tr>
        <td style="padding:6px 20px;font-size:14px;color:#475569;">${invoice.depositPaid ? "Balance" : "70% balance"} <span style="color:#64748b;">${invoice.dueAt ? `(due ${escHtml(formatDeadline(invoice.dueAt))})` : "(due on focus-group day)"}</span></td>
        <td style="padding:6px 20px;text-align:right;font-size:14px;font-weight:600;color:#1e293b;">${balance}</td>
      </tr>
    </table>`
        : ""
    }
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

/** Where the firm views and pays the invoice: the link the email's button opens. */
export function invoicePayUrl(caseId: string): string {
  return `${appUrl()}/invoice/${encodeURIComponent(caseId)}`;
}

/**
 * Billing time beyond a booking is at staff's discretion; overruns of this many
 * minutes or fewer are normally not billed. A guide for staff, not enforced.
 */
export const OVERRUN_COURTESY_MINUTES = 15;

/**
 * The email staff review after changing the time a case is billed for: a
 * subject and a note saying why the invoice changed. Staff can edit both.
 */
export function billedTimeEmailDraft({
  invoice,
  requestedMinutes,
  billedMinutes,
}: {
  invoice: Pick<InvoiceView, "number" | "caseTitle" | "billedTo" | "totalCents" | "remainingCents">;
  requestedMinutes: number;
  /** The time now billed, after the one-hour minimum. */
  billedMinutes: number;
}): { subject: string; note: string } {
  const over = billedMinutes - requestedMinutes;
  const due = formatCents(invoice.remainingCents);
  const why =
    over > 0
      ? `Your focus group was booked for ${formatMinutes(requestedMinutes)} and ran ${formatMinutes(billedMinutes)}. ` +
        `Billing for time beyond a booking is at our discretion, and as a courtesy we do not bill when a session runs ${OVERRUN_COURTESY_MINUTES} minutes or less over. ` +
        `Because this session ran ${formatMinutes(over)} over, we have added that time to your invoice at your hourly rate.`
      : `Your invoice has been updated to bill ${formatMinutes(billedMinutes)} for your focus group.`;
  return {
    subject: `Updated invoice ${invoice.number}: ${invoice.caseTitle} | Texas Jury Study`,
    note:
      `Hello ${invoice.billedTo.name},\n\n${why}\n\n` +
      `Your invoice total is now ${formatCents(invoice.totalCents)}, and ${due} is left to pay. ` +
      `You can pay it online from the button at the bottom of this email, or by check.\n\n` +
      `If you have any questions about this, just reply to this email.\n\nThank you,\nTexas Jury Study`,
  };
}

/** Sends it with `pdf` attached. Returns whether the mailer attached it (an older one sends without). */
export async function sendInvoiceEmail(args: {
  to: string;
  caseId: string;
  invoice: InvoiceView;
  pdf: Uint8Array;
  payments?: EmailPayment[] | null;
  /** Replaces the usual subject. */
  subject?: string;
  /** A message from staff, shown above the invoice. */
  note?: string;
  /** Set on a copy: the address the original went to. */
  copyOf?: string;
}): Promise<{ attached: boolean }> {
  const result = await sendEmail({
    to: args.to,
    subject: args.subject?.trim() || invoiceEmailSubject(args.invoice),
    html: invoiceEmailHtml(args.caseId, args.invoice, args.payments, { note: args.note, copyOf: args.copyOf }),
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
