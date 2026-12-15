import { requireAdmin } from "@/lib/requireAdmin";
import { syncInvoice } from "@/lib/invoiceData";
import { invoiceBalanceDue, invoiceSummary } from "@/lib/invoice";
import { formatCents } from "@/lib/receipt-pricing";
import { formatCentralDate } from "@/lib/timezone";

function Panel({ children }: { children: React.ReactNode }) {
  return (
    <section className="rounded-xl border bg-white p-5 shadow-sm sm:p-8">
      <h3 className="mb-4 text-xl font-bold">Payments</h3>
      {children}
    </section>
  );
}

/**
 * The admin case page's "Payments" box, in the invoice's own order: its total,
 * each payment with its receipt, the total paid and the balance due.
 *
 * Reads with the service role, so it checks for an admin itself, as
 * CaseBookingPanel does.
 */
export default async function CasePaymentsPanel({ caseId }: { caseId: string }) {
  try {
    await requireAdmin();
  } catch {
    return null;
  }

  let data;
  try {
    data = await syncInvoice(caseId);
  } catch (err) {
    console.error("[CasePaymentsPanel] couldn't read the payments:", err);
    return (
      <Panel>
        <p className="text-sm text-amber-700">Couldn&apos;t load this case&apos;s payments. Reload the page.</p>
      </Panel>
    );
  }
  const invoice = data?.invoice;
  if (!invoice) return null;

  const { paidCents } = invoiceSummary(invoice);
  const count = invoice.receipts.length;
  const status =
    invoice.status === "paid"
      ? count > 1
        ? `Paid in full, in ${count} payments`
        : "Paid in full"
      : invoice.status === "void"
        ? "Invoice void"
        : count
          ? "Partly paid"
          : "Nothing paid yet";

  return (
    <Panel>
      <p className={`text-sm font-medium ${invoice.status === "paid" ? "text-green-700" : "text-slate-600"}`}>{status}</p>
      {invoice.status !== "paid" && invoice.underway && (
        <p className="mt-1 text-sm text-amber-700">
          {invoice.underway === "review"
            ? "A payment needs checking before it counts. See the email sent to info@."
            : "A bank payment is on its way and hasn't cleared yet."}
        </p>
      )}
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
    </Panel>
  );
}
