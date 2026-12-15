import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { GET } from "@/app/invoice/[caseId]/receipt/[n]/route";
import CasePaymentsPanel from "@/components/CasePaymentsPanel";

/* Who can download a payment's receipt, and the admin case page's "Payments" box. */

const CASE_ID = "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b";
const mocks = vi.hoisted(() => ({
  user: { current: null as { id: string } | null },
  role: { current: "requestee" as string | null },
  requireAdmin: vi.fn(),
  syncInvoice: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: mocks.user.current } }) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { role: mocks.role.current } }) }) }) }),
  }),
}));
vi.mock("@/lib/requireAdmin", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/invoiceData", () => ({ syncInvoice: mocks.syncInvoice }));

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
const balance = receipt(2, "70% balance", 29750, 0);
const invoice = (over: object = {}) => ({
  number: "INV-2026-0026",
  caseTitle: "Boyer v. Ramirez",
  status: "paid",
  billedTo: { name: "Faith Bryan", email: "faith@firm.com" },
  approved: true,
  paymentPlan: "deposit",
  totalCents: 42500,
  depositCents: 12750,
  balanceCents: 29750,
  depositPaid: true,
  paidCents: 42500,
  remainingCents: 0,
  underway: null,
  receipts: [deposit, balance],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.user.current = { id: "firm-1" };
  mocks.role.current = "requestee";
  mocks.requireAdmin.mockResolvedValue("admin-1");
  mocks.syncInvoice.mockResolvedValue({ invoice: invoice(), ownerIds: ["firm-1"] });
});

describe("the receipt download", () => {
  const get = (n = "1", caseId = CASE_ID) =>
    GET(new Request(`https://app.example.com/invoice/${caseId}/receipt/${n}`), { params: Promise.resolve({ caseId, n }) });

  it("gives the case's own firm, and an admin, the payment's receipt", async () => {
    const res = await get("2");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Disposition")).toContain("Receipt INV-2026-0026-2");
    expect(await res.text()).toMatch(/^%PDF/);

    mocks.user.current = { id: "admin-1" };
    mocks.role.current = "admin";
    expect((await get()).status).toBe(200);
  });

  it("hides it from another firm, and turns others away before reading anything", async () => {
    mocks.user.current = { id: "firm-2" };
    expect((await get()).status).toBe(404);

    mocks.syncInvoice.mockClear();
    mocks.role.current = "participant";
    expect((await get()).status).toBe(404);
    mocks.user.current = null;
    expect((await get()).headers.get("Location")).toBe("https://app.example.com/auth/login");
    expect(mocks.syncInvoice).not.toHaveBeenCalled();
  });

  it("is not found for a payment that isn't there", async () => {
    for (const n of ["0", "3", "-1", "1x"]) expect((await get(n)).status).toBe(404);
    expect((await get("1", "not-a-case")).status).toBe(404);
  });
});

describe("CasePaymentsPanel", () => {
  const html = async (over: object = {}) => {
    mocks.syncInvoice.mockResolvedValue({ invoice: invoice(over), ownerIds: [] });
    const el = await CasePaymentsPanel({ caseId: CASE_ID });
    return el ? renderToStaticMarkup(el as ReactElement) : "";
  };

  it("shows a case paid in parts, with each receipt and nothing left due", async () => {
    const out = await html();
    expect(out).toContain("Paid in full, in 2 payments");
    for (const text of ["-$127.50", "-$297.50", "$425.00", "$0.00", "Receipt INV-2026-0026-1"]) expect(out).toContain(text);
    expect(out).toContain(`href="/invoice/${CASE_ID}/receipt/2"`);
  });

  it("shows what's left after the deposit, and before any payment", async () => {
    const partly = await html({ status: "unpaid", paidCents: 12750, remainingCents: 29750, receipts: [deposit] });
    expect(partly).toContain("Partly paid");
    expect(partly).toContain("$297.50");
    const none = await html({ status: "unpaid", paidCents: 0, remainingCents: 42500, receipts: [], underway: "processing" });
    expect(none).toContain("Nothing paid yet");
    expect(none).toContain("bank payment is on its way");
  });

  it("shows nothing to a non-admin, and says so when the read fails", async () => {
    mocks.requireAdmin.mockRejectedValueOnce(new Error("Not authorized"));
    expect(await html()).toBe("");
    mocks.syncInvoice.mockRejectedValue(new Error("down"));
    const el = await CasePaymentsPanel({ caseId: CASE_ID });
    expect(renderToStaticMarkup(el as ReactElement)).toContain("Couldn&#x27;t load");
  });
});
