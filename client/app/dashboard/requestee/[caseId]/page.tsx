import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import RequesteeSidebar from "@/components/RequesteeSidebar";
import CaseDocumentUploader from "@/components/CaseDocumentUploader";
import DriveLinkEditor from "@/components/DriveLinkEditor";
import CaseFilterEditor from "@/components/CaseFilterEditor";
import RequesteeParticipantHistory from "@/components/RequesteeParticipantHistory";
import AddParticipantRequestee from "@/components/AddParticipantRequestee";
import ReceiptPricingPreview from "@/components/ReceiptPricingPreview";
import CaseDiscountControl from "@/components/CaseDiscountControl";
import { getCaseDiscountState } from "@/lib/caseDiscountData";
import { syncInvoice } from "@/lib/invoiceData";
import { getInvoicePayments } from "@/lib/invoicePaymentData";
import { onlinePaymentBlock, type InvoicePaymentRow } from "@/lib/invoicePayment";
import type { PaymentKind } from "@/lib/paymentSchedule";
import { onlinePaymentEnabled } from "@/lib/stripe";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import BackButton from "@/components/BackButton";
import { presenterDiscountFor } from "@/lib/presenterDiscountServer";
import CasePaymentsSummary from "@/components/CasePaymentsSummary";
import CaseTimeSlotCard from "@/components/CaseTimeSlotCard";
import { caseSessionTime, type CaseSessionRow } from "@/lib/case/caseSessionTime";
import { formatCentralDate, formatCentralDateTime, formatSessionDate } from "@/lib/timezone";
import { CaseFilters } from "@/lib/filter-utils";
import { deliveryModeLabel, isOffline } from "@/lib/case/deliveryMode";
import { baseRatePerHourCents, billableMinutes, formatCents } from "@/lib/receipt-pricing";
import { formatMinutes } from "@/lib/case/paidTime";
import {
  Calendar,
  Clock,
  Users,
  FileText,
  Upload,
  LinkIcon,
  AlertCircle,
  Briefcase,
  CreditCard,
  Hourglass,
  MapPin,
  Receipt,
  UserCheck,
  Video,
} from "lucide-react";

