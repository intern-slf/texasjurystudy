"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { setBilledTimeAction, type BilledTimeDraft } from "@/lib/actions/adminCase";
import { emailInvoice } from "@/lib/actions/adminInvoice";
import TimeSlotModal from "@/components/TimeSlotModal";
import { formatMinutes } from "@/lib/case/paidTime";
import { MINIMUM_BILLED_MINUTES, billableMinutes, formatCents } from "@/lib/receipt-pricing";

/**
 * On the admin case page: record how long the case's focus group actually ran.
 * The invoice then bills that time to the minute, never under one hour, and the
 * firm sees it on its case page and its invoice.
 */
export default function BilledTimeControl({
  caseId,
  hoursRequested,
  billedMinutes,
}: {
  caseId: string;
  hoursRequested: number | null;
  /** What staff recorded before; null while the case bills the hours requested. */
  billedMinutes: number | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const start = billedMinutes ?? billableMinutes(hoursRequested);
  const [hours, setHours] = useState(String(Math.floor(start / 60)));
  const [mins, setMins] = useState(String(start % 60));
  const [message, setMessage] = useState<{ tone: "error" | "ok"; text: string } | null>(null);

  const [draft, setDraft] = useState<BilledTimeDraft | null>(null);

  const h = hours.trim() === "" ? 0 : Number(hours);
  const m = mins.trim() === "" ? 0 : Number(mins);
  const valid = Number.isInteger(h) && Number.isInteger(m) && h >= 0 && m >= 0 && m < 60 && h * 60 + m >= 1 && h * 60 + m <= 1440;
  const ran = h * 60 + m;

  function save(minutes: number | null) {
    setMessage(null);
    startTransition(async () => {
      try {
        const result = await setBilledTimeAction(caseId, minutes);
        if (!result.ok) {
          setMessage({ tone: "error", text: result.error });
          return;
        }
        const total = result.totalCents === null ? "" : ` The invoice is now ${formatCents(result.totalCents)}.`;
        const next =
          result.refundDueCents > 0
            ? ` ${formatCents(result.refundDueCents)} is owed back to the firm: refund it in Stripe (or by check). Nothing is refunded automatically.`
            : result.remainingCents > 0
              ? ` ${formatCents(result.remainingCents)} is left to pay. The firm is only told once you send the updated invoice.`
              : "";
        setMessage({ tone: "ok", text: `Saved.${total}${next}` });
        setDraft(result.draft);
        router.refresh();
      } catch (err) {
        console.error("[BilledTimeControl] action failed:", err);
        setMessage({ tone: "error", text: "Something went wrong. Refresh the page and try again." });
      }
    });
  }

  return (
    <div className="mb-4 rounded-lg border bg-white p-4">
      <p className="text-sm font-semibold text-slate-800">Time billed</p>
      <p className="mt-1 text-xs text-slate-600">
        {billedMinutes === null
          ? `Billing the ${formatMinutes(billableMinutes(hoursRequested))} the firm requested.`
          : `The focus group ran ${formatMinutes(billedMinutes)}; billing ${formatMinutes(
              billableMinutes(hoursRequested, billedMinutes)
            )} (requested: ${formatMinutes(billableMinutes(hoursRequested))}).`}{" "}
        Enter how long the focus group actually ran. It is billed to the minute, and never for less than{" "}
        {formatMinutes(MINIMUM_BILLED_MINUTES)}.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <label className="text-xs font-medium text-slate-700">
          Hours
          <input
            type="number"
            min={0}
            max={24}
            step={1}
            value={hours}
            onChange={(e) => setHours(e.target.value)}
            className="input mt-1 block w-20"
            disabled={pending}
          />
        </label>
        <label className="text-xs font-medium text-slate-700">
          Minutes
          <input
            type="number"
            min={0}
            max={59}
            step={1}
            value={mins}
            onChange={(e) => setMins(e.target.value)}
            className="input mt-1 block w-20"
            disabled={pending}
          />
        </label>
        <Button type="button" size="sm" disabled={pending || !valid} onClick={() => save(ran)}>
          {pending ? "Saving…" : "Save billed time"}
        </Button>
        {billedMinutes !== null && (
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => save(null)}>
            Bill the hours requested
          </Button>
        )}
      </div>
      {valid && ran < MINIMUM_BILLED_MINUTES && (
        <p className="mt-2 text-xs text-slate-600">
          {formatMinutes(ran)} is under the minimum, so it bills as {formatMinutes(MINIMUM_BILLED_MINUTES)}.
        </p>
      )}
      {message && (
        <p className={`mt-2 text-xs ${message.tone === "error" ? "text-red-700" : "text-green-700"}`} role="status">
          {message.text}
        </p>
      )}
      {draft && (
        <SendUpdatedInvoice
          caseId={caseId}
          draft={draft}
          onClose={() => setDraft(null)}
          onSent={(text) => {
            setDraft(null);
            setMessage({ tone: "ok", text });
          }}
        />
      )}
    </div>
  );
}

