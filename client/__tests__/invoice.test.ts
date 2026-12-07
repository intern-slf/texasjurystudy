import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  invoiceAmountDueNow,
  invoiceCheckPayable,
  invoiceContent,
  invoiceFooterNote,
  invoiceView,
  isInvoiceable,
  issuedAtFor,
  planInvoice,
  type InvoiceCase,
  type InvoiceContent,
  type InvoiceRecord,
} from "@/lib/invoice";
import { calculateReceiptPrice } from "@/lib/receipt-pricing";
import type { CaseFilters } from "@/lib/filter-utils";

// October 2026 is Central Daylight Time (UTC-5).
const ct = (date: string, time: string) => new Date(`${date}T${time}:00-05:00`).toISOString();

const CASE_ID = "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b";
const slot = { starts_at: ct("2026-10-29", "09:00"), ends_at: ct("2026-10-29", "12:00") };
const heldSince = ct("2026-10-21", "15:00"); // Wed 3 PM: due Thu 3 PM
const firm = { name: "Jane Doe", email: "jane@firm.com" };

function aCase(overrides: Partial<InvoiceCase> = {}): InvoiceCase {
  return {
    id: CASE_ID,
    title: "Smith v. Jones",
    filters: null,
    hours_requested: 2,
    delivery_mode: "online",
    admin_status: "approved",
    deleted_at: null,
    approved_at: ct("2026-10-20", "10:00"),
    ...overrides,
  };
}

const FILTERS = {
  gender: ["Female"],
  race: [],
  age: { min: 25, max: 60 },
  eligibility: { served_on_jury: "No", us_citizen: "Any" },
} as unknown as CaseFilters;

function contentFor(theCase = aCase(), withSlot = true, sessionTime: { sessionDate: string; time: string | null } | null = null) {
  return invoiceContent({ theCase, slot: withSlot ? slot : null, sessionTime, firm });
}

function aRecord(content: InvoiceContent = contentFor(), overrides: Partial<InvoiceRecord> = {}): InvoiceRecord {
  return {
    id: "inv-1",
    invoice_number: "INV-2026-0007",
    case_id: CASE_ID,
    issued_at: heldSince,
    revised_at: null,
    voided_at: null,
    ...content,
    ...overrides,
  };
}

describe("what the invoice says: the same rows as the firm's Receipt Value", () => {
  it("bills the hours at the online rate, worded as the receipt words it", () => {
    const content = contentFor();
    expect(content.lines).toHaveLength(1);
    expect(content.lines[0]).toMatchObject({
      description: "Online focus group — Smith v. Jones",
      quantity: "2 hours × $850.00/hr",
      amountCents: 170_000,
    });
    expect(content.total_cents).toBe(170_000);
    expect(content).toMatchObject({ case_title: "Smith v. Jones", delivery_mode: "online", billed_to_name: "Jane Doe" });
  });

  it("has one row per filter, with the receipt's labels and amounts", () => {
    const content = contentFor(aCase({ filters: FILTERS }));
    const receipt = calculateReceiptPrice(FILTERS, 2, "online");
    expect(content.lines.slice(1)).toEqual(
      receipt.filterItems.map((f) => ({ description: `${f.label} filter`, details: [], quantity: null, amountCents: f.costCents }))
    );
    expect(content.lines.slice(1).map((l) => l.description)).toEqual(["Gender filter", "Age filter", "Served on Jury filter"]);
    expect(content.total_cents).toBe(receipt.totalCostCents);
  });

  it("bills an in-person case at its rate, at Heritage Plaza", () => {
    const content = contentFor(aCase({ delivery_mode: "offline", hours_requested: 3, filters: FILTERS }), false);
    expect(content.lines[0].description).toBe("In-person focus group — Smith v. Jones");
    expect(content.lines[0].quantity).toBe("3 hours × $1,500.00/hr");
    expect(content.lines[0].details).toEqual(["Heritage Plaza Office Suites · 402 Simonton St, Conroe, TX 77301"]);
    expect(content.delivery_mode).toBe("offline");
    expect(content.total_cents).toBe(calculateReceiptPrice(FILTERS, 3, "offline").totalCostCents);
  });

  it("bills 1 hour when the case asks for none", () => {
    const content = contentFor(aCase({ hours_requested: null }));
    expect(content.lines[0].quantity).toBe("1 hour × $850.00/hr");
    expect(content.total_cents).toBe(85_000);
  });

  it("says when, with the year: the session once there is one, else the time held", () => {
    expect(contentFor().lines[0].details).toEqual(["Thu, Oct 29, 2026 · 9:00 AM – 12:00 PM CT"]);
    const inSession = contentFor(aCase(), true, { sessionDate: "2026-10-29", time: "9:00 AM – 11:00 AM CT" });
    expect(inSession.lines[0].details).toEqual(["Thu, Oct 29, 2026 · 9:00 AM – 11:00 AM CT"]);
  });
});

