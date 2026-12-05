import CaseDocumentUploader from "@/components/CaseDocumentUploader";
import DriveLinkEditor from "@/components/DriveLinkEditor";
import CaseParticipantSummary from "@/components/CaseParticipantSummary";
import RequesteeParticipantHistory from "@/components/RequesteeParticipantHistory";
import { revalidatePath } from "next/cache";
import CaseActions from "@/components/CaseActions";
import CaseVideoGuide from "@/components/CaseVideoGuide";
import Link from "next/link";
import { redirect, RedirectType } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import RequesteeSidebar from "@/components/RequesteeSidebar";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Calendar, Clock, AlertCircle, FileText, Upload, ArrowRight } from "lucide-react";
import { caseSessionTime, type CaseSessionRow } from "@/lib/case/caseSessionTime";
import { centralDateTimeInput, formatCentralDate, formatCentralDateTime, formatSessionDate } from "@/lib/timezone";
import { getBookingsForCases } from "@/lib/slotBookingData";
import { paymentDueAt } from "@/lib/slotBooking";
import { getInvoicePaymentsForCases, getPaymentsUnderway } from "@/lib/invoicePaymentData";
import { getInvoiceTotalsForCases } from "@/lib/invoiceData";
import { depositMarkerCounts } from "@/lib/invoicePayment";
import { depositCentsFor, type PaymentPlan } from "@/lib/paymentSchedule";
import { onlinePaymentEnabled } from "@/lib/stripe";
import CasePaymentPrompt, { CasePaymentBadge, type CasePayment } from "@/components/CasePaymentPrompt";
import { describeSlot, type TimeSlot } from "@/lib/requesteeTimeSlots";
import { SUPPORT_EMAIL } from "@/lib/legal-constants";
import { TEXAS_COUNTIES } from "@/lib/constants/texas-counties";
import {
  deliveryModeLabel,
  isOffline,
  normalizeDeliveryMode,
} from "@/lib/case/deliveryMode";
import { baseRatePerHourCents, formatCents } from "@/lib/receipt-pricing";
import {
  requestAgain,
  respondToSchedule,
  updateCase,
} from "@/app/dashboard/requestee/actions/caseUpdates";

/**
 * Whether this case is already attached to a session, which freezes its format.
 * Reads the `session_cases` rows joined onto the case query.
 */
function isCaseScheduled(c: Case): boolean {
  const rows = c.session_cases as { session_id?: string | null }[] | null | undefined;
  return Array.isArray(rows) && rows.length > 0;
}

/**
 * When the case runs, once it is in a session, from the same joined rows. Its
 * admin_scheduled_at is then the time the case ENDS, which this page showed as
 * the session date and time.
 */
function sessionTimeOf(c: Case) {
  return caseSessionTime(c.session_cases as CaseSessionRow[] | null | undefined);
}

// Define a proper interface for your case object to replace 'any'
interface Case {
  id: string;
  title: string;
  description: string;
  scheduled_at: string | null;
  admin_scheduled_at: string | null;
  schedule_status: string | null;
  parent_case_id: string | null;
  admin_status?: string | null;
  rejection_reason?: string | null;
  [key: string]: unknown; // Allow for dynamic fields from Supabase
}

type RequesteeDashboardProps = {
  searchParams?: Promise<{
    tab?: string;
    /**
     * "delete-refused": the database refused a Permanently Delete.
     * "hours-full": an edit asked for more hours than the case's time slot has left.
     */
    notice?: string;
  }>;
};

