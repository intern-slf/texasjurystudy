import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

/* The firm's own case page shows its payments and receipts, as the admin's does. */

const CASE_ID = "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b";
const mocks = vi.hoisted(() => ({
  caseRow: { current: null as Record<string, unknown> | null },
  syncInvoice: vi.fn(),
  payOnline: { current: false },
}));

const none = vi.hoisted(() => () => ({ default: () => null }));
vi.mock("@/components/RequesteeSidebar", none);
vi.mock("@/components/CaseDocumentUploader", none);
vi.mock("@/components/DriveLinkEditor", none);
vi.mock("@/components/CaseFilterEditor", none);
vi.mock("@/components/RequesteeParticipantHistory", none);
vi.mock("@/components/AddParticipantRequestee", none);
vi.mock("@/components/CaseDiscountControl", none);
vi.mock("@/components/BackButton", none);
vi.mock("@/components/CaseTimeSlotCard", none);
vi.mock("@/lib/caseDiscountData", () => ({ getCaseDiscountState: async () => ({ discount: null, paid: false }) }));
vi.mock("@/lib/presenterDiscountServer", () => ({ presenterDiscountFor: () => null }));
vi.mock("@/lib/invoiceData", () => ({ syncInvoice: mocks.syncInvoice }));
vi.mock("@/lib/invoicePaymentData", () => ({ getInvoicePayments: async () => [] }));
// Receipts show even where online payment is off.
vi.mock("@/lib/stripe", () => ({ onlinePaymentEnabled: () => mocks.payOnline.current, stripeKeyIsLive: () => false, deploymentIsLive: () => false }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "firm-1", user_metadata: { role: "requestee" } } } }) },
    from: () => {
      const q = {
        select: () => q,
        eq: () => q,
        limit: () => q,
        maybeSingle: async () => ({ data: null }),
        single: async () => ({ data: mocks.caseRow.current }),
      };
      return q;
    },
  }),
}));

const receipt = (n: number, label: string, amountCents: number, balanceAfterCents: number) => ({
  number: `INV-2026-0026-${n}`,
  label,
  paidAt: "2026-12-15T22:35:44Z",
  method: "Visa ending in 9668",
  amountCents,
  balanceAfterCents,
  paymentId: `p${n}`,
});
const deposit = receipt(1, "30% deposit", 12750, 29750);
const invoice = (over: object = {}) => ({
  number: "INV-2026-0026",
  status: "paid",
  approved: true,
  paymentPlan: "deposit",
  totalCents: 42500,
  depositCents: 12750,
  balanceCents: 29750,
  depositPaid: true,
  paidCents: 42500,
  remainingCents: 0,
  underway: null,
  receipts: [deposit, receipt(2, "70% balance", 29750, 0)],
  ...over,
});

async function render() {
  const { default: Page } = await import("@/app/dashboard/requestee/[caseId]/page");
  return renderToStaticMarkup((await Page({ params: Promise.resolve({ caseId: CASE_ID }) })) as ReactElement);
}

describe("the firm's case page", () => {
  beforeEach(() => {
    mocks.caseRow.current = {
      id: CASE_ID,
      title: "Boyer v. Ramirez",
      status: "current",
      admin_status: "approved",
      created_at: "2026-12-15T17:00:00Z",
      hours_requested: 1,
      delivery_mode: "online",
    };
    mocks.payOnline.current = false;
    mocks.syncInvoice.mockReset();
    mocks.syncInvoice.mockResolvedValue({ invoice: invoice(), ownerIds: ["firm-1"] });
  });

  it("shows each payment with its receipt, in place of the old price box, once paid", async () => {
    const html = await render();
    expect(html).toContain("Payments and receipts");
    expect(html).toContain("Paid in full, in 2 payments");
    for (const text of ["-$127.50", "-$297.50", "$0.00"]) expect(html).toContain(text);
    expect(html).toContain(`href="/invoice/${CASE_ID}/receipt/1"`);
    expect(html).toContain(`href="/invoice/${CASE_ID}/receipt/2"`);
    expect(html).not.toContain("Receipt Value");
  });

  it("shows the deposit's receipt and what's left, keeping the price box, before the balance is paid", async () => {
    mocks.syncInvoice.mockResolvedValue({
      invoice: invoice({ status: "unpaid", paidCents: 12750, remainingCents: 29750, receipts: [deposit], underway: "review" }),
      ownerIds: ["firm-1"],
    });
    const html = await render();
    expect(html).toContain("Partly paid");
    expect(html).toContain("$297.50");
    expect(html).toContain("checking it against the invoice");
    expect(html).not.toContain("email sent to info@");
    expect(html).toContain("Receipt Value");
  });

  it("says which payment the Pay button is for", async () => {
    mocks.payOnline.current = true;
    const owed = { status: "unpaid", paidCents: 0, remainingCents: 42500, depositPaid: false, receipts: [], dueAt: new Date("2026-12-17T05:59:00Z") };
    const cases: [object, string][] = [
      [owed, "Pay deposit (30%)"],
      [{ ...owed, depositPaid: true, paidCents: 12750, remainingCents: 29750, receipts: [deposit] }, "Pay balance"],
      [{ ...owed, paymentPlan: "full" }, "Pay in full"],
      [{ ...owed, paymentPlan: "scheduled" }, "Pay invoice"],
    ];
    for (const [over, label] of cases) {
      mocks.syncInvoice.mockResolvedValue({ invoice: invoice(over), ownerIds: ["firm-1"] });
      expect(await render()).toContain(`${label}</a>`);
    }
  });

  it("has no payments box before approval, and still shows the case when the invoice can't be read", async () => {
    mocks.caseRow.current!.admin_status = "all";
    expect(await render()).not.toContain("Payments and receipts");
    expect(mocks.syncInvoice).not.toHaveBeenCalled();

    mocks.caseRow.current!.admin_status = "approved";
    mocks.syncInvoice.mockRejectedValue(new Error("down"));
    const html = await render();
    expect(html).toContain("Boyer v. Ramirez");
    expect(html).not.toContain("Payments and receipts");
  });
});