export default async function RequesteeCaseDetailPage({
  params,
}: {
  params: Promise<{ caseId: string }>;
}) {
  const supabase = await createClient();
  const { caseId } = await params;

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) redirect("/auth/login");
  if (user.user_metadata?.role !== "requestee") redirect("/dashboard");

  const { data: c } = await supabase
    .from("cases")
    .select(`
      id, title, description, status, admin_status, schedule_status,
      scheduled_at, admin_scheduled_at, session_completion_timeframe, preferred_day,
      documentation_type, filters, created_at, parent_case_id, hours_requested, billed_minutes,
      case_type, focus_group_type, county, participants_from_county, delivery_mode,
      firm_presents,
      session_cases (start_time, end_time, sessions (session_date))
    `)
    .eq("id", caseId)
    .eq("user_id", user.id)
    .single();

  // Check if this case has a session (for Add Participant button)
  let hasSession = false;
  if (c) {
    const { data: sessionCaseRow } = await supabase
      .from("session_cases")
      .select("session_id")
      .eq("case_id", caseId)
      .limit(1)
      .maybeSingle();
    hasSession = !!sessionCaseRow?.session_id;
  }


  if (!c) {
    return (
      <div className="flex min-h-screen flex-col bg-muted/10 lg:flex-row">
        <RequesteeSidebar activeTab="current" />
        <main className="min-w-0 flex-1 flex items-center justify-center p-6">
          <p className="text-muted-foreground">Case not found.</p>
        </main>
      </div>
    );
  }

  const { status, admin_status, schedule_status } = c;

  // The query above only returns the firm's own case, so its discount can be
  // read with the service role. Unreadable, the receipt shows no discount and
  // the promo code box says so.
  const discountState = await getCaseDiscountState(c.id).catch((err) => {
    console.error("[requestee case page] couldn't read the discount:", err);
    return null;
  });

  const backTab =
    status === "previous"
      ? "previous"
      : admin_status === "all"
      ? "current"
      : "approved";

  const filters = c.filters as CaseFilters | null;
  // The invoice is linked once the case is approved.
  const hasInvoice = admin_status === "approved" || admin_status === "submitted";
  // The query above only returns the firm's own case, so its invoice can be
  // read with the service role. Any read failing only hides the payments box or
  // the Pay button; the case page itself still renders.
  const payOnline = onlinePaymentEnabled();
  const [invoiceData, payments] = hasInvoice
    ? await Promise.all([
        syncInvoice(c.id).catch((err) => {
          console.error("[requestee case page] couldn't read the invoice:", err);
          return null;
        }),
        payOnline
          ? getInvoicePayments(c.id).catch((err): InvoicePaymentRow[] | null => {
              console.error("[requestee case page] couldn't read online payments:", err);
              return null;
            })
          : null,
      ])
    : [null, null];
  const invoice = invoiceData?.invoice ?? null;
  // Paying happens on the invoice page, so the firm sees what it's paying for
  // first. The button is offered on exactly the terms that page would take
  // payment: the same invoice view and payments, and the same
  // onlinePaymentBlock for the installment that's next.
  let canPayOnline = false;
  // Says what the button pays, like the invoice page's buttons.
  let payLabel = "Pay invoice";
  if (invoice && payments) {
    // The 30/70 plan asks for the deposit until it's in, then the balance;
    // the pay-in-full plan and legacy one-payment invoices ask for it all.
    const nextKind: PaymentKind =
      invoice.paymentPlan === "deposit" ? (invoice.depositPaid ? "balance" : "deposit") : "full";
    canPayOnline = onlinePaymentBlock(invoice, payments, nextKind) === null;
    payLabel =
      nextKind === "deposit"
        ? "Pay deposit (30%)"
        : nextKind === "balance"
          ? "Pay balance"
          : invoice.paidCents > 0
            ? "Pay remaining balance"
            : invoice.paymentPlan === "full"
            ? "Pay in full"
            : "Pay invoice";
  }

  function StatusBadge() {
    if (status === "previous") return <Badge variant="secondary">Past</Badge>;
    if (admin_status === "all")
      return <Badge variant="outline" className="border-amber-400 text-amber-700 bg-amber-50">Awaiting Review</Badge>;
    return <Badge className="bg-green-600 text-white">Approved</Badge>;
  }

  function ScheduleBadge() {
    if (schedule_status === "accepted") return <Badge className="bg-green-600 text-white">Confirmed</Badge>;
    if (schedule_status === "rejected") return <Badge variant="destructive">Rejected</Badge>;
    if (schedule_status === "pending") return <Badge variant="outline" className="border-amber-400 text-amber-700">Pending</Badge>;
    return null;
  }


  return (
    <div className="flex min-h-screen flex-col bg-muted/10 font-sans lg:flex-row">
      <RequesteeSidebar activeTab={backTab} />

      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="max-w-4xl mx-auto px-4 py-8 space-y-6 sm:px-6 sm:py-10 lg:px-8">

          {/* BACK */}
          <BackButton
            href={`/dashboard/requestee?tab=${backTab}`}
            label={`Back to ${backTab === "current" ? "Requested" : backTab === "approved" ? "Approved" : "Past"} Cases`}
          />

          {/* TITLE + STATUS */}
          <div>
            <div className="flex items-center gap-2 flex-wrap mb-2">
              <StatusBadge />
              <ScheduleBadge />
              {hasInvoice && discountState?.paid && <Badge className="bg-green-600 text-white">Invoice paid</Badge>}
            </div>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <h1 className="text-3xl font-bold tracking-tight">{c.title}</h1>
              {/* Once approved, in person or online. A held time links to it from its own box too. */}
              {hasInvoice && (
                <div className="flex flex-wrap gap-2">
                  {canPayOnline && (
                    <Link href={`/invoice/${c.id}`} className={buttonVariants({ size: "sm" })}>
                      <CreditCard className="h-4 w-4" aria-hidden="true" />
                      {payLabel}
                    </Link>
                  )}
                  <Link
                    href={`/invoice/${c.id}`}
                    className={buttonVariants({ variant: "outline", size: "sm" })}
                  >
                    <Receipt className="h-4 w-4" aria-hidden="true" />
                    View invoice
                  </Link>
                </div>
              )}
            </div>
            <p className="text-sm text-muted-foreground mt-1">
              Created {formatCentralDate(c.created_at) ?? "—"}
            </p>
          </div>

          {/* PAYMENTS AND RECEIPTS: the same box the admin sees */}
          {invoice && <CasePaymentsSummary caseId={c.id} invoice={invoice} audience="firm" />}

          {/* META CARDS */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">

            <div className="bg-white border rounded-xl p-4 space-y-1">
              <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                <FileText className="h-3.5 w-3.5" /> Doc Type
              </p>
              <p className="text-sm font-semibold">{c.documentation_type ?? "—"}</p>
            </div>
            <div className="bg-white border rounded-xl p-4 space-y-1">
              <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                <Calendar className="h-3.5 w-3.5" /> Preferred Date
              </p>
              <p className="text-sm font-semibold">
                {formatCentralDate(c.scheduled_at) ?? "—"}
              </p>
            </div>
            <div className="bg-white border rounded-xl p-4 space-y-1">
              <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                <Clock className="h-3.5 w-3.5" /> Completion Timeframe
              </p>
              <p className="text-sm font-semibold">
                {c.session_completion_timeframe || "—"}
              </p>
            </div>
            {c.case_type && (
              <div className="bg-white border rounded-xl p-4 space-y-1">
                <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                  <Briefcase className="h-3.5 w-3.5" /> Type of Case
                </p>
                <p className="text-sm font-semibold">{c.case_type as string}</p>
              </div>
            )}
            {c.hours_requested != null && (
              <div className="bg-white border rounded-xl p-4 space-y-1">
                <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                  <Hourglass className="h-3.5 w-3.5" /> Hours Requested
                </p>
                <p className="text-sm font-semibold">{c.hours_requested as number}</p>
              </div>
            )}
            {/* Once staff record how long the focus group ran, that is what the
                invoice bills: to the minute, and never under one hour. */}
            {c.billed_minutes != null && (
              <div className="bg-white border rounded-xl p-4 space-y-1">
                <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                  <Hourglass className="h-3.5 w-3.5" /> Time Billed
                </p>
                <p className="text-sm font-semibold">
                  {formatMinutes(billableMinutes(c.hours_requested as number | null, c.billed_minutes as number))}
                </p>
                <p className="text-xs text-muted-foreground">
                  Your focus group ran {formatMinutes(c.billed_minutes as number)}.
                </p>
              </div>
            )}
            {c.focus_group_type && (
              <div className="bg-white border rounded-xl p-4 space-y-1">
                <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                  <Users className="h-3.5 w-3.5" /> Focus Group Type
                </p>
                <p className="text-sm font-semibold">{c.focus_group_type as string}</p>
              </div>
            )}
            {/* Always shown, unlike the fields around it: every case has a
                format, and leaving it out would read as online by omission. */}
            <div className="bg-white border rounded-xl p-4 space-y-1">
              <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                {isOffline(c.delivery_mode) ? (
                  <MapPin className="h-3.5 w-3.5" />
                ) : (
                  <Video className="h-3.5 w-3.5" />
                )}{" "}
                Format
              </p>
              <p className="text-sm font-semibold">
                {deliveryModeLabel(c.delivery_mode)}
                <span className="ml-1.5 font-normal text-muted-foreground">
                  ({formatCents(baseRatePerHourCents(c.delivery_mode as string | null))}/hr)
                </span>
              </p>
            </div>
            {c.county && (
              <div className="bg-white border rounded-xl p-4 space-y-1">
                <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                  <MapPin className="h-3.5 w-3.5" /> County
                </p>
                <p className="text-sm font-semibold">{c.county as string}</p>
              </div>
            )}
            {/* Always shown: every case has a presenter, and leaving it out would
                read as Texas Jury Study by omission. */}
            <div className="bg-white border rounded-xl p-4 space-y-1">
              <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                <UserCheck className="h-3.5 w-3.5" /> Who presents
              </p>
              <p className="text-sm font-semibold">
                {c.firm_presents ? "The firm's attorney" : "Texas Jury Study"}
              </p>
            </div>
            {c.participants_from_county && (
              <div className="bg-white border rounded-xl p-4 space-y-1">
                <p className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                  <UserCheck className="h-3.5 w-3.5" /> Participants from County
                </p>
                <p className="text-sm font-semibold">{c.participants_from_county as string}</p>
              </div>
            )}
          </div>

          {/* THE TIME SLOT THE FIRM HOLDS */}
          <CaseTimeSlotCard caseId={c.id} />

          {/* ADMIN SCHEDULED DATE: when the case runs once it is in a session
              (admin_scheduled_at is then its END), the proposed time before that */}
          {c.admin_scheduled_at && (() => {
            const sessionTime = caseSessionTime(c.session_cases as CaseSessionRow[] | null | undefined);
            return (
              <div className="bg-white border rounded-xl p-5 flex items-center gap-4">
                <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center text-primary shrink-0">
                  <Calendar className="h-5 w-5" />
                </div>
                <div className="flex-1">
                  <p className="text-sm font-semibold">
                    {sessionTime ? "Scheduled Session" : "Proposed Session Time"}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {sessionTime
                      ? `${formatSessionDate(sessionTime.sessionDate)}${sessionTime.time ? `, ${sessionTime.time}` : ""}`
                      : formatCentralDateTime(c.admin_scheduled_at)}
                  </p>
                </div>
                <ScheduleBadge />
              </div>
            );
          })()}

          {/* DESCRIPTION */}
          <section className="bg-white border rounded-xl p-6 space-y-2">
            <h2 className="text-base font-semibold flex items-center gap-2">
              <FileText className="h-4 w-4 text-muted-foreground" /> Description
            </h2>
            <p className="text-sm text-slate-700 leading-relaxed whitespace-pre-wrap">{c.description}</p>
          </section>

          {/* DOCUMENTS */}
          <section className="bg-white border rounded-xl p-6 space-y-3">
            <h2 className="text-base font-semibold flex items-center gap-2">
              <Upload className="h-4 w-4 text-muted-foreground" /> Case Documents
            </h2>
            <CaseDocumentUploader caseId={c.id} />
          </section>

          {/* DRIVE LINKS */}
          <section className="bg-white border rounded-xl p-6 space-y-3">
            <h2 className="text-base font-semibold flex items-center gap-2">
              <LinkIcon className="h-4 w-4 text-muted-foreground" /> Drive Links
            </h2>
            <DriveLinkEditor caseId={c.id} />
          </section>

          {/* CASE LINEAGE & PARTICIPANTS */}
          <section className="bg-white border rounded-xl p-6 space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h2 className="text-base font-semibold flex items-center gap-2">
                <Users className="h-4 w-4 text-muted-foreground" /> Case Lineage & Participants
              </h2>
              <AddParticipantRequestee caseId={c.id} hasSession={hasSession} />
            </div>
            {!hasSession && (
              <p className="text-xs text-muted-foreground">
                A session must be scheduled by the admin before you can add participants.
              </p>
            )}
            <RequesteeParticipantHistory caseId={c.id} currentCaseId={c.id} />
          </section>

          {/* PARTICIPANT FILTERS */}
          <section className="bg-white border rounded-xl p-6 space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h2 className="text-base font-semibold flex items-center gap-2">
                <AlertCircle className="h-4 w-4 text-muted-foreground" /> Participant Filters
              </h2>
              {!c.admin_scheduled_at && (
                <span className="text-xs text-green-700 bg-green-50 border border-green-200 px-2 py-0.5 rounded-full">
                  Editable until a session is scheduled
                </span>
              )}
            </div>
            <CaseFilterEditor
              caseId={c.id}
              initialFilters={filters}
              locked={!!c.admin_scheduled_at}
            />
          </section>

          {/* PRICE AND PROMO CODE (non-previous cases). Gone once the invoice is
              paid: the payments box and the invoice have the figures then. */}
          {status !== "previous" && invoice?.status !== "paid" && (
            <section className="space-y-2">
              <ReceiptPricingPreview
                filters={filters}
                hoursRequested={c.hours_requested}
                billedMinutes={c.billed_minutes as number | null}
                deliveryMode={c.delivery_mode as string | null}
                discountPercent={discountState?.discount?.percentOff ?? null}
                presenterDiscountPercent={presenterDiscountFor(c)}
                invoiceHref={hasInvoice ? `/invoice/${c.id}` : undefined}
              >
                <CaseDiscountControl
                  caseId={c.id}
                  audience="firm"
                  discount={discountState?.discount ?? null}
                  paid={discountState?.paid ?? false}
                  unavailable={!discountState}
                />
              </ReceiptPricingPreview>
            </section>
          )}


        </div>
      </main>
    </div>
  );
}