describe("when a case is billed", () => {
  it("once approved, or once its firm holds a time, unless rejected or archived", () => {
    expect(isInvoiceable(aCase(), null)).toBe(true);
    expect(isInvoiceable(aCase({ admin_status: "submitted" }), null)).toBe(true);
    expect(isInvoiceable(aCase({ admin_status: "all" }), null)).toBe(false);
    expect(isInvoiceable(aCase({ admin_status: "all" }), { held_since: heldSince, paid_at: null })).toBe(true);
    expect(isInvoiceable(aCase({ admin_status: "rejected" }), { held_since: heldSince, paid_at: null })).toBe(false);
    expect(isInvoiceable(aCase({ deleted_at: heldSince }), null)).toBe(false);
  });

  it("is dated when the time was taken, else when approved, else now", () => {
    const now = Date.parse(ct("2026-10-23", "12:00"));
    expect(issuedAtFor(aCase(), { held_since: heldSince, paid_at: null }, now)).toBe(heldSince);
    expect(issuedAtFor(aCase(), null, now)).toBe(ct("2026-10-20", "10:00"));
    expect(issuedAtFor(aCase({ approved_at: null }), null, now)).toBe(new Date(now).toISOString());
  });
});

describe("planInvoice: issue, revise while unpaid, void, freeze once paid", () => {
  const unpaid = { held_since: heldSince, paid_at: null };
  const paid = { held_since: heldSince, paid_at: ct("2026-10-21", "16:00") };
  const changed = contentFor(aCase({ filters: FILTERS }));

  it.each([
    ["no invoice, case under review, no time held", null, aCase({ admin_status: "all" }), null, contentFor(), "none"],
    ["no invoice, case approved", null, aCase(), null, contentFor(), "issue"],
    ["no invoice, time held while under review", null, aCase({ admin_status: "all" }), unpaid, contentFor(), "issue"],
    ["no invoice, case rejected", null, aCase({ admin_status: "rejected" }), unpaid, contentFor(), "none"],
    ["unpaid, unchanged", aRecord(), aCase(), unpaid, contentFor(), "none"],
    ["unpaid, case changed", aRecord(), aCase(), unpaid, changed, "revise"],
    ["paid, price up, page view: stays paid", aRecord(), aCase(), paid, changed, "none"],
    ["unpaid, case rejected", aRecord(), aCase({ admin_status: "rejected" }), unpaid, contentFor(), "void"],
    ["unpaid, case archived", aRecord(), aCase({ deleted_at: heldSince }), null, contentFor(), "void"],
    ["paid, case rejected: stays paid", aRecord(), aCase({ admin_status: "rejected" }), paid, contentFor(), "none"],
    ["voided, still rejected", aRecord(contentFor(), { voided_at: heldSince }), aCase({ admin_status: "rejected" }), null, contentFor(), "none"],
    ["voided, case approved again", aRecord(contentFor(), { voided_at: heldSince }), aCase(), null, contentFor(), "revise"],
  ] as const)("%s → %s", (_label, record, theCase, booking, content, expected) => {
    expect(planInvoice({ record, content, theCase, booking })).toBe(expected);
  });

  it("voids a cancelled case even after a deposit, unless it is already voided or fully paid", () => {
    const cancelled = aCase({ admin_status: "rejected" });
    expect(planInvoice({ record: aRecord(), content: contentFor(), theCase: cancelled, booking: unpaid, paidCents: 51000 })).toBe("void");
    expect(
      planInvoice({
        record: aRecord(contentFor(), { voided_at: heldSince }),
        content: contentFor(),
        theCase: cancelled,
        booking: unpaid,
        paidCents: 51000,
      })
    ).toBe("none");
    expect(planInvoice({ record: aRecord(), content: contentFor(), theCase: cancelled, booking: paid, paidCents: 51000 })).toBe("none");
    expect(planInvoice({ record: aRecord(), content: contentFor(), theCase: aCase(), booking: unpaid, paidCents: 0 })).toBe("none");
  });

  it("revives a voided invoice when its case is restored, even after a deposit", () => {
    const voided = aRecord(contentFor(), { voided_at: heldSince });
    const approvedAgain = aCase();
    const stillRejected = aCase({ admin_status: "rejected" });
    expect(planInvoice({ record: voided, content: contentFor(), theCase: approvedAgain, booking: unpaid, paidCents: 51000 })).toBe("revise");
    expect(planInvoice({ record: voided, content: contentFor(), theCase: stillRejected, booking: unpaid, paidCents: 51000 })).toBe("none");
  });

  it("follows a price rise after a deposit, crediting what was paid", () => {
    const record = aRecord(contentFor(), { total_cents: 85_000 });
    const content = { ...contentFor(), total_cents: 115_000 };
    expect(planInvoice({ record, content, theCase: aCase(), booking: unpaid, paidCents: 25_500 })).toBe("revise");
  });

  it("never revises an invoice below the money already received", () => {
    const record = aRecord(contentFor(), { total_cents: 85_000 });
    const content = { ...contentFor(), total_cents: 20_000 };
    expect(planInvoice({ record, content, theCase: aCase(), booking: unpaid, paidCents: 25_500 })).toBe("none");
  });

  it("reopens a paid invoice when the price goes up, and only then", () => {
    const paidBooking = { held_since: heldSince, paid_at: ct("2026-10-21", "16:00") };
    const record = aRecord(contentFor(aCase({ hours_requested: 1 })), { total_cents: 85_000 });
    // Three added filters take the one-hour price from $850 to $1,150.
    const raised = contentFor(aCase({ hours_requested: 1, filters: FILTERS }));
    expect(raised.total_cents).toBe(115_000);
    expect(planInvoice({ record, content: raised, theCase: aCase(), booking: paidBooking, allowReopen: true })).toBe("reopen");
    // Only the firm's filter save may reopen: a page view leaves a paid case alone.
    expect(planInvoice({ record, content: raised, theCase: aCase(), booking: paidBooking })).toBe("none");
    // A lower price changes nothing: staff refund, the invoice stays as paid.
    expect(
      planInvoice({
        record,
        content: { ...contentFor(aCase({ hours_requested: 1 })), total_cents: 80_000 },
        theCase: aCase(),
        booking: paidBooking,
      })
    ).toBe("none");
    // A voided paid invoice stays void.
    expect(
      planInvoice({
        record: aRecord(contentFor(aCase({ hours_requested: 1 })), { total_cents: 85_000, voided_at: heldSince }),
        content: raised,
        theCase: aCase(),
        booking: paidBooking,
      })
    ).toBe("none");
  });

  it("freezes the invoice once the case is fully paid", () => {
    const record = aRecord();
    const cheaper = { ...contentFor(), total_cents: 160_000 };
    expect(
      planInvoice({ record, content: cheaper, theCase: aCase(), booking: paid, paidCents: 170_000 })
    ).toBe("none");
  });

  it("compares lines field by field, whatever order the database returns their keys in", () => {
    const content = contentFor(aCase({ filters: FILTERS }));
    const fromDb = {
      ...content,
      lines: content.lines.map((l) => ({ amountCents: l.amountCents, quantity: l.quantity, details: l.details, description: l.description })),
    };
    expect(planInvoice({ record: aRecord(fromDb), content, theCase: aCase(), booking: unpaid })).toBe("none");
  });
});

