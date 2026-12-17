import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  invoiceSummary,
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
    ["paid, case changed: frozen", aRecord(), aCase(), paid, changed, "none"],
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
    expect(planInvoice({ record: aRecord(), content: contentFor(), theCase: cancelled, booking: unpaid, paymentMade: true })).toBe("void");
    expect(
      planInvoice({
        record: aRecord(contentFor(), { voided_at: heldSince }),
        content: contentFor(),
        theCase: cancelled,
        booking: unpaid,
        paymentMade: true,
      })
    ).toBe("none");
    expect(planInvoice({ record: aRecord(), content: contentFor(), theCase: cancelled, booking: paid, paymentMade: true })).toBe("none");
    expect(planInvoice({ record: aRecord(), content: contentFor(), theCase: aCase(), booking: unpaid, paymentMade: true })).toBe("none");
  });

  it("revives a voided invoice when its case is restored, even after a deposit", () => {
    const voided = aRecord(contentFor(), { voided_at: heldSince });
    const approvedAgain = aCase();
    const stillRejected = aCase({ admin_status: "rejected" });
    expect(planInvoice({ record: voided, content: contentFor(), theCase: approvedAgain, booking: unpaid, paymentMade: true })).toBe("revise");
    expect(planInvoice({ record: voided, content: contentFor(), theCase: stillRejected, booking: unpaid, paymentMade: true })).toBe("none");
  });

  it("still freezes an invoice that stands once a payment is made", () => {
    expect(planInvoice({ record: aRecord(), content: changed, theCase: aCase(), booking: unpaid, paymentMade: true })).toBe("none");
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

describe("invoiceSummary: what the invoice asks for now", () => {
  const base = {
    status: "unpaid" as const,
    approved: true,
    paymentPlan: "deposit" as const,
    totalCents: 170000,
    depositCents: 51000,
    depositPaid: false,
    paidCents: 0,
    remainingCents: 170000,
    receipts: [],
  };
  const due = (over: Partial<Parameters<typeof invoiceSummary>[0]> = {}) => invoiceSummary({ ...base, ...over }).due;

  it("asks for the deposit first, noting the whole balance, then the balance", () => {
    expect(due()).toEqual({ label: "30% deposit due now", amountCents: 51000, note: "Balance due $1,700.00" });
    expect(due({ approved: false })).toEqual({ label: "Balance due", amountCents: 170000, note: null });
    expect(due({ depositPaid: true, paidCents: 51000, remainingCents: 119000 })).toMatchObject({ label: "Balance due", amountCents: 119000 });
    expect(due({ paidCents: 51000, remainingCents: 119000 }).amountCents).toBe(119000);
  });

  it("asks for the whole invoice on the pay-in-full plan and for legacy cases", () => {
    expect(due({ paymentPlan: "full" }).amountCents).toBe(170000);
    expect(due({ paymentPlan: "scheduled" }).amountCents).toBe(170000);
  });

  it("leaves nothing due once paid or void, even when marked paid by hand", () => {
    expect(due({ status: "paid" })).toEqual({ label: "Balance due", amountCents: 0, note: null });
    expect(due({ status: "void" }).amountCents).toBe(0);
  });
});

describe("receipts: every payment on the invoice", () => {
  const record = {
    id: "inv-1",
    invoice_number: "INV-2026-0026",
    case_id: "case-1",
    issued_at: "2026-12-15T17:49:09Z",
    revised_at: null,
    voided_at: null,
    billed_to_name: "Faith Bryan",
    billed_to_email: "faith@firm.com",
    case_title: "Boyer v. Ramirez",
    delivery_mode: "online" as const,
    lines: [],
    total_cents: 42500,
  };
  // Stripe isn't set up in this file's tests, so they run in sandbox mode.
  const row = { status: "succeeded", livemode: false, method_type: "card", method_brand: "visa", method_last4: "9668" };
  const deposit = { ...row, id: "p1", payment_type: "deposit" as const, amount_cents: 12750, succeeded_at: "2026-12-15T22:35:44Z" };
  const balance = { ...row, id: "p2", payment_type: "balance" as const, amount_cents: 29750, succeeded_at: "2026-12-15T22:38:14Z" };
  const PAID = "2026-12-15T22:38:14Z";
  const receipts = (
    booking: Partial<NonNullable<Parameters<typeof invoiceView>[0]["booking"]>>,
    payments: Parameters<typeof invoiceView>[0]["payments"]
  ) =>
    invoiceView({
      record,
      booking: { held_since: null, paid_at: null, ...booking },
      slot: null,
      sessionTime: null,
      nowMs: Date.parse(PAID),
      paymentPlan: "deposit",
      payments,
    }).receipts;

  it("numbers the 30% and the 70% in the order they were paid, with the balance after each", () => {
    expect(receipts({ paid_at: PAID }, [balance, { ...deposit, id: "p0", status: "expired" }, deposit])).toEqual([
      { number: "INV-2026-0026-1", label: "30% deposit", paidAt: deposit.succeeded_at, method: "Visa ending in 9668", amountCents: 12750, balanceAfterCents: 29750, paymentId: "p1" },
      { number: "INV-2026-0026-2", label: "70% balance", paidAt: balance.succeeded_at, method: "Visa ending in 9668", amountCents: 29750, balanceAfterCents: 0, paymentId: "p2" },
    ]);
  });

  it("keeps a deposit's receipt number once the balance is paid", () => {
    expect(receipts({}, [deposit])[0].number).toBe("INV-2026-0026-1");
  });

  it("shows money an admin recorded, so the payments make the total", () => {
    const check = { deposit_paid_at: "2026-12-10T15:00:00Z", deposit_livemode: null };
    const byAdmin = { method: "Recorded by Texas Jury Study", paymentId: null };
    expect(receipts({ ...check, paid_at: PAID }, [balance])).toMatchObject([
      { ...byAdmin, label: "30% deposit", amountCents: 12750, paidAt: check.deposit_paid_at },
      { label: "70% balance", amountCents: 29750 },
    ]);
    expect(receipts({ paid_at: PAID }, [deposit])).toMatchObject([
      { label: "30% deposit" },
      { ...byAdmin, label: "70% balance", amountCents: 29750, balanceAfterCents: 0 },
    ]);
    expect(receipts({ paid_at: PAID }, [])).toMatchObject([{ ...byAdmin, label: "Payment in full", amountCents: 42500 }]);
  });

  it("has none before any payment, and leaves out the other Stripe mode's", () => {
    expect(receipts({}, [])).toEqual([]);
    expect(receipts({}, [{ ...deposit, livemode: true }, { ...balance, status: "processing" }])).toEqual([]);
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
  rpc: vi.fn(),
  updates: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/supabase/admin", () => {
  const read = (table: string) => {
    if (table === "cases") return db.caseRow;
    if (table === "invoices") return db.invoice;
    if (table === "confidentiality_agreements_requestee") return { first_name: "Jane", last_name: "Doe" };
    if (table === "roles") return { email: "jane@firm.com" };
    return null;
  };
  return {
    supabaseAdmin: {
      from: (table: string) => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: read(table), error: null }) }) }),
        update: (changes: Record<string, unknown>) => {
          db.updates.push(changes);
          return {
            eq: () => ({
              select: () => ({ single: async () => ({ data: { ...db.invoice, ...changes }, error: null }) }),
            }),
          };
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
    db.rpc.mockReset();
    db.updates = [];
  });

  async function sync() {
    const { syncInvoice } = await import("@/lib/invoiceData");
    return syncInvoice(CASE_ID, NOW);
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
});

