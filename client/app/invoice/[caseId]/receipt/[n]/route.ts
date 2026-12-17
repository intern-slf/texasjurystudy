import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { syncInvoice } from "@/lib/invoiceData";
import { receiptPdfFileName, renderReceiptPdf } from "@/lib/invoicePdf";

export const runtime = "nodejs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The receipt for the invoice's nth payment, as a PDF. Reads with the service
 * role, so like the invoice page it checks for itself that the caller is an
 * admin or the firm whose case it is. Anything else reads as not found.
 */
export async function GET(req: Request, { params }: { params: Promise<{ caseId: string; n: string }> }) {
  const { caseId, n } = await params;
  const notFound = () => new NextResponse("Receipt not found", { status: 404 });

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.redirect(new URL("/auth/login", req.url));
  const { data: roleRow } = await supabase.from("roles").select("role").eq("user_id", user.id).maybeSingle();
  const role = roleRow?.role;
  if ((role !== "admin" && role !== "requestee") || !UUID_RE.test(caseId) || !/^[1-9]\d?$/.test(n)) return notFound();

  const data = await syncInvoice(caseId);
  if (!data || (role !== "admin" && !data.ownerIds.includes(user.id))) return notFound();
  const receipt = data.invoice?.receipts[Number(n) - 1];
  if (!data.invoice || !receipt) return notFound();

  const pdf = await renderReceiptPdf(data.invoice, receipt);
  return new NextResponse(Buffer.from(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${receiptPdfFileName(receipt)}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