describe("invoiceView: the kept invoice, with where payment stands now", () => {
  const record = aRecord();
  const at = (date: string, time: string) => Date.parse(ct(date, time));
  const booking = { held_since: heldSince, paid_at: null };
  const view = (over: Partial<Parameters<typeof invoiceView>[0]> = {}) =>
    invoiceView({ record, booking, slot, sessionTime: null, nowMs: at("2026-10-22", "09:00"), ...over });

  it("is unpaid, due at the end of the held time's day", () => {
    expect(view()).toMatchObject({ number: "INV-2026-0007", issuedAt: heldSince, status: "unpaid", totalCents: 170_000 });
    expect(view().dueAt).toBe(new Date(ct("2026-10-29", "23:59")).toISOString());
  });

  it("is due at the end of the session's day once the case is in one", () => {
    expect(view({ sessionTime: { sessionDate: "2026-10-30" } }).dueAt).toBe(new Date(ct("2026-10-30", "23:59")).toISOString());
    expect(view({ booking: null, slot: null, sessionTime: { sessionDate: "2026-10-30" } }).dueAt).toBe(
      new Date(ct("2026-10-30", "23:59")).toISOString()
    );
  });

  it("is still unpaid on the day itself, and overdue once it's over", () => {
    expect(view({ nowMs: at("2026-10-29", "13:00") }).status).toBe("unpaid");
    expect(view({ nowMs: at("2026-10-29", "23:59") }).status).toBe("overdue");
  });

  it("is paid once an admin marks it, with no due date", () => {
    const paid = view({ booking: { held_since: heldSince, paid_at: ct("2026-10-21", "16:00") }, nowMs: 0 });
    expect(paid).toMatchObject({ status: "paid", paidAt: ct("2026-10-21", "16:00"), dueAt: null });
  });

  it("is void, with nothing due, once voided", () => {
    expect(view({ record: aRecord(contentFor(), { voided_at: heldSince }), nowMs: at("2026-10-23", "09:00") })).toMatchObject({
      status: "void",
      dueAt: null,
    });
  });

  it("is unpaid with no due date until the case is scheduled", () => {
    expect(view({ booking: null, slot: null, nowMs: 0 })).toMatchObject({ status: "unpaid", dueAt: null });
  });

  it("bills the firm by name, else by email", () => {
    expect(view({ booking: null, slot: null }).billedTo).toEqual({ name: "Jane Doe", email: "jane@firm.com" });
    const noName = aRecord({ ...contentFor(), billed_to_name: null });
    expect(view({ record: noName, booking: null, slot: null }).billedTo.name).toBe("jane@firm.com");
  });

  it("counts only payments made in this deployment's Stripe mode", () => {
    const sandboxDeposit = [{ amount_cents: 51000, status: "succeeded", payment_type: "deposit" as const, livemode: false }];
    const liveDeposit = [{ ...sandboxDeposit[0], livemode: true }];
    const key = process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_SECRET_KEY = "sk_live_test";
    try {
      // A sandbox deposit is not money received on the live invoice.
      expect(view({ payments: sandboxDeposit })).toMatchObject({ paidCents: 0, depositPaid: false });
      expect(view({ payments: liveDeposit })).toMatchObject({ paidCents: 51000, depositPaid: true });
    } finally {
      if (key === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = key;
    }
  });
});

describe("invoiceCheckPayable: who to make a check out to", () => {
  const due = ct("2026-10-29", "23:59");

  it("names Texas Jury Study at its mailing address while payment is asked for", () => {
    const checks = { payee: "Texas Jury Study", addressLines: ["402 Simonton St", "Conroe, TX 77301"] };
    expect(invoiceCheckPayable({ status: "unpaid", dueAt: due })).toEqual(checks);
    expect(invoiceCheckPayable({ status: "overdue", dueAt: due })).toEqual(checks);
  });

  it("is left off before the case is scheduled, and once paid or void", () => {
    expect(invoiceCheckPayable({ status: "unpaid", dueAt: null })).toBeNull();
    expect(invoiceCheckPayable({ status: "paid", dueAt: null })).toBeNull();
    expect(invoiceCheckPayable({ status: "void", dueAt: null })).toBeNull();
  });

  it("is offered on the 30/70 and pay-in-full plans as soon as they are approved", () => {
    const checks = { payee: "Texas Jury Study", addressLines: ["402 Simonton St", "Conroe, TX 77301"] };
    expect(invoiceCheckPayable({ status: "unpaid", dueAt: null, paymentPlan: "deposit", approved: true })).toEqual(checks);
    expect(invoiceCheckPayable({ status: "unpaid", dueAt: null, paymentPlan: "full", approved: true })).toEqual(checks);
    // Nothing is owed yet before approval.
    expect(invoiceCheckPayable({ status: "unpaid", dueAt: null, paymentPlan: "deposit", approved: false })).toBeNull();
    expect(invoiceCheckPayable({ status: "unpaid", dueAt: null, paymentPlan: "full", approved: false })).toBeNull();
  });

  it("holds the balance's check instructions until the focus group has a day", () => {
    expect(
      invoiceCheckPayable({
        status: "unpaid",
        dueAt: null,
        paymentPlan: "deposit",
        approved: true,
        depositPaid: true,
      })
    ).toBeNull();
    expect(
      invoiceCheckPayable({
        status: "unpaid",
        dueAt: due,
        paymentPlan: "deposit",
        approved: true,
        depositPaid: true,
      })
    ).not.toBeNull();
  });
});

describe("invoiceAmountDueNow: what the invoice asks for now", () => {
  const base = {
    status: "unpaid" as const,
    approved: true,
    paymentPlan: "deposit" as const,
    totalCents: 170000,
    depositCents: 51000,
    depositPaid: false,
    paidCents: 0,
    remainingCents: 170000,
  };

  it("asks for the deposit first, then the remaining balance", () => {
    expect(invoiceAmountDueNow(base)).toBe(51000);
    expect(invoiceAmountDueNow({ ...base, approved: false })).toBe(170000);
    expect(invoiceAmountDueNow({ ...base, depositPaid: true, paidCents: 51000, remainingCents: 119000 })).toBe(119000);
    expect(invoiceAmountDueNow({ ...base, paidCents: 51000, remainingCents: 119000 })).toBe(119000);
  });

  it("asks for the whole invoice on the pay-in-full plan and for legacy cases", () => {
    expect(invoiceAmountDueNow({ ...base, paymentPlan: "full" })).toBe(170000);
    expect(invoiceAmountDueNow({ ...base, paymentPlan: "scheduled" })).toBe(170000);
  });

  it("keeps the total once paid or void", () => {
    expect(invoiceAmountDueNow({ ...base, status: "paid" })).toBe(170000);
    expect(invoiceAmountDueNow({ ...base, status: "void" })).toBe(170000);
  });
});

describe("invoiceFooterNote: the payment schedule in words", () => {
  const base = {
    status: "unpaid" as const,
    dueAt: ct("2026-10-29", "23:59"),
    approved: true,
    paymentPlan: "deposit" as const,
    depositCents: 51000,
    balanceCents: 119000,
    depositPaid: false,
    remainingCents: 170000,
  };

  it("asks for the deposit, then the balance on the focus-group day", () => {
    expect(invoiceFooterNote(base)).toContain("Your 30% deposit ($510.00) is due now");
    expect(invoiceFooterNote(base)).toContain("the remaining $1,190.00 is due on the day of your focus group");
    expect(invoiceFooterNote({ ...base, approved: false })).toContain("Once approved, 30% ($510.00) is due");
    expect(invoiceFooterNote({ ...base, depositPaid: true, remainingCents: 119000 })).toContain(
      "Deposit received. The remaining $1,190.00 is due by"
    );
  });

  it("says the pay-in-full plan is due on approval, not the focus-group day", () => {
    expect(invoiceFooterNote({ ...base, paymentPlan: "full" })).toContain("ready to pay now");
    expect(invoiceFooterNote({ ...base, paymentPlan: "full", approved: false })).toContain(
      "Once your case is approved, your invoice is due"
    );
  });

  it("keeps the old one-payment wording for legacy cases", () => {
    expect(invoiceFooterNote({ ...base, paymentPlan: "scheduled" })).toContain("Payment is due by");
  });
});

/* ---------------------------------------------------------------------------
   syncInvoice against a fake service-role client: what it writes, and when.
--------------------------------------------------------------------------- */

const db = vi.hoisted(() => ({
  caseRow: null as Record<string, unknown> | null,
  invoice: null as Record<string, unknown> | null,
  booking: null as Record<string, unknown> | null,
  payments: [] as Record<string, unknown>[],
  rpc: vi.fn(),
  updates: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/supabase/admin", () => {
  const read = (table: string) => {
    if (table === "cases") return db.caseRow;
    if (table === "invoices") return db.invoice;
    if (table === "invoice_payments") return db.payments;
    if (table === "confidentiality_agreements_requestee") return { first_name: "Jane", last_name: "Doe" };
    if (table === "roles") return { email: "jane@firm.com" };
    return null;
  };
  return {
    supabaseAdmin: {
      from: (table: string) => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: read(table), error: null }),
            // Awaited directly for the payment rows, which are a list.
            then: (resolve: (v: { data: unknown; error: null }) => unknown) =>
              Promise.resolve({ data: read(table), error: null }).then(resolve),
          }),
        }),
        update: (changes: Record<string, unknown>) => {
          db.updates.push(changes);
          const result = { data: { ...db.invoice, ...changes }, error: null };
          const chain = {
            eq: () => chain,
            select: () => ({ single: async () => result }),
            then: (resolve: (v: typeof result) => unknown) => Promise.resolve(result).then(resolve),
          };
          return chain;
        },
      }),
      rpc: (fn: string, args: Record<string, unknown>) => ({
        single: async () => {
          db.rpc(fn, args);
          return { data: { ...args, id: "inv-new", invoice_number: "INV-2026-0001", issued_at: args.p_issued_at }, error: null };
        },
      }),
    },
  };
});
vi.mock("@/lib/slotBookingData", () => ({
  getBookingsForCases: async () => new Map(db.booking ? [[CASE_ID, { ...db.booking, slot }]] : []),
}));

