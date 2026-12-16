import { requireAdmin } from "@/lib/requireAdmin";
import { syncInvoice } from "@/lib/invoiceData";
import CasePaymentsSummary from "@/components/CasePaymentsSummary";

/**
 * The admin case page's "Payments" box (CasePaymentsSummary). Reads with the
 * service role, so it checks for an admin itself, as CaseBookingPanel does.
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
      <section className="rounded-xl border bg-white p-5 shadow-sm sm:p-8">
        <h2 className="mb-4 text-xl font-bold">Payments</h2>
        <p className="text-sm text-amber-700">Couldn&apos;t load this case&apos;s payments. Reload the page.</p>
      </section>
    );
  }
  if (!data?.invoice) return null;
  return <CasePaymentsSummary caseId={caseId} invoice={data.invoice} audience="admin" />;
}
