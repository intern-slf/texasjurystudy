import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { syncInvoice } from "@/lib/invoiceData";
import {
  INVOICE_STATUS_LABEL,
  invoiceAmountDueNow,
  invoiceCheckPayable,
  invoiceFooterNote,
  invoiceTotalLabel,
  type InvoiceStatus,
} from "@/lib/invoice";
import { formatCents } from "@/lib/receipt-pricing";
import { formatDeadline } from "@/lib/slotBooking";
import { formatCentralDate } from "@/lib/timezone";
import { LEGAL_ENTITY, MAILING_ADDRESS, SUPPORT_EMAIL } from "@/lib/legal-constants";
import Logo from "@/components/Logo";
import PrintInvoiceButton from "@/components/PrintInvoiceButton";
import EmailInvoiceButton from "@/components/EmailInvoiceButton";
import PayInvoiceButton from "@/components/PayInvoiceButton";
import PaymentNotice from "@/components/PaymentNotice";
import { getInvoicePayments } from "@/lib/invoicePaymentData";
import { invoicePaidWith, invoiceReceipts, onlinePaymentBlock, sameModeRows, type InvoicePaymentRow } from "@/lib/invoicePayment";
import { onlinePaymentEnabled } from "@/lib/stripe";
import type { PaymentKind } from "@/lib/paymentSchedule";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATUS_PILL: Record<InvoiceStatus, string> = {
  paid: "bg-green-100 text-green-700",
  unpaid: "bg-amber-100 text-amber-800",
  overdue: "bg-red-100 text-red-700",
  void: "bg-slate-100 text-slate-600",
};

/** "texasjurystudy.com", from the app's own address, for the footer. */
const SITE_HOST = (process.env.NEXT_PUBLIC_APP_URL || "").replace(/^https?:\/\//, "").replace(/\/.*$/, "");

// The number is only known once the caller is checked, so the Download PDF
// button names the saved file instead.
export const metadata: Metadata = { title: `Invoice – ${LEGAL_ENTITY}` };

/**
 * A case's invoice, laid out after the one Heritage Plaza sends us: one page,
 * a navy band with our logo, who it's billed to, the receipt's rows, the
 * total and, while it's owed, who to make a check out to. "Download PDF"
 * prints it; the print styles in globals.css drop
 * everything but the sheet.
 *
 * Shared by the firm and admins. Shows the invoice kept in public.invoices,
 * brought up to date first (syncInvoice: issued if the case is billed but has
 * none yet, revised while unpaid, voided if the case is cancelled). Reads with
 * the service role, so it checks for itself, by public.roles, that the caller
 * is an admin or the firm whose case it is. Admins can also email it to the
 * firm from here (EmailInvoiceButton), unless it's void.
 *
 * While it's owed, the firm can pay it online (PayInvoiceButton → Stripe
 * Checkout), once STRIPE_SECRET_KEY is set. Stripe sends them back here with
 * ?payment=done or ?payment=cancelled; the webhook, not this page, marks it paid.
 */
export default async function InvoicePage({
  params,
  searchParams,
}: {
  params: Promise<{ caseId: string }>;
  searchParams?: Promise<{ payment?: string; kind?: string }>;
}) {
  const { caseId } = await params;
  const { payment: returnedFrom, kind: returnedKind } = (await searchParams) ?? {};
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/auth/login");

  const { data: roleRow } = await supabase.from("roles").select("role").eq("user_id", user.id).maybeSingle();
  const role = roleRow?.role;
  if (role !== "admin" && role !== "requestee") redirect("/dashboard");
  if (!UUID_RE.test(caseId)) notFound();

  const data = await syncInvoice(caseId, Date.now());
  // Another firm's case reads as no case at all.
  if (!data || (role !== "admin" && !data.ownerIds.includes(user.id))) notFound();
  const { invoice } = data;

  const backHref = role === "admin" ? `/dashboard/Admin/${caseId}` : `/dashboard/requestee/${caseId}`;
  const backLink = (
    <Link
      href={backHref}
      className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-primary"
    >
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      Back to case
    </Link>
  );

  if (!invoice) {
    return (
      <div className="mx-auto w-full max-w-[8.5in] space-y-4">
        {backLink}
        <section className="rounded-xl border bg-white p-6 sm:p-8">
          <h1 className="text-lg font-semibold">No invoice yet</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            The invoice is issued once the case is approved or a time is booked for it.
          </p>
        </section>
      </div>
    );
  }

  const paid = invoice.status === "paid";
  const voided = invoice.status === "void";
  const checks = invoiceCheckPayable(invoice);

  const payOnline = onlinePaymentEnabled();
  // Read even with online payment off, so a paid invoice still says what it was paid with.
  // A failed read only hides the Pay button and that line: the invoice itself still shows.
  const payments: InvoicePaymentRow[] | null = await getInvoicePayments(caseId).catch((err) => {
    console.error("[invoice page] couldn't read online payments:", err);
    return null;
  });
  const blockFor = (kind: PaymentKind) =>
    payments ? onlinePaymentBlock(invoice, payments, kind) : ("unavailable" as const);
  // The page runs in one Stripe mode: a sandbox payment says nothing about a
  // live invoice, nor the reverse.
  const modeRows = payments ? sameModeRows(payments) : null;
  const paidWith = paid ? invoicePaidWith(modeRows) : null;
  const receipts = invoiceReceipts(invoice, modeRows);
  const underway = modeRows
    ? modeRows.some((p) => p.status === "review")
      ? "review"
      : modeRows.some((p) => p.status === "processing")
        ? "processing"
        : null
    : null;
  const processing = underway === "processing";
  const inReview = underway === "review";
  // Paid by card but not recorded yet: the webhook usually lands within seconds,
  // so PaymentNotice refreshes the page until it does.
  const returnedDeposit = returnedKind === "deposit";
  const returnedBalance = returnedKind === "balance";
  // Every kind needs the page to refresh until its webhook lands; the notice
  // above says which payment is being recorded.
  const recording = !paid && !processing && !inReview && returnedFrom === "done";
  const notice = paid
    ? returnedFrom === "done"
      ? { tone: "success" as const, text: "Thank you — your payment was received." }
      : null
    : inReview
      ? {
          tone: "info" as const,
          text: `Thank you — we've received your payment and are checking it against this invoice before marking it paid. We'll be in touch; questions? Email ${SUPPORT_EMAIL}.`,
        }
      : processing
        ? {
            tone: "info" as const,
            text: "A bank payment for this invoice is on its way. Bank transfers usually take about 4 working days to clear; this invoice will show as paid once it does.",
          }
        : returnedDeposit && returnedFrom === "done"
          ? {
              tone: "success" as const,
              text: invoice.depositPaid
                ? `Thank you — your 30% deposit was received. The remaining ${formatCents(invoice.remainingCents)} is due ${
                    invoice.dueAt ? `by ${formatDeadline(invoice.dueAt)}` : "on the day of your focus group"
                  }.`
                : "Thank you — we've received your deposit. It will show here once it's recorded.",
            }
          : returnedBalance && returnedFrom === "done"
            ? {
                tone: "success" as const,
                text: "Thank you — we've received your balance payment. It will show here once it's recorded.",
              }
            : recording
              ? {
                  tone: "info" as const,
                  text: `Thank you — we're recording your payment. This page updates on its own; if it still says unpaid after a few minutes, email ${SUPPORT_EMAIL}.`,
                }
              : returnedFrom === "cancelled"
                ? { tone: "neutral" as const, text: "Payment cancelled. Nothing was charged." }
                : null;

  // The firm can pay the installment that's due, or the whole invoice up
  // front. A paid deposit leaves just the balance, once the focus group has a
  // day to be due on.
  const paymentButtons = (placement: "toolbar" | "footer") => {
    if (invoice.status === "paid" || invoice.status === "void") return null;
    const button = (kind: PaymentKind, label: string) => (
      <PayInvoiceButton key={kind} caseId={caseId} amountLabel={label} kind={kind} placement={placement} />
    );
    if (invoice.paymentPlan === "deposit") {
      if (invoice.depositPaid) {
        return blockFor("balance") === null
          ? button("balance", formatCents(invoice.remainingCents))
          : null;
      }
      return (
        <>
          {blockFor("deposit") === null && button("deposit", formatCents(invoice.depositCents))}
          {blockFor("full") === null && button("full", formatCents(invoice.totalCents))}
        </>
      );
    }
    // The pay-in-full plan is due once approved; legacy "scheduled" invoices
    // stay due on the focus-group day, as they always were.
    return blockFor("full") === null ? button("full", formatCents(invoice.remainingCents)) : null;
  };

  return (
    <div className="mx-auto w-full max-w-[8.5in] space-y-4 print:max-w-none print:space-y-0">
      <div className="flex items-center justify-between gap-3 print:hidden">
        {backLink}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {role === "admin" && !voided && invoice.billedTo.email && (
            <EmailInvoiceButton caseId={caseId} to={invoice.billedTo.email} />
          )}
          {role === "requestee" && payOnline && paymentButtons("toolbar")}
          <PrintInvoiceButton fileName={`Invoice ${invoice.number} – ${LEGAL_ENTITY}`} />
        </div>
      </div>

      <PaymentNotice
        notice={notice}
        focusOnLoad={returnedFrom === "done" || returnedFrom === "cancelled"}
        waitForPaid={recording}
      />

      {/* The sheet keeps its own light colors, so the paper looks the same in dark mode. */}
      <article className="invoice-sheet flex min-h-[11in] flex-col bg-white text-slate-900 shadow-lg ring-1 ring-slate-200 print:min-h-[10.9in] print:shadow-none print:ring-0">
        {/* BAND */}
        <header className="flex flex-col gap-6 bg-brand-navy px-6 py-8 text-white sm:flex-row sm:items-start sm:justify-between sm:px-14 sm:py-10">
          <div className="space-y-3">
            <div className="inline-block rounded-md bg-white p-2">
              <Logo className="h-11 w-auto" />
            </div>
            {MAILING_ADDRESS && <p className="text-sm text-blue-200">{MAILING_ADDRESS}</p>}
          </div>
          <p className="text-3xl font-bold tracking-[0.12em] sm:pt-2 sm:text-4xl">INVOICE</p>
        </header>

        {/* BILLED TO + STATUS */}
        <section className="flex flex-col gap-6 px-6 pt-10 sm:flex-row sm:justify-between sm:px-14">
          <div className="min-w-0">
            <p className="text-xs font-bold uppercase tracking-[0.14em] text-slate-500">Billed to</p>
            <p className="mt-1 break-words text-lg font-bold">{invoice.billedTo.name}</p>
            {invoice.billedTo.email && invoice.billedTo.email !== invoice.billedTo.name && (
              <p className="break-all text-sm text-slate-600">{invoice.billedTo.email}</p>
            )}
          </div>
          <div className="space-y-1 text-sm text-slate-600 sm:text-right">
            <span
              className={`inline-block rounded-full px-3 py-1 text-xs font-bold uppercase tracking-[0.12em] ${STATUS_PILL[invoice.status]}`}
            >
              {INVOICE_STATUS_LABEL[invoice.status]}
            </span>
            <p>
              Invoice # <span className="font-medium text-slate-800">{invoice.number}</span>
            </p>
            <p>Issued {formatCentralDate(invoice.issuedAt)}</p>
            {paid && invoice.paidAt && <p>Paid {formatCentralDate(invoice.paidAt)}</p>}
            {paidWith && <p>{paidWith}</p>}
          {!paid &&
            (invoice.depositPaid ? (
              invoice.dueAt ? <p>Balance due {formatDeadline(invoice.dueAt)}</p> : <p>Deposit received</p>
            ) : invoice.paymentPlan === "deposit" ? (
              invoice.approved ? <p>Deposit due now</p> : null
            ) : invoice.paymentPlan === "full" ? (
              invoice.approved ? <p>Payment due now</p> : null
            ) : (
              invoice.dueAt && <p>Due {formatDeadline(invoice.dueAt)}</p>
            ))}
          </div>
        </section>

        <div className="mx-6 mt-6 h-0.5 bg-brand-gold sm:mx-14" />

        {/* ROWS: the same as the firm's Receipt Value */}
        <section className="px-6 sm:px-14">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-bold uppercase tracking-[0.14em] text-slate-500">
                <th scope="col" className="py-3 font-bold">Description</th>
                <th scope="col" className="py-3 text-right font-bold">Amount</th>
              </tr>
            </thead>
            <tbody>
              {invoice.lines.map((line) => (
                <tr key={line.description} className="border-b border-slate-200">
                  <td className="py-4 pr-6">
                    <p className="font-semibold">{line.description}</p>
                    {line.details.map((d) => (
                      <p key={d} className="mt-0.5 text-sm text-slate-500">{d}</p>
                    ))}
                    {line.quantity && <p className="mt-2 text-sm text-slate-700">{line.quantity}</p>}
                  </td>
                  <td className="whitespace-nowrap py-4 text-right align-bottom font-semibold">
                    {formatCents(line.amountCents)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {(() => {
            // Once part of the invoice is in, the big figure is what's left,
            // not the total, and the label says so.
            const partlyPaid = invoice.paymentPlan === "deposit" && !paid && !voided && invoice.paidCents > 0;
            const amountDueNow = invoiceAmountDueNow(invoice);
            return (
              <div className="mt-6 flex items-center justify-between gap-4 rounded-xl bg-blue-50 px-6 py-5 sm:px-7">
                <p className="font-bold text-blue-600">
                  {partlyPaid ? "Remaining balance" : invoiceTotalLabel(invoice)}
                </p>
                <div className="text-right">
                  {amountDueNow !== invoice.totalCents && (
                    <p className="text-xs font-medium text-blue-500">
                      Invoice total {formatCents(invoice.totalCents)}
                    </p>
                  )}
                  <p className={`text-2xl font-bold text-blue-600 sm:text-3xl ${voided ? "line-through opacity-60" : ""}`}>
                    {formatCents(amountDueNow)}
                  </p>
                </div>
              </div>
            );
          })()}

          {invoice.paymentPlan === "deposit" && invoice.status !== "paid" && invoice.status !== "void" && (
            <div className="mt-4 rounded-xl border border-slate-200 px-6 py-5 sm:px-7">
              <p className="text-xs font-bold uppercase tracking-[0.14em] text-slate-500">Payment schedule</p>
              <dl className="mt-3 space-y-2 text-sm">
                <div className="flex items-center justify-between gap-4">
                  <dt className="text-slate-600">
                    30% deposit
                    <span className="ml-2 text-xs font-semibold text-slate-500">
                      {invoice.depositPaid ? "Received" : invoice.approved ? "Due now" : "Due when approved"}
                    </span>
                  </dt>
                  <dd className="font-semibold">{formatCents(invoice.depositCents)}</dd>
                </div>
                <div className="flex items-center justify-between gap-4">
                  <dt className="text-slate-600">
                    70% balance
                    <span className="ml-2 text-xs font-semibold text-slate-500">
                      {invoice.dueAt ? `Due ${formatDeadline(invoice.dueAt)}` : "Due on focus-group day"}
                    </span>
                  </dt>
                  <dd className="font-semibold">{formatCents(invoice.balanceCents)}</dd>
                </div>
                <div className="flex items-center justify-between gap-4 border-t border-slate-200 pt-2">
                  <dt className="text-slate-600">Received so far</dt>
                  <dd className="font-semibold">{formatCents(invoice.paidCents)}</dd>
                </div>
                <div className="flex items-center justify-between gap-4">
                  <dt className="font-bold text-slate-800">Remaining balance</dt>
                  <dd className="font-bold text-slate-800">{formatCents(invoice.remainingCents)}</dd>
                </div>
              </dl>
            </div>
          )}

          {receipts.length > 0 && (
            <div className="mt-4 rounded-xl border border-slate-200 px-6 py-5 sm:px-7">
              <p className="text-xs font-bold uppercase tracking-[0.14em] text-slate-500">Payments received</p>
              <dl className="mt-3 space-y-2 text-sm">
                {receipts.map((r, i) => (
                  <div key={i} className="flex items-center justify-between gap-4">
                    <dt className="text-slate-600">
                      {r.label}
                      {r.detail && <span className="ml-2 text-xs font-semibold text-slate-500">{r.detail}</span>}
                    </dt>
                    <dd className="font-semibold">{formatCents(r.amountCents)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          {checks && (
            <div className="mt-8 text-sm text-slate-700">
              <p className="text-slate-600">Please make checks payable to:</p>
              <p className="mt-1 text-base font-bold text-brand-navy">{checks.payee}</p>
              {checks.addressLines.map((l) => (
                <p key={l}>{l}</p>
              ))}
            </div>
          )}
        </section>

        {/* FOOTER */}
        <footer className="mx-6 mt-auto space-y-1 border-t border-slate-200 pb-10 pt-4 text-sm sm:mx-14">
          <p className="text-slate-700">{invoiceFooterNote(invoice)}</p>
          <p className="text-xs text-slate-500">
            {[LEGAL_ENTITY, SUPPORT_EMAIL, SITE_HOST].filter(Boolean).map((part, i) => (
              <span key={part}>
                {i > 0 && <span className="mx-2" aria-hidden="true">·</span>}
                {part}
              </span>
            ))}
          </p>
        </footer>
      </article>

      {/* The same button again where the invoice ends, so it's there once the firm has read it. */}
      {role === "requestee" && payOnline && paymentButtons("footer")}
    </div>
  );
}