describe("syncInvoice", () => {
  const NOW = Date.parse(ct("2026-10-22", "09:00"));
  const row = (overrides: Partial<InvoiceCase> = {}) => ({
    ...aCase(overrides),
    user_id: "firm-1",
    requestee_id: null,
    session_cases: [],
  });

  beforeEach(() => {
    db.caseRow = row();
    db.invoice = null;
    db.booking = { case_id: CASE_ID, slot_id: "slot-1", held_since: heldSince, paid_at: null };
    db.payments = [];
    db.rpc.mockReset();
    db.updates = [];
  });

  async function sync(opts: { allowReopen?: boolean } = {}) {
    const { syncInvoice } = await import("@/lib/invoiceData");
    return syncInvoice(CASE_ID, NOW, opts);
  }

  it("issues a billed case's invoice through issue_invoice, dated when the time was held", async () => {
    const result = await sync();
    expect(db.rpc).toHaveBeenCalledWith(
      "issue_invoice",
      expect.objectContaining({
        p_case_id: CASE_ID,
        p_firm_id: "firm-1",
        p_issued_at: heldSince,
        p_billed_to_name: "Jane Doe",
        p_billed_to_email: "jane@firm.com",
        p_total_cents: 170_000,
      })
    );
    expect(result?.invoice?.number).toBe("INV-2026-0001");
    expect(result?.ownerIds).toEqual(["firm-1"]);
  });

  it("issues nothing for a case not billed yet", async () => {
    db.caseRow = row({ admin_status: "all" });
    db.booking = null;
    const result = await sync();
    expect(db.rpc).not.toHaveBeenCalled();
    expect(result?.invoice).toBeNull();
  });

  it("leaves a matching invoice alone, and revises one the case has moved on from", async () => {
    db.invoice = aRecord();
    await sync();
    expect(db.updates).toEqual([]);

    db.caseRow = row({ filters: FILTERS });
    const result = await sync();
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0]).toMatchObject({ total_cents: 200_000, voided_at: null });
    expect(result?.invoice?.number).toBe("INV-2026-0007");
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("never touches a paid invoice", async () => {
    db.invoice = aRecord();
    db.caseRow = row({ filters: FILTERS, admin_status: "rejected" });
    db.booking = { case_id: CASE_ID, slot_id: "slot-1", held_since: heldSince, paid_at: ct("2026-10-21", "16:00") };
    const result = await sync();
    expect(db.updates).toEqual([]);
    expect(result?.invoice).toMatchObject({ status: "paid", totalCents: 170_000 });
  });

  it("reopens a paid case when a price rise leaves a difference, keeping offline money as credit", async () => {
    const paidAt = ct("2026-10-21", "16:00");
    db.caseRow = row({ hours_requested: 1, filters: FILTERS });
    db.invoice = aRecord(contentFor(aCase({ hours_requested: 1 })), { total_cents: 85_000 });
    // Paid by check: no payment rows, so the whole frozen total is offline money.
    db.booking = {
      case_id: CASE_ID,
      slot_id: "slot-1",
      held_since: heldSince,
      paid_at: paidAt,
      paid_by: "admin-1",
      deposit_paid_at: null,
      offline_paid_cents: null,
    };

    // A page view never reopens a paid case, even with the price up.
    expect((await sync())?.reopened).toBeUndefined();
    expect(db.updates).toHaveLength(0);

    const result = await sync({ allowReopen: true });

    expect(db.updates[0]).toMatchObject({
      paid_at: null,
      paid_by: null,
      offline_paid_cents: 85_000,
      updated_at: new Date(NOW).toISOString(),
    });
    expect(db.updates[1]).toMatchObject({ total_cents: 115_000, revised_at: new Date(NOW).toISOString() });
    expect(result?.reopened).toBe(true);
    expect(result?.invoice).toMatchObject({
      status: "unpaid",
      totalCents: 115_000,
      paidCents: 85_000,
      remainingCents: 30_000,
    });
  });

  it("voids an unpaid invoice when its case is rejected", async () => {
    db.invoice = aRecord();
    db.caseRow = row({ admin_status: "rejected" });
    const result = await sync();
    expect(db.updates).toEqual([{ voided_at: new Date(NOW).toISOString() }]);
    expect(result?.invoice?.status).toBe("void");
  });

  it("returns null for no such case", async () => {
    db.caseRow = null;
    expect(await sync()).toBeNull();
  });

  it("reads the total a would-be discount would leave, and what's paid, without writing", async () => {
    const { invoiceTotalWithDiscount } = await import("@/lib/invoiceData");
    expect(await invoiceTotalWithDiscount(CASE_ID, 10)).toEqual({ totalCents: 153_000, paidCents: 0 });
    expect(await invoiceTotalWithDiscount(CASE_ID, null)).toEqual({ totalCents: 170_000, paidCents: 0 });
    expect(db.updates).toEqual([]);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("has no total to check for a case that doesn't exist", async () => {
    db.caseRow = null;
    const { invoiceTotalWithDiscount } = await import("@/lib/invoiceData");
    expect(await invoiceTotalWithDiscount(CASE_ID, 10)).toBeNull();
  });

  it("credits a deposit exactly as syncInvoice does", async () => {
    db.invoice = aRecord();
    db.payments = [{ amount_cents: 51_000, status: "succeeded", payment_type: "deposit", livemode: false }];
    const { invoiceTotalWithDiscount } = await import("@/lib/invoiceData");

    const synced = await sync();
    const checked = await invoiceTotalWithDiscount(CASE_ID, 10);

    // syncInvoice reads the case's own discount (none here): 170_000, credited
    // with the 51_000 deposit. The helper reads what a 10% code would do.
    expect(checked).toEqual({ totalCents: 153_000, paidCents: 51_000 });
    expect(synced?.invoice?.paidCents).toBe(51_000);
    expect(synced?.invoice?.totalCents).toBe(170_000);
  });
});