/** Overruns of this many minutes or fewer are normally not billed (lib/invoiceEmail.ts). */
const COURTESY_MINUTES = 15;

/**
 * Opens once a billed-time change leaves money to pay: the email to the firm,
 * for staff to review, edit and send. Closing it sends nothing.
 */
function SendUpdatedInvoice({
  caseId,
  draft,
  onClose,
  onSent,
}: {
  caseId: string;
  draft: BilledTimeDraft;
  onClose: () => void;
  onSent: (text: string) => void;
}) {
  const [sending, startSending] = useTransition();
  const [to, setTo] = useState(draft.to);
  const [cc, setCc] = useState("");
  const [subject, setSubject] = useState(draft.subject);
  const [note, setNote] = useState(draft.note);
  const [error, setError] = useState<string | null>(null);

  function send() {
    setError(null);
    startSending(async () => {
      try {
        const result = await emailInvoice(caseId, {
          to: to.trim(),
          cc: cc.split(/[\s,;]+/).filter(Boolean),
          subject,
          note,
        });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        onSent(result.warning ?? `Updated invoice sent to ${result.sentTo}.`);
      } catch (err) {
        console.error("[SendUpdatedInvoice] action failed:", err);
        setError("Something went wrong. Nothing may have been sent; try again.");
      }
    });
  }

  const field = "input mt-1 block w-full";
  return (
    <TimeSlotModal
      title="Send the updated invoice"
      description="The billed time is saved. Review the email to the firm, then send it. Closing this sends nothing."
      onClose={onClose}
      busy={sending}
      wide
    >
      <dl className="grid grid-cols-3 gap-2 rounded-lg bg-slate-50 p-3 text-center text-xs text-slate-600">
        <div>
          <dt>Invoice total</dt>
          <dd className="text-sm font-semibold text-slate-800">{formatCents(draft.totalCents)}</dd>
        </div>
        <div>
          <dt>Already paid</dt>
          <dd className="text-sm font-semibold text-slate-800">{formatCents(draft.paidCents)}</dd>
        </div>
        <div>
          <dt>Left to pay</dt>
          <dd className="text-sm font-semibold text-blue-700">{formatCents(draft.remainingCents)}</dd>
        </div>
      </dl>
      {draft.overMinutes > 0 && draft.overMinutes <= COURTESY_MINUTES && (
        <p className="rounded-md bg-amber-50 p-3 text-xs text-amber-800">
          This session ran only {formatMinutes(draft.overMinutes)} over. We normally don&apos;t bill for {COURTESY_MINUTES}{" "}
          minutes or less, so consider closing this and choosing &quot;Bill the hours requested&quot;.
        </p>
      )}
      <div className="space-y-3">
        <label className="block text-xs font-medium text-slate-700">
          To
          <input type="email" value={to} onChange={(e) => setTo(e.target.value)} className={field} disabled={sending} />
        </label>
        <label className="block text-xs font-medium text-slate-700">
          CC (optional, separate addresses with commas)
          <input type="text" value={cc} onChange={(e) => setCc(e.target.value)} className={field} disabled={sending} />
        </label>
        <label className="block text-xs font-medium text-slate-700">
          Subject
          <input type="text" value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} className={field} disabled={sending} />
        </label>
        <label className="block text-xs font-medium text-slate-700">
          Message (why the invoice changed)
          <textarea
            value={note}
            maxLength={4000}
            rows={10}
            onChange={(e) => setNote(e.target.value)}
            className={`${field} font-sans`}
            disabled={sending}
          />
        </label>
        <p className="text-xs text-slate-600">
          Below your message the email shows the full invoice, with the PDF attached and a button to view and pay it online:{" "}
          <a href={draft.payUrl} target="_blank" rel="noreferrer" className="break-all text-blue-700 underline">
            {draft.payUrl}
          </a>
        </p>
      </div>
      {error && (
        <p className="text-xs text-red-700" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="outline" disabled={sending} onClick={onClose}>
          Don&apos;t send
        </Button>
        <Button type="button" size="sm" disabled={sending || !to.trim() || !subject.trim()} onClick={send}>
          {sending ? "Sending…" : "Send to firm"}
        </Button>
      </div>
    </TimeSlotModal>
  );
}
