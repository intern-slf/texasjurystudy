"use server";

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { closeOpenPaymentsQuietly } from "@/lib/invoicePaymentData";
import { syncInvoice } from "@/lib/invoiceData";
import { emailWrapper, escHtml, sendEmail } from "@/lib/mail";
import { SUPPORT_EMAIL } from "@/lib/legal-constants";
import { formatCents } from "@/lib/receipt-pricing";

export async function updateCaseFilters(caseId: string, filters: object) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error("Unauthorized");

  // Safety: block update if case is already scheduled for a session
  const { data: c } = await supabase
    .from("cases")
    .select("admin_scheduled_at")
    .eq("id", caseId)
    .eq("user_id", user.id)
    .single();

  if (!c) throw new Error("Case not found");
  if (c.admin_scheduled_at) throw new Error("Cannot edit filters after a session has been scheduled");

  const { error } = await supabase
    .from("cases")
    .update({ filters })
    .eq("id", caseId)
    .eq("user_id", user.id);
  if (error) throw new Error("Couldn't save the filters");

  // The new filters can change the price: close a Checkout opened at the old
  // one so it can't be paid, then bring the invoice up to the new total. A
  // price rise on a case that was paid in full reopens it for the difference,
  // so tell staff; the filter save itself must not fail over that.
  await closeOpenPaymentsQuietly(caseId);
  try {
    const synced = await syncInvoice(caseId, Date.now(), { allowReopen: true });
    if (synced?.reopened === true) {
      const title = synced.invoice?.caseTitle ?? caseId;
      const remaining = formatCents(synced.invoice?.remainingCents ?? 0);
      try {
        await sendEmail({
          to: SUPPORT_EMAIL,
          subject: `Paid case reopened: ${title}`,
          html: emailWrapper(`
            <h2 style="margin:0 0 8px;font-size:20px;font-weight:700;color:#1e3a8a;">Paid case reopened</h2>
            <p style="margin:0 0 16px;font-size:15px;color:#475569;">
              The firm changed participant filters on <strong>${escHtml(title)}</strong> after paying in full.
              The invoice reopened, and the new remaining balance of <strong>${remaining}</strong> is now due.
            </p>
          `),
        });
      } catch (err) {
        console.error("[updateCaseFilters] couldn't email the reopened invoice:", err);
      }
    }
  } catch (err) {
    console.error("[updateCaseFilters] couldn't bring the invoice up to date:", err);
  }

  revalidatePath(`/dashboard/requestee/${caseId}`);
  revalidatePath("/dashboard/requestee");
  revalidatePath(`/invoice/${caseId}`);
}
