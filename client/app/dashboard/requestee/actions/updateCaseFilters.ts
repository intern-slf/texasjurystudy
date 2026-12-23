"use server";

import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { closeOpenPayments } from "@/lib/invoicePaymentData";
import { syncInvoice } from "@/lib/invoiceData";
import { SUPPORT_EMAIL } from "@/lib/legal-constants";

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

  // The new filters can change the price. Close a Checkout opened at the old
  // one so it can't be paid; if money is already on its way (a bank payment
  // clearing, or a Checkout just paid), the price has to wait for it, or the
  // payment would arrive for an amount the invoice no longer asks for.
  let closed: "clear" | "in_flight";
  try {
    closed = await closeOpenPayments(caseId);
  } catch (err) {
    console.error("[updateCaseFilters] couldn't check open payments:", err);
    throw new Error("Couldn't check this case's payments just now. Try again in a minute.");
  }
  if (closed === "in_flight") {
    throw new Error(
      `A payment for this case is still on its way. You can change its filters once it has cleared. Questions? Email ${SUPPORT_EMAIL}.`
    );
  }

  const { error } = await supabase
    .from("cases")
    .update({ filters })
    .eq("id", caseId)
    .eq("user_id", user.id);
  if (error) throw new Error("Couldn't save the filters");

  // Bring the invoice up to the new total. On a case with money in, a higher
  // price reopens it for the difference and a lower one leaves a refund owed;
  // syncInvoice tells staff either way. The save itself must not fail over it.
  try {
    await syncInvoice(caseId, Date.now(), { allowReopen: true });
  } catch (err) {
    console.error("[updateCaseFilters] couldn't bring the invoice up to date:", err);
  }

  revalidatePath(`/dashboard/requestee/${caseId}`);
  revalidatePath("/dashboard/requestee");
  revalidatePath(`/invoice/${caseId}`);
}
