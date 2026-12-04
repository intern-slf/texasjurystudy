import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import DepositAdminControls from "@/components/DepositAdminControls";
import BookingAdminControls from "@/components/BookingAdminControls";
import type { BookingView } from "@/lib/slotBooking";
import type { TimeSlot } from "@/lib/requesteeTimeSlots";

// ---------------------------------------------------------------------------
// The booked slot's controls already have a green "Mark paid" button, so a
// booked deposit-plan case must not also get DepositAdminControls' own
// "Mark paid in full" button (nor its "Paid in full" label once paid).
// ---------------------------------------------------------------------------

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/actions/adminSlotBooking", () => ({
  markBookingPaid: vi.fn(),
  markBookingUnpaid: vi.fn(),
  markDepositPaid: vi.fn(),
  markDepositUnpaid: vi.fn(),
  cancelBooking: vi.fn(),
  moveBooking: vi.fn(),
}));

const SLOT: TimeSlot = {
  id: "slot-1",
  starts_at: "2026-11-05T16:00:00.000Z",
  ends_at: "2026-11-05T18:00:00.000Z",
  note: null,
};

const booking = (extra: Partial<BookingView> = {}): BookingView => ({
  caseId: "case-1",
  slotId: SLOT.id,
  minutes: 120,
  caseTitle: "Smith v. Jones",
  firm: "Firm",
  state: "unpaid",
  paidAt: null,
  dueAt: null,
  warnings: [],
  approved: true,
  paymentPlan: "deposit",
  depositPaid: false,
  depositPaidBy: null,
  ...extra,
});

const render = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
const count = (html: string, text: string) => html.split(text).length - 1;

describe("DepositAdminControls' Mark paid in full control", () => {
  it("is shown by default on the no-slot panel", () => {
    const html = render(
      createElement(DepositAdminControls, {
        caseId: "case-1",
        depositPlan: true,
        depositPaid: false,
        depositPaidBy: null,
        paid: false,
      })
    );

    expect(html).toContain("Mark paid in full");
    expect(html).toContain("Mark deposit paid");
  });

  it("is absent, along with the Paid in full label, when showMarkPaid is false", () => {
    const unpaid = render(
      createElement(DepositAdminControls, {
        caseId: "case-1",
        depositPlan: true,
        depositPaid: false,
        depositPaidBy: null,
        paid: false,
        showMarkPaid: false,
      })
    );
    expect(unpaid).not.toContain("Mark paid in full");
    expect(unpaid).toContain("Mark deposit paid");

    const paid = render(
      createElement(DepositAdminControls, {
        caseId: "case-1",
        depositPlan: true,
        depositPaid: true,
        depositPaidBy: "admin-1",
        paid: true,
        showMarkPaid: false,
      })
    );
    expect(paid).toBe("");
  });
});

describe("a booked deposit-plan case", () => {
  it("shows exactly one Mark paid control, the booked slot's own", () => {
    const html = render(
      createElement(BookingAdminControls, {
        booking: booking(),
        openSlots: [],
      })
    );

    expect(count(html, "Mark paid")).toBe(1);
    expect(html).toContain("Mark paid");
    expect(html).not.toContain("Mark paid in full");
    expect(html).toContain("Mark deposit paid");
  });

  it("shows the booked slot's paid state only, with no Paid in full label", () => {
    const html = render(
      createElement(BookingAdminControls, {
        booking: booking({ state: "paid", paidAt: "2026-10-14T14:00:00.000Z", depositPaid: true, depositPaidBy: "admin-1" }),
        openSlots: [],
      })
    );

    expect(html).toContain("Mark unpaid");
    expect(html).not.toContain("Mark paid");
    expect(html).not.toContain("Paid in full");
    expect(html).not.toContain("Undo deposit");
  });
});