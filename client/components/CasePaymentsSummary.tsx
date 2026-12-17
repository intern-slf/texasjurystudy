import { invoiceBalanceDue, invoiceSummary, type InvoiceView } from "@/lib/invoice";
import { formatCents } from "@/lib/receipt-pricing";
import { formatCentralDate } from "@/lib/timezone";

/**
 * A case's "Payments" box, in the invoice's own order: its total, each payment
 * with its receipt, the total paid and the balance due. The firm's case page
 * and the admin's (CasePaymentsPanel) both show this one, so they always match.
 *
 * Only displays what it's given: the caller checks who may see the invoice.
 */
export default function CasePaymentsSummary({
  caseId,
  invoice,
  audience,
}: {
  caseId: string;
  invoice: InvoiceView;
  audience: "admin" | "firm";
}) {
  const { paidCents } = invoiceSummary(invoice);
  const count = invoice.receipts.length;
  const paid = invoice.status === "paid";
  const status = paid
    ? count > 1
      ? `Paid in full, in ${count} payments`
      : "Paid in full"
    : invoice.status === "void"
      ? "Invoice void"
      : count
        ? "Partly paid"
        : "Nothing paid yet";
  const underway =
    paid || !invoice.underway
      ? null
      : invoice.underway === "processing"
        ? "A bank payment is on its way and hasn't cleared yet."
        : audience === "admin"
          ? "A payment needs checking before it counts. See the email sent to info@."
          : "We've received a payment and are checking it against the invoice.";

  return (
    <section className="rounded-xl border bg-white p-5 shadow-sm sm:p-8">
      <h2 className="mb-4 text-xl font-bold">{audience === "firm" ? "Payments and receipts" : "Payments"}</h2>
      <p className={`text-sm font-medium ${paid ? "text-green-700" : "text-slate-600"}`}>{status}</p>
      {underway && <p className="mt-1 text-sm text-amber-700">{underway}</p>}
      <dl className="mt-4 space-y-3 text-sm">
        <div className="flex items-center justify-between gap-4">
          <dt className="font-bold">Invoice total</dt>
          <dd className="font-bold">{formatCents(invoice.totalCents)}</dd>
        </div>
        {invoice.receipts.map((r, i) => (
          <div key={r.number} className="flex items-start justify-between gap-4">
            <dt className="min-w-0">
              <span className="font-medium text-slate-800">{r.label}</span>
              <span className="block text-xs text-slate-500">
                {[formatCentralDate(r.paidAt), r.method].filter(Boolean).map((part) => `${part} · `)}
                <a
                  href={`/invoice/${caseId}/receipt/${i + 1}`}
                  target="_blank"
                  rel="noopener"
                  className="font-medium text-primary hover:underline"
                >
                  Receipt {r.number}
                </a>
              </span>
            </dt>
            <dd className="whitespace-nowrap font-semibold">-{formatCents(r.amountCents)}</dd>
          </div>
        ))}
        <div className="flex items-center justify-between gap-4 border-t pt-3">
          <dt className="font-bold">Total paid</dt>
          <dd className="font-bold">{formatCents(paidCents)}</dd>
        </div>
        <div className="flex items-center justify-between gap-4">
          <dt className="font-bold">Balance due</dt>
          <dd className="font-bold">{formatCents(invoiceBalanceDue(invoice))}</dd>
        </div>
      </dl>
    </section>
  );
}