export default async function RequesteeDashboard({
  searchParams,
}: RequesteeDashboardProps) {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) redirect("/auth/login");
  if (user.user_metadata?.role !== "requestee") redirect("/dashboard");

  /* ===========================
    AUTO-MOVE EXPIRED SCHEDULED CASES
  =========================== */

  const nowIso = new Date().toISOString();

  // Move any current case whose admin-scheduled datetime has passed to "previous"
  const { data: expiredCases, error: expiredError } = await supabase
    .from("cases")
    .update({
      status: "previous",
    })
    .eq("user_id", user.id)
    .eq("status", "current")
    .not("admin_scheduled_at", "is", null)
    .lte("admin_scheduled_at", nowIso)
    .select("id");

  if (expiredError) {
    console.error("Error moving expired cases:", expiredError.message);
  }

  if (expiredCases?.length) {
    console.log("Moved expired cases to previous:", expiredCases);
  }
  
  /* ===========================
      TAB HANDLING
      =========================== */
  const resolvedSearchParams = await searchParams;

  if (!resolvedSearchParams?.tab) {
    redirect("/dashboard/requestee/home");
  }

  const tab: "current" | "approved" | "previous" =
    resolvedSearchParams?.tab === "approved"
      ? "approved"
      : resolvedSearchParams?.tab === "previous"
      ? "previous"
      : "current";
  // Shown on the Past tab after a refused delete. The Past tab's forms carry it,
  // so their actions know there is a notice to clear.
  const deleteRefused = tab === "previous" && resolvedSearchParams?.notice === "delete-refused";
  const hoursFull = tab === "current" && resolvedSearchParams?.notice === "hours-full";

  /* ===========================
      FETCH CASES (UPDATED QUERY)
      =========================== */
  // `session_cases` rides along so the edit form knows whether the format is
  // still changeable — once a case is scheduled its mode is frozen (a database
  // trigger enforces it), because flipping it would move an in-flight session
  // between price and payout regimes. Its times and session date say when the
  // case runs.
  let caseQuery = supabase
    .from("cases")
    .select(`*, case_documents (id), session_cases (session_id, start_time, end_time, sessions (session_date))`)
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });

  if (tab === "current") {
    caseQuery = caseQuery
      .eq("status", "current")
      .in("admin_status", ["all", "rejected"]);
  }

  if (tab === "approved") {
    caseQuery = caseQuery
      .in("admin_status", ["approved", "submitted"])
      .eq("status", "current");
  }

  if (tab === "previous") {
    caseQuery = caseQuery.eq("status", "previous");
  }

  const { data: cases } = await caseQuery;

  const caseIds = (cases ?? []).map((c) => c.id as string);
  // The time slot each case holds, and which cases have paid for one. Read with
  // the service role, but only for the cases above, which the query already
  // limits to this firm's own.
  const heldSlotByCase = new Map<string, TimeSlot>();
  const paidCaseIds = new Set<string>();
  // A deposit paid by check is on the booking; one paid online is a payment row.
  const depositPaidCaseIds = new Set<string>();
  // The invoice totals, for the deposit amount on the badge. Unreadable, the
  // badge just says "Deposit due" without a number; the invoice page has it.
  let invoiceTotals = new Map<string, number>();
  try {
    const [bookings, totals] = await Promise.all([
      getBookingsForCases(caseIds),
      getInvoiceTotalsForCases(caseIds),
    ]);
    invoiceTotals = totals;
    for (const [bookedCaseId, booking] of bookings) {
      if (booking.slot) heldSlotByCase.set(bookedCaseId, booking.slot);
      if (booking.paid_at) paidCaseIds.add(bookedCaseId);
      if (depositMarkerCounts(booking)) depositPaidCaseIds.add(bookedCaseId);
    }
  } catch (err) {
    console.error("[requestee dashboard] bookings failed:", err);
  }

  // Payments already on their way, and deposits paid online, so those cases
  // aren't asked to pay again. Unreadable, a case just shows its due date and
  // Pay; the invoice page says the rest.
  const [paymentsUnderway, paymentRows] = await Promise.all([
    getPaymentsUnderway(caseIds).catch((err) => {
      console.error("[requestee dashboard] payments failed:", err);
      return new Map<string, "processing" | "review">();
    }),
    getInvoicePaymentsForCases(caseIds).catch((err) => {
      console.error("[requestee dashboard] payment rows failed:", err);
      return new Map<string, { status: string; payment_type: string }[]>();
    }),
  ]);
  for (const [caseId, rows] of paymentRows) {
    if (rows.some((p) => p.status === "succeeded" && (p.payment_type ?? "full") !== "balance")) {
      depositPaidCaseIds.add(caseId);
    }
  }
  const payOnline = onlinePaymentEnabled();
  const nowMs = Date.now();
  // Where each case's payment stands: the badge by its name and the box under it.
  // Old rows have no payment_plan: they were billed on the focus-group day.
  const paymentOf = (c: Case): CasePayment => {
    const total = invoiceTotals.get(c.id);
    const plan = (c.payment_plan as PaymentPlan | undefined) ?? "scheduled";
    return {
      dueAt: paymentDueAt({ slot: heldSlotByCase.get(c.id), sessionDate: sessionTimeOf(c)?.sessionDate }),
      paid: paidCaseIds.has(c.id),
      rejected: c.admin_status === "rejected",
      approved: c.admin_status === "approved" || c.admin_status === "submitted",
      paymentPlan: plan,
      depositPaid: depositPaidCaseIds.has(c.id),
      depositCents: total === undefined ? undefined : depositCentsFor(total),
      underway: paymentsUnderway.get(c.id) ?? null,
      nowMs,
    };
  };


  /* ===========================
      SERVER ACTIONS
      =========================== */

  async function softDeleteCase(formData: FormData) {
    "use server";

    const caseId = formData.get("case_id") as string;
    const supabase = await createClient();
    const { data: { user: activeUser } } = await supabase.auth.getUser();
    if (!activeUser) return;

    await supabase
      .from("cases")
      .update({
        status: "previous",
        deleted_at: new Date().toISOString(),
      })
      .eq("id", caseId)
      .eq("user_id", activeUser.id)
      // What the Requested tab offers it on. Once a case is approved the firm
      // contacts us instead: archiving it would drop it from the admin's view
      // of the firm's cases and from the lineage of later ones.
      .eq("status", "current")
      .in("admin_status", ["all", "rejected"]);

    revalidatePath("/dashboard/requestee");
  }

  async function restoreCase(formData: FormData) {
    "use server";

    const caseId = formData.get("case_id") as string;
    const supabase = await createClient();
    const { data: { user: activeUser } } = await supabase.auth.getUser();
    if (!activeUser) return;

    await supabase
      .from("cases")
      .update({
        status: "current",
        deleted_at: null,
      })
      .eq("id", caseId)
      .eq("user_id", activeUser.id)
      // What the Past tab offers it on: an archived case whose preferred date
      // hasn't passed.
      .eq("status", "previous")
      .or(`scheduled_at.is.null,scheduled_at.gt."${new Date().toISOString()}"`);

    revalidatePath("/dashboard/requestee");
    // Clear a notice from an earlier refused delete. Otherwise stay put: a
    // redirect remounts the page, and every card would load its data again.
    if (formData.get("notice")) redirect("/dashboard/requestee?tab=previous", RedirectType.replace);
  }

  async function permanentDeleteCase(formData: FormData) {
    "use server";

    const caseId = formData.get("case_id") as string;
    const supabase = await createClient();
    const { data: { user: activeUser } } = await supabase.auth.getUser();
    if (!activeUser) return;

    const { error } = await supabase
      .from("cases")
      .delete()
      .eq("id", caseId)
      .eq("user_id", activeUser.id)
      .eq("status", "previous");

    revalidatePath("/dashboard/requestee");

    // The database refuses some deletes: a case with a paid time-slot booking,
    // whose payment record would go with it, or one other rows still point at.
    // Say so, rather than leave the button looking as if it did nothing.
    if (error) {
      console.error("[requestee dashboard] delete refused:", error.message);
      redirect("/dashboard/requestee?tab=previous&notice=delete-refused", RedirectType.replace);
    }
    // A delete that works clears an earlier notice. Otherwise stay put: a
    // redirect remounts the page, and every card would load its data again.
    if (formData.get("notice")) redirect("/dashboard/requestee?tab=previous", RedirectType.replace);
  }

  // Editing a requested case, answering a proposed time and Request Again are in
  // actions/caseUpdates.ts, which checks the case's state as well as its owner.

  /* ===========================
      UI
      =========================== */

  return (
    <div className="flex min-h-screen flex-col bg-muted/10 font-sans lg:flex-row">
      <RequesteeSidebar activeTab={tab} />

      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="max-w-5xl mx-auto px-4 py-8 sm:px-6 sm:py-12 lg:px-8">
          <div className="flex flex-col gap-4 mb-8 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <h1 className="text-3xl font-bold tracking-tight capitalize">
                {tab === "current" ? "Requested Cases" : tab} Focus Groups
              </h1>
              <p className="text-muted-foreground mt-2">
                {tab === "current"
                  ? "Cases you've submitted are awaiting admin review. You'll be notified once approved."
                  : tab === "approved"
                  ? "Your cases have been approved. Once the admin assigns a session date, you'll need to confirm your availability."
                  : "Cases from completed sessions. You can restore a case or request a follow-up."}
              </p>
            </div>
            
            {tab === "current" && (
                <div className="hidden md:block">
                     <Badge variant="outline" className="text-sm py-1 px-3 bg-white">
                        {cases?.length || 0} Active Cases
                     </Badge>
                </div>
            )}
          </div>

          {hoursFull && (
            <div
              role="alert"
              className="mb-6 flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                Your changes weren&apos;t saved: the time your case holds doesn&apos;t have that many hours free.
                To ask for more hours, change or cancel the case&apos;s time on its page first, or email us at{" "}
                <a href={`mailto:${SUPPORT_EMAIL}`} className="font-medium underline">
                  {SUPPORT_EMAIL}
                </a>
                .
              </p>
            </div>
          )}

          {deleteRefused && (
            <div
              role="alert"
              className="mb-6 flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                That case couldn&apos;t be deleted. Our team can remove it for you: email us at{" "}
                <a href={`mailto:${SUPPORT_EMAIL}`} className="font-medium underline">
                  {SUPPORT_EMAIL}
                </a>
                .
              </p>
            </div>
          )}

          {!cases?.length && (
            <div className="flex flex-col items-center justify-center p-12 text-center border-2 border-dashed rounded-xl bg-card/50">
                <div className="h-12 w-12 rounded-full bg-muted flex items-center justify-center mb-4">
                    <FileText className="h-6 w-6 text-muted-foreground" />
                </div>
              <h3 className="text-lg font-semibold">No cases here yet</h3>
              <p className="text-muted-foreground mt-1">
                {tab === "current"
                  ? "Submit a new case using the sidebar to get started."
                  : tab === "approved"
                  ? "Cases approved by the admin will appear here, waiting for a session date."
                  : "Completed sessions will appear here once a case has been presented."}
              </p>
            </div>
          )}

          <div className="grid gap-6">
            {(cases as Case[] | null)?.map((c) => (
              <Card key={c.id} className="overflow-hidden border-muted shadow-sm hover:shadow-md transition-shadow">
                <CardHeader className="bg-muted/10 pb-4">
                    <div className="flex justify-between items-start">
                        <div className="flex-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                              <Link href={`/dashboard/requestee/${c.id}`} className="hover:underline underline-offset-4">
                                <CardTitle className="text-xl">{c.title}</CardTitle>
                              </Link>
                              <CasePaymentBadge {...paymentOf(c)} />
                            </div>
                            <CardDescription className="line-clamp-2 mt-1">
                                {c.description}
                            </CardDescription>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {/* Format is on the card, not buried in the edit
                              panel — it is the single biggest driver of what
                              this case costs. */}
                          <Badge
                            variant="outline"
                            className={`font-medium ${
                              isOffline(c.delivery_mode)
                                ? "border-green-300 text-green-700 bg-green-50"
                                : "border-blue-300 text-blue-700 bg-blue-50"
                            }`}
                          >
                            {deliveryModeLabel(c.delivery_mode)}
                          </Badge>
                          <CaseVideoGuide focusGroupType={c.focus_group_type as string | null | undefined} />
                          {c.admin_status === "rejected" ? (
                            <Badge variant="destructive" className="font-medium">
                              Rejected
                            </Badge>
                          ) : (c.admin_scheduled_at || c.scheduled_at) ? (
                            <Badge variant="secondary" className="flex items-center gap-1.5 font-medium">
                                <Calendar className="h-3 w-3" />
                                {(() => {
                                  const sessionTime = sessionTimeOf(c);
                                  return sessionTime
                                    ? formatSessionDate(sessionTime.sessionDate, "short")
                                    : formatCentralDate(c.admin_scheduled_at || c.scheduled_at);
                                })()}
                            </Badge>
                          ) : null}
                          {heldSlotByCase.has(c.id) && (
                            <Badge variant="outline" className="font-medium">
                              Time held: {describeSlot(heldSlotByCase.get(c.id)!)}
                            </Badge>
                          )}
                        </div>
                    </div>
                </CardHeader>
                
                <CardContent className="pt-6">
                  {/* APPROVED AREA */}
                  {tab === "approved" && (() => {
                    return (
                    <div className="space-y-6">
                      {/* Participant History — current case */}
                      <div className="bg-slate-50/50 rounded-lg p-4 border">
                        <h4 className="text-sm font-semibold mb-3 flex items-center gap-2">
                          <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                            <circle cx="9" cy="7" r="4" />
                            <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                          </svg>
                          Participant History
                        </h4>
                        <CaseParticipantSummary caseId={c.id} />
                      </div>

                      {/* Case lineage tree with participants */}
                      <div className="bg-slate-50/50 rounded-lg p-4 border">
                        <RequesteeParticipantHistory caseId={c.id} currentCaseId={c.id} />
                      </div>

                      <div>
                        <h4 className="text-sm font-semibold mb-3 flex items-center gap-2">
                          <Upload className="h-4 w-4" />
                          Case Documents
                        </h4>
                        <div className="bg-muted/30 rounded-lg p-4 border border-dashed">
                          <CaseDocumentUploader caseId={c.id} />
                        </div>
                      </div>

                      <div className="border border-slate-200 rounded-2xl bg-white p-5 shadow-sm">
                        <DriveLinkEditor caseId={c.id} initialDriveLink={c.drive_link as string | null} />
                      </div>

                    <div className="space-y-4">
                        <div className="flex items-center gap-2 p-3 bg-green-500/10 text-green-700 rounded-lg border border-green-500/20">
                            <AlertCircle className="h-4 w-4" />
                            <span className="text-sm font-medium">Admin approved this case — a session will be scheduled for you.</span>
                        </div>

                      {/* Reschedule / pending-confirmation notice */}
                      {(c.schedule_status === null || c.schedule_status === "pending") &&
                        c.admin_scheduled_at && (
                          <div className="flex items-center gap-2 p-3 bg-amber-50 text-amber-800 rounded-lg border border-amber-200">
                            <Clock className="h-4 w-4 shrink-0" />
                            <span className="text-sm font-medium">
                              The admin has scheduled a session for this case. Please accept or reject the date below.
                            </span>
                          </div>
                        )}

                      {/* Admin scheduled date: when the case runs once it is in a
                          session, and the admin's proposed time before that */}
                      {c.admin_scheduled_at && (() => {
                        const sessionTime = sessionTimeOf(c);
                        return (
                        <div className="flex items-center justify-between p-4 border rounded-lg bg-card">
                            <div className="flex items-center gap-3">
                                <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center text-primary">
                                    <Calendar className="h-5 w-5" />
                                </div>
                                <div>
                                    <p className="text-sm font-medium">
                                        {sessionTime ? "Scheduled Session" : "Proposed Session Time"}
                                    </p>
                                    <p className="text-xs text-muted-foreground">
                                        {sessionTime
                                          ? `${formatSessionDate(sessionTime.sessionDate)}${sessionTime.time ? `, ${sessionTime.time}` : ""}`
                                          : formatCentralDateTime(c.admin_scheduled_at)}
                                    </p>
                                </div>
                            </div>
                            <Badge variant={c.schedule_status === "accepted" ? "default" : c.schedule_status === "rejected" ? "destructive" : "outline"} className="capitalize">
                                {c.schedule_status === "accepted"
                                  ? "Confirmed"
                                  : c.schedule_status === "rejected"
                                  ? "Rejected"
                                  : "Awaiting Your Response"}
                            </Badge>
                        </div>
                        );
                      })()}

                      {(c.schedule_status === null ||
                        c.schedule_status === "pending") &&
                        c.admin_scheduled_at && (
                          <div className="flex gap-3 pt-2">
                            <form action={respondToSchedule}>
                              <input type="hidden" name="caseId" value={c.id} />
                              <input type="hidden" name="response" value="accepted" />
                              <Button size="sm" className="bg-green-600 hover:bg-green-700">
                                Confirm Attendance
                              </Button>
                            </form>

                            <form action={respondToSchedule}>
                              <input type="hidden" name="caseId" value={c.id} />
                              <input type="hidden" name="response" value="rejected" />
                              <Button size="sm" variant="destructive">
                                Decline
                              </Button>
                            </form>
                          </div>
                        )}

                      <CasePaymentPrompt caseId={c.id} payOnline={payOnline} {...paymentOf(c)} />

                    </div>
                    </div>
                    );
                  })()}

                  {/* CURRENT */}
                  {tab === "current" && (
                    <div className="space-y-6">
                      {/* Rejection banner */}
                      {c.admin_status === "rejected" && (
                        <div className="space-y-4">
                          <div className="flex items-start gap-3 p-4 bg-red-50 text-red-800 rounded-lg border border-red-200">
                            <AlertCircle className="h-5 w-5 mt-0.5 shrink-0 text-red-600" />
                            <div className="flex-1">
                              <p className="text-sm font-semibold">This case has been rejected by the admin.</p>
                              {c.rejection_reason && (
                                <div className="mt-2 p-3 bg-white/70 rounded border border-red-100">
                                  <p className="text-xs font-medium uppercase tracking-wide text-red-600 mb-1">Reason</p>
                                  <p className="text-sm text-red-900">{c.rejection_reason}</p>
                                </div>
                              )}
                            </div>
                          </div>
                          <form action={requestAgain}>
                            <input type="hidden" name="case_id" value={c.id} />
                            <Button size="sm" className="bg-primary hover:bg-primary/90">
                              Request Again
                            </Button>
                          </form>
                        </div>
                      )}

                      <div>
                        <h4 className="text-sm font-semibold mb-3 flex items-center gap-2">
                            <Upload className="h-4 w-4" />
                            Case Documents
                        </h4>
                        <div className="bg-muted/30 rounded-lg p-4 border border-dashed">
                            <CaseDocumentUploader caseId={c.id} />
                        </div>
                      </div>

                      <div className="border border-slate-200 rounded-2xl bg-white p-5 shadow-sm">
                        <DriveLinkEditor caseId={c.id} initialDriveLink={c.drive_link as string | null} />
                      </div>

                      <details className="group">
                        <summary className="cursor-pointer text-sm font-medium text-primary hover:underline flex items-center gap-2 select-none">
                            <span>Edit Case Details</span>
                        </summary>

                        <div className="pt-4 animate-in slide-in-from-top-2 duration-300">
                             <form action={updateCase} className="space-y-4 border p-4 rounded-lg bg-card">
                                <input type="hidden" name="case_id" value={c.id} />

                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Title</label>
                                    <Input
                                        name="title"
                                        defaultValue={c.title}
                                        required
                                    />
                                </div>

                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Description</label>
                                    <Textarea
                                        name="description"
                                        defaultValue={c.description}
                                        className="min-h-[100px]"
                                    />
                                </div>

                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Type of Case</label>
                                    <select
                                        name="case_type"
                                        defaultValue={(c.case_type as string | null) ?? ""}
                                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                                    >
                                        <option value="">Select case type...</option>
                                        <option value="Criminal Cases">Criminal Cases</option>
                                        <option value="Personal Injury">Personal Injury</option>
                                        <option value="Civil Cases">Civil Cases</option>
                                        <option value="Administrative Cases">Administrative Cases</option>
                                        <option value="Constitutional Cases">Constitutional Cases</option>
                                        <option value="Family Law Cases">Family Law Cases</option>
                                        <option value="Bankruptcy Cases">Bankruptcy Cases</option>
                                    </select>
                                </div>

                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Number of Hours Requested</label>
                                    <Input
                                        type="number"
                                        name="hours_requested"
                                        min={1}
                                        placeholder="1"
                                        defaultValue={(c.hours_requested as number | null) ?? ""}
                                    />
                                </div>

                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Type of Focus Group</label>
                                    <select
                                        name="focus_group_type"
                                        defaultValue={(c.focus_group_type as string | null) ?? ""}
                                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                                    >
                                        <option value="">Select focus group type...</option>
                                        <option value="Narrative Type">Narrative Type</option>
                                        <option value="Opening Statement">Opening Statement</option>
                                        <option value="Other">Other</option>
                                    </select>
                                </div>

                                {/* FORMAT — editable only until the case is
                                    scheduled. After that the session is built
                                    around it: a venue or a Zoom link, and a
                                    participant rate people have accepted on. */}
                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Format</label>
                                    {isCaseScheduled(c) ? (
                                        <>
                                            <p className="flex h-10 w-full items-center rounded-md border border-input bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
                                                {deliveryModeLabel(c.delivery_mode)}
                                                {isOffline(c.delivery_mode) ? " — venue to be confirmed" : " — over Zoom"}
                                            </p>
                                            <p className="text-xs text-muted-foreground">
                                                Locked: this case is already scheduled into a session. Contact us if the
                                                format needs to change.
                                            </p>
                                        </>
                                    ) : (
                                        <>
                                            <select
                                                name="delivery_mode"
                                                defaultValue={normalizeDeliveryMode(c.delivery_mode)}
                                                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                                            >
                                                <option value="online">
                                                    Online — {formatCents(baseRatePerHourCents("online"))}/hr
                                                </option>
                                                <option value="offline">
                                                    In-Person — {formatCents(baseRatePerHourCents("offline"))}/hr
                                                </option>
                                            </select>
                                            <p className="text-xs text-muted-foreground">
                                                In-person focus groups are drawn from the county named below, since
                                                participants have to travel to the venue.
                                            </p>
                                        </>
                                    )}
                                </div>

                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">What county is your pending case in?</label>
                                    <Input
                                        name="county"
                                        list={`counties-${c.id}`}
                                        placeholder="Start typing county..."
                                        defaultValue={(c.county as string | null) ?? ""}
                                    />
                                    <datalist id={`counties-${c.id}`}>
                                        {TEXAS_COUNTIES.map((county: string) => (
                                            <option key={county} value={county} />
                                        ))}
                                    </datalist>
                                </div>

                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Do you prefer participants from your county?</label>
                                    <select
                                        name="participants_from_county"
                                        defaultValue={(c.participants_from_county as string | null) ?? ""}
                                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                                    >
                                        <option value="">Select...</option>
                                        <option value="Yes">Yes</option>
                                        <option value="No">No</option>
                                    </select>
                                </div>

                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Session Completion Timeframe</label>
                                    <select
                                        name="session_completion_timeframe"
                                        defaultValue={(c.session_completion_timeframe as string | null) ?? ""}
                                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                                    >
                                        <option value="">Select a timeframe...</option>
                                        <option value="Within a Week">Within a Week</option>
                                        <option value="Within 2 Weeks">Within 2 Weeks</option>
                                        <option value="Within a Month">Within a Month</option>
                                        <option value="Within 3 Months">Within 3 Months</option>
                                    </select>
                                </div>

                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Preferred Day of the Week</label>
                                    <select
                                        name="preferred_day"
                                        defaultValue={(c.preferred_day as string | null) ?? ""}
                                        className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                                    >
                                        <option value="">No preference</option>
                                        <option value="Monday">Monday</option>
                                        <option value="Tuesday">Tuesday</option>
                                        <option value="Wednesday">Wednesday</option>
                                        <option value="Thursday">Thursday</option>
                                        <option value="Friday">Friday</option>
                                        <option value="Saturday">Saturday</option>
                                        <option value="Sunday">Sunday</option>
                                    </select>
                                </div>

                                <div className="space-y-2">
                                    <label className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Schedule (Central Time)</label>
                                    {/* Central Time both ways: updateCase reads it as Central. This
                                        renders on the server, whose zone is UTC, so the old prefill
                                        showed UTC and saving stored the typed time as UTC. */}
                                    <Input
                                        type="datetime-local"
                                        name="scheduled_at"
                                        defaultValue={centralDateTimeInput(c.scheduled_at)}
                                    />
                                </div>

                                <div className="pt-2">
                                    <Button size="sm">Save Changes</Button>
                                </div>
                            </form>
                        </div>
                      </details>
                    </div>
                  )}

                  {/* PREVIOUS */}
                  {tab === "previous" && (
                    <div className="flex flex-col gap-6 pt-2">
                      {/* Participant History — current case */}
                      <div className="bg-slate-50/50 rounded-lg p-4 border">
                        <h4 className="text-sm font-semibold mb-3 flex items-center gap-2">
                          <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                            <circle cx="9" cy="7" r="4" />
                            <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                          </svg>
                          Participant History
                        </h4>
                        <CaseParticipantSummary caseId={c.id} />
                      </div>

                      {/* Case lineage tree with participants */}
                      <div className="bg-slate-50/50 rounded-lg p-4 border">
                        <RequesteeParticipantHistory caseId={c.id} currentCaseId={c.id} />
                      </div>

                      <div>
                        <h4 className="text-sm font-semibold mb-3 flex items-center gap-2">
                          <Upload className="h-4 w-4" />
                          Case Documents
                        </h4>
                        <div className="bg-muted/30 rounded-lg p-4 border border-dashed">
                          <CaseDocumentUploader caseId={c.id} />
                        </div>
                      </div>

                      <div className="border border-slate-200 rounded-2xl bg-white p-5 shadow-sm">
                        <DriveLinkEditor caseId={c.id} initialDriveLink={c.drive_link as string | null} />
                      </div>

                      <div className="flex items-center gap-3">
                      {/* Restore only if not expired */}
                      {(!c.scheduled_at ||
                        new Date(c.scheduled_at).getTime() > Date.now()) && (
                        <form action={restoreCase}>
                          <input type="hidden" name="case_id" value={c.id} />
                          {deleteRefused && <input type="hidden" name="notice" value="delete-refused" />}
                          <Button size="sm" variant="outline" className="text-blue-600 hover:text-blue-700 hover:bg-blue-50">
                            Restore Case
                          </Button>
                        </form>
                      )}

                      {paidCaseIds.has(c.id) || depositPaidCaseIds.has(c.id) ? (
                        <p className="text-sm text-muted-foreground">
                          This case has a paid focus group booking. To delete it, email us at{" "}
                          <a href={`mailto:${SUPPORT_EMAIL}`} className="font-medium text-primary hover:underline">
                            {SUPPORT_EMAIL}
                          </a>
                          .
                        </p>
                      ) : (
                        <form action={permanentDeleteCase}>
                          <input type="hidden" name="case_id" value={c.id} />
                          {deleteRefused && <input type="hidden" name="notice" value="delete-refused" />}
                          <Button size="sm" variant="outline" className="text-red-600 hover:text-red-700 hover:bg-red-50 border-red-200">
                              Permanently Delete
                          </Button>
                        </form>
                      )}
                      </div>

                      <div className="flex items-center gap-3 p-3 bg-slate-50 rounded-lg border">
                        <Button
                          asChild
                          size="sm"
                          variant="default"
                          className="bg-primary hover:bg-primary/90 flex items-center gap-2"
                        >
                          <Link href={`/dashboard/requestee/new?parent_id=${c.id}`}>
                            Request Follow-up
                            <ArrowRight className="h-4 w-4" />
                          </Link>
                        </Button>
                      </div>
                    </div>
                  )}
                  
                  <div className="mt-6 pt-6 border-t flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                       <CaseActions
                        tab={tab}
                        caseId={c.id}
                        isExpired={
                        !!c.scheduled_at &&
                        new Date(c.scheduled_at).getTime() < Date.now()
                        }
                    />
                      <Button asChild size="sm" variant="outline">
                        <Link href={`/dashboard/requestee/${c.id}`}>View Details</Link>
                      </Button>
                    </div>

                     {tab === "current" && (
                        <form action={softDeleteCase}>
                            <input type="hidden" name="case_id" value={c.id} />
                            <Button size="sm" variant="ghost" className="text-muted-foreground hover:text-destructive">
                                Move to Archive
                            </Button>
                        </form>
                     )}
                  </div>

                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}