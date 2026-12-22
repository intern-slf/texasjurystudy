"use server";

import { createClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { sendApprovalEmail, sendRejectionEmail } from "@/lib/mail";
import { requireAdmin } from "@/lib/requireAdmin";
import { centralDateTimeToISO } from "@/lib/timezone";
import { revalidatePath } from "next/cache";
import { syncInvoice, syncInvoiceQuietly } from "@/lib/invoiceData";
import { closeOpenPayments } from "@/lib/invoicePaymentData";
import { onlinePaymentEnabled } from "@/lib/stripe";
import { billedTimeEmailDraft, invoicePayUrl } from "@/lib/invoiceEmail";
import { billableMinutes } from "@/lib/receipt-pricing";

// Every export here is an admin action, and starts with requireAdmin(): as server
// actions they can be called by anyone signed in, with any case's id. RLS doesn't stop
// a firm on its own case, since its login may write that row.

export async function approveCaseAction(caseId: string) {
  await requireAdmin();

  const supabase = await createClient();

  const { data: updatedCase, error } = await supabase
    .from("cases")
    .update({ admin_status: "approved" })
    .eq("id", caseId)
    .select("title, user_id, filters, hours_requested, payment_plan")
    .single();

  if (error) {
    console.error("[approveCaseAction] Failed to update case:", error);
    throw error;
  }

  if (updatedCase) {
    // Get requestee email from auth.users (most reliable)
    let requesteeEmail: string | null = null;

    try {
      const { data: userData, error: authError } =
        await supabaseAdmin.auth.admin.getUserById(updatedCase.user_id);
      if (authError) {
        console.error("[approveCaseAction] Auth lookup error:", authError);
      }
      requesteeEmail = userData?.user?.email ?? null;
    } catch (e) {
      console.error("[approveCaseAction] supabaseAdmin call failed:", e);
    }

    // Approval bills the case: number its invoice now, in the order cases are
    // billed, so the email can say what is due now and later.
    const invoiceData = await syncInvoiceQuietly(caseId);

    if (requesteeEmail) {
      try {
        const invoice = invoiceData?.invoice;
        await sendApprovalEmail(
          requesteeEmail,
          updatedCase.title,
          invoice
            ? {
                plan: invoice.paymentPlan,
                depositCents: invoice.depositCents,
                balanceCents: invoice.balanceCents,
                totalCents: invoice.totalCents,
                payOnline: onlinePaymentEnabled(),
              }
            : undefined
        );
        console.log("[approveCaseAction] Approval email sent to:", requesteeEmail);
      } catch (emailErr) {
        console.error("[approveCaseAction] Failed to send approval email:", emailErr);
      }
    } else {
      console.error("[approveCaseAction] No email found for user_id:", updatedCase.user_id);
    }
  } else {
    await syncInvoiceQuietly(caseId);
  }

  revalidatePath("/dashboard/Admin");
}

export async function rejectCaseAction(caseId: string, reason: string) {
  await requireAdmin();

  // The firm is emailed the reason, so it can't be blank. RejectCaseButton refuses an
  // empty one too.
  if (typeof reason !== "string" || !reason.trim()) {
    throw new Error("A rejection reason is required");
  }

  const supabase = await createClient();

  const { data: updatedCase, error } = await supabase
    .from("cases")
    .update({ admin_status: "rejected", rejection_reason: reason })
    .eq("id", caseId)
    .select("title, user_id")
    .single();

  if (error) {
    console.error("[rejectCaseAction] Failed to update case:", error);
    throw error;
  }

  if (updatedCase) {
    let requesteeEmail: string | null = null;

    try {
      const { data: userData, error: authError } =
        await supabaseAdmin.auth.admin.getUserById(updatedCase.user_id);
      if (authError) {
        console.error("[rejectCaseAction] Auth lookup error:", authError);
      }
      requesteeEmail = userData?.user?.email ?? null;
    } catch (e) {
      console.error("[rejectCaseAction] supabaseAdmin call failed:", e);
    }

    if (requesteeEmail) {
      try {
        await sendRejectionEmail(requesteeEmail, updatedCase.title, reason);
        console.log("[rejectCaseAction] Rejection email sent to:", requesteeEmail);
      } catch (emailErr) {
        console.error("[rejectCaseAction] Failed to send rejection email:", emailErr);
      }
    } else {
      console.error("[rejectCaseAction] No email found for user_id:", updatedCase.user_id);
    }
  }

  // Voids its invoice, unless already paid.
  await syncInvoiceQuietly(caseId);
  revalidatePath("/dashboard/Admin");
}

/** The Approved tab's "Send": proposes a session time for the firm to confirm. */
export async function proposeScheduleAction(formData: FormData) {
  await requireAdmin();

  const caseId = formData.get("caseId") as string;
  // "YYYY-MM-DDTHH:MM" in Central Time, the zone the firm is shown it in. The
  // admin's browser zone used to be sent with it instead.
  const adminScheduledAt = centralDateTimeToISO(formData.get("scheduled_at") as string | null);
  if (!adminScheduledAt) throw new Error("Pick a date and time for the session.");

  const supabase = await createClient();

  await supabase
    .from("cases")
    .update({
      admin_scheduled_at: adminScheduledAt,
      schedule_status: "pending",
    })
    .eq("id", caseId);

  revalidatePath("/dashboard/Admin");
}

/** The Approved tab's "Unapprove": sends the case back to the Requested queue. */
export async function unapproveCaseAction(formData: FormData) {
  await requireAdmin();

  const caseId = formData.get("caseId") as string;
  const supabase = await createClient();

  await supabase
    .from("cases")
    .update({ admin_status: "all" })
    .eq("id", caseId);

  revalidatePath("/dashboard/Admin");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type BilledTimeDraft = {
  to: string;
  subject: string;
  note: string;
  payUrl: string;
  totalCents: number;
  paidCents: number;
  remainingCents: number;
  /** Minutes billed beyond the booking; 0 or less when it didn't run over. */
  overMinutes: number;
};

type BilledTimeResult =
  | {
      ok: true;
      totalCents: number | null;
      remainingCents: number;
      refundDueCents: number;
      reopened: boolean;
      /** The email to review and send the firm, when the change leaves money to pay. */
      draft: BilledTimeDraft | null;
    }
  | { ok: false; error: string };

/**
 * Staff record how long a case's focus group actually ran, and the invoice
 * follows: billed to the minute at the case's hourly rate, never for less than
 * one hour (lib/receipt-pricing.ts billableMinutes). `minutes` null goes back
 * to billing the hours the firm asked for.
 *
 * A case with money in is handled by syncInvoice: a higher price reopens a
 * paid invoice for the difference, a lower one leaves a refund owed, and
 * info@ is emailed either way. Nothing is charged or refunded here.
 */
export async function setBilledTimeAction(caseId: string, minutes: number | null): Promise<BilledTimeResult> {
  await requireAdmin();
  const fail = (error: string): BilledTimeResult => ({ ok: false, error });
  if (typeof caseId !== "string" || !UUID_RE.test(caseId)) return fail("That case doesn't exist.");
  if (minutes !== null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)) {
    return fail("Enter how long the focus group ran, between 1 minute and 24 hours.");
  }

  const { data: theCase, error: readError } = await supabaseAdmin
    .from("cases")
    .select("id, admin_status, deleted_at, billed_minutes, hours_requested")
    .eq("id", caseId)
    .maybeSingle();
  if (readError) {
    console.error("[setBilledTimeAction] couldn't read the case:", readError);
    return fail("Couldn't read the case. Try again.");
  }
  if (!theCase) return fail("That case doesn't exist.");
  if (theCase.deleted_at || theCase.admin_status === "rejected") {
    return fail("This case is rejected or archived, so it isn't billed.");
  }
  if (theCase.admin_status !== "approved" && theCase.admin_status !== "submitted") {
    return fail("This case isn't approved yet, so it has no focus group to bill.");
  }

  // The price is about to change: a Checkout opened at the old one must not be
  // paid, and money already on its way has to land before the invoice moves.
  let closed: "clear" | "in_flight";
  try {
    closed = await closeOpenPayments(caseId);
  } catch (err) {
    console.error("[setBilledTimeAction] couldn't check open payments:", err);
    return fail("Couldn't check for online payments. Try again.");
  }
  if (closed === "in_flight") {
    return fail("A payment is on its way for this case. Change the billed time once it has cleared.");
  }

  const { error: writeError } = await supabaseAdmin
    .from("cases")
    .update({ billed_minutes: minutes })
    .eq("id", caseId);
  if (writeError) {
    console.error("[setBilledTimeAction] couldn't save the billed time:", writeError);
    return fail("Couldn't save the billed time. Try again.");
  }

  revalidatePath("/dashboard/Admin");
  revalidatePath(`/dashboard/Admin/${caseId}`);
  revalidatePath(`/dashboard/requestee/${caseId}`);
  revalidatePath("/dashboard/requestee");
  revalidatePath(`/invoice/${caseId}`);

  try {
    const synced = await syncInvoice(caseId, Date.now(), { allowReopen: true });
    const invoice = synced?.invoice ?? null;
    const remainingCents = invoice && invoice.status !== "paid" && invoice.status !== "void" ? invoice.remainingCents : 0;
    const requested = billableMinutes(theCase.hours_requested);
    const billed = billableMinutes(theCase.hours_requested, minutes);
    return {
      ok: true,
      totalCents: invoice?.totalCents ?? null,
      remainingCents,
      refundDueCents: synced?.refundDueCents ?? 0,
      reopened: synced?.reopened === true,
      draft:
        invoice && remainingCents > 0
          ? {
              to: invoice.billedTo.email ?? "",
              ...billedTimeEmailDraft({ invoice, requestedMinutes: requested, billedMinutes: billed }),
              payUrl: invoicePayUrl(caseId),
              totalCents: invoice.totalCents,
              paidCents: invoice.totalCents - remainingCents,
              remainingCents,
              overMinutes: billed - requested,
            }
          : null,
    };
  } catch (err) {
    console.error("[setBilledTimeAction] couldn't bring the invoice up to date:", err);
    return fail("The billed time was saved, but the invoice couldn't be updated. Open the invoice to check it.");
  }
}
