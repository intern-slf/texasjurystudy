"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { markBookingPaid, markDepositPaid, markDepositUnpaid } from "@/lib/actions/adminSlotBooking";

type Props = {
  caseId: string;
  /** The case is on the 30/70 plan, so a check deposit can be recorded / undone. */
  depositPlan: boolean;
  /** The 30% deposit has arrived, by check or online. */
  depositPaid: boolean;
  /** The admin who recorded a check deposit; null for an online deposit. */
  depositPaidBy: string | null;
  /** The case is paid in full, so there is no deposit left to record or undo. */
  paid: boolean;
  /**
   * Offer the catch-all "Mark paid in full" button and its paid label. The
   * booked slot's controls have their own, so they turn this off.
   */
  showMarkPaid?: boolean;
};

/**
 * Mark a case paid in full, and for a case on the 30/70 plan mark a check
 * deposit paid / undo it. Shared by the booked slot's controls and the case
 * page's no-slot panel (an in-person case never books, but its payment is due
 * at approval all the same).
 */
export default function DepositAdminControls({
  caseId,
  depositPlan,
  depositPaid,
  depositPaidBy,
  paid,
  showMarkPaid = true,
}: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<{ tone: "error" | "warning"; text: string } | null>(null);

  function run(action: () => Promise<{ ok: true; warning?: string } | { ok: false; error: string }>) {
    setMessage(null);
    startTransition(async () => {
      try {
        const result = await action();
        if (!result.ok) {
          setMessage({ tone: "error", text: result.error });
          return;
        }
        if (result.warning) setMessage({ tone: "warning", text: result.warning });
        router.refresh();
      } catch (err) {
        console.error("[DepositAdminControls] action failed:", err);
        setMessage({ tone: "error", text: "Something went wrong. Refresh the page and try again." });
      }
    });
  }

  // A paid case has nothing left to record or undo; the paid mark covers the
  // deposit too.
  if (paid) {
    return showMarkPaid ? <span className="text-xs font-medium text-green-700">Paid in full</span> : null;
  }

  return (
    <>
      {showMarkPaid && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => run(() => markBookingPaid(caseId))}
        >
          Mark paid in full
        </Button>
      )}

      {depositPlan &&
        (depositPaid ? (
          depositPaidBy ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => run(() => markDepositUnpaid(caseId))}
            >
              Undo deposit
            </Button>
          ) : (
            // Paid through Stripe: the payment row is the record, so there
            // is no check entry for an admin to undo.
            <span className="text-xs font-medium text-green-700">Deposit paid online</span>
          )
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => run(() => markDepositPaid(caseId))}
          >
            Mark deposit paid
          </Button>
        ))}

      {message && (
        <p
          role={message.tone === "error" ? "alert" : "status"}
          className={`w-full ${message.tone === "error" ? "text-sm text-red-600" : "text-sm text-amber-700"}`}
        >
          {message.text}
        </p>
      )}
    </>
  );
}