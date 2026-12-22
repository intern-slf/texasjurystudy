"use server";

import { requireAdmin } from "@/lib/requireAdmin";
import { syncInvoice } from "@/lib/invoiceData";
import { sendInvoiceEmail } from "@/lib/invoiceEmail";
import { renderInvoicePdf } from "@/lib/invoicePdf";
import { getInvoicePayments } from "@/lib/invoicePaymentData";

// An admin action, so it starts with requireAdmin(): as a server action it can
// be called by anyone signed in, with any arguments.

type Result = { ok: true; sentTo: string; warning?: string } | { ok: false; error: string };

const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const MAX_CC = 5;

export type EmailInvoiceOptions = {
  /** Send to this address instead of the firm's. */
  to?: string;
  /** Each gets a copy of the email. */
  cc?: string[];
  subject?: string;
  /** A message shown above the invoice. */
  note?: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (error: string): Result => ({ ok: false, error });

/**
 * Emails the case's invoice to the firm it's billed to, with the PDF attached.
 * Brings the invoice up to date first, as the invoice page does, so the email
 * says what the page says.
 */
export async function emailInvoice(caseId: string, options: EmailInvoiceOptions = {}): Promise<Result> {
  await requireAdmin();
  if (typeof caseId !== "string" || !UUID_RE.test(caseId)) return fail("That case doesn't exist.");

  // Staff-typed, and a server action takes anything: check every field.
  const opts = options && typeof options === "object" ? options : {};
  const toOverride = typeof opts.to === "string" ? opts.to.trim() : "";
  if (toOverride && !EMAIL_RE.test(toOverride)) return fail("The To address isn't a valid email address.");
  const cc = Array.isArray(opts.cc) ? [...new Set(opts.cc.map((a) => (typeof a === "string" ? a.trim().toLowerCase() : "")).filter(Boolean))] : [];
  if (cc.length > MAX_CC) return fail(`Copy at most ${MAX_CC} people.`);
  const badCc = cc.find((a) => !EMAIL_RE.test(a));
  if (badCc) return fail(`"${badCc.slice(0, 80)}" isn't a valid email address.`);
  const subject = typeof opts.subject === "string" ? opts.subject.trim() : "";
  if (subject.length > 200 || /[\r\n]/.test(subject)) return fail("Keep the subject on one line, under 200 characters.");
  const note = typeof opts.note === "string" ? opts.note.trim() : "";
  if (note.length > 4000) return fail("Keep the message under 4,000 characters.");

  let data;
  try {
    data = await syncInvoice(caseId);
  } catch (err) {
    console.error("[emailInvoice] couldn't read the invoice:", err);
    return fail("Couldn't read the invoice. Refresh the page and try again.");
  }
  if (!data) return fail("That case doesn't exist.");

  const { invoice } = data;
  if (!invoice) return fail("This case has no invoice yet. It's issued once the case is approved or a time is booked.");
  if (invoice.status === "void") return fail("This invoice is void, so there's nothing to send.");
  const to = toOverride || invoice.billedTo.email;
  if (!to) return fail("The firm has no email address on file. Download the PDF and send it directly.");

  // A failed read means the email doesn't offer online payment: a bank payment
  // may be processing and `[]` would look like none is.
  const payments = await getInvoicePayments(caseId).catch((err) => {
    console.error("[emailInvoice] couldn't read online payments:", err);
    return null;
  });

  let pdf: Uint8Array;
  try {
    pdf = await renderInvoicePdf(invoice);
  } catch (err) {
    console.error("[emailInvoice] couldn't make the PDF:", err);
    return fail("Couldn't make the invoice PDF, so nothing was sent.");
  }

  let attached: boolean;
  try {
    ({ attached } = await sendInvoiceEmail({ to, caseId, invoice, pdf, payments, subject, note }));
  } catch (err) {
    console.error("[emailInvoice] email failed:", err);
    return fail(`The email to ${to} failed. Try again in a minute.`);
  }
  // The mailer sends to one address at a time, so each person copied gets their
  // own copy that names who the original went to.
  const missed: string[] = [];
  for (const address of cc.filter((a) => a !== to.toLowerCase())) {
    try {
      await sendInvoiceEmail({ to: address, caseId, invoice, pdf, payments, subject, note, copyOf: to });
    } catch (err) {
      console.error("[emailInvoice] copy failed:", err);
      missed.push(address);
    }
  }
  if (missed.length) {
    return { ok: true, sentTo: to, warning: `Sent to ${to}, but the copy to ${missed.join(", ")} failed. Send it again to copy them.` };
  }
  // The mailer only says how many files it attached once it's redeployed with attachments.
  if (!attached) {
    console.error("[emailInvoice] the mailer sent the email without the PDF; redeploy /mailer.");
    return {
      ok: true,
      sentTo: to,
      warning: `Sent to ${to}, but without the PDF: the mail service needs updating. Download the PDF and send it directly.`,
    };
  }
  return { ok: true, sentTo: to };
}
