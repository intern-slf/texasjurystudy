"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { setBilledTimeAction } from "@/lib/actions/adminCase";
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
              ? ` ${formatCents(result.remainingCents)} is left to pay. Use "Email invoice" to send the firm the updated invoice.`
              : "";
        setMessage({ tone: "ok", text: `Saved.${total}${next}` });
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
    </div>
  );
}
