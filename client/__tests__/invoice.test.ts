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

  it("settles an unpaid invoice once money already received covers its price", () => {
    const record = aRecord(contentFor(), { total_cents: 85_000 });
    // Below what came in: it takes the new price and is paid; the rest is a refund.
    const lower = { ...contentFor(), total_cents: 20_000 };
    expect(planInvoice({ record, content: lower, theCase: aCase(), booking: unpaid, paidCents: 25_500 })).toBe("settle");
    // Exactly what came in (a reopened case whose change was undone): paid, not stuck unpaid with $0 left.
    const same = { ...contentFor(), total_cents: 85_000 };
    expect(planInvoice({ record, content: same, theCase: aCase(), booking: unpaid, paidCents: 85_000 })).toBe("settle");
    // Nothing received: an ordinary revision, even to a lower price.
    expect(planInvoice({ record, content: lower, theCase: aCase(), booking: unpaid, paidCents: 0 })).toBe("revise");
  });

  it("moves a paid invoice only on a deliberate price change, and reopens only above what was received", () => {
    const paidBooking = { held_since: heldSince, paid_at: ct("2026-10-21", "16:00") };
    const record = aRecord(contentFor(), { total_cents: 115_000 });
    const at = (total_cents: number) => ({ ...contentFor(), total_cents });
    const plan = (content: InvoiceContent, extra: { paidCents?: number; allowReopen?: boolean } = {}) =>
      planInvoice({ record, content, theCase: aCase(), booking: paidBooking, ...extra });
    // A lower price keeps it paid and restates it: the difference is a refund.
    expect(plan(at(85_000), { allowReopen: true })).toBe("settle");
    expect(plan(at(85_000))).toBe("none");
    // Its price fell once already ($1,150 received, now says $850). Back up to
    // $1,000 is still covered; only above $1,150 does it reopen.
    const lowered = aRecord(contentFor(), { total_cents: 85_000 });
    const again = (total: number) =>
      planInvoice({ record: lowered, content: at(total), theCase: aCase(), booking: paidBooking, paidCents: 115_000, allowReopen: true });
    expect(again(100_000)).toBe("settle");
    expect(again(115_000)).toBe("settle");
    expect(again(125_000)).toBe("reopen");
  });

  it("bills the time a focus group ran, to the minute and never under an hour", () => {
    const price = (billed_minutes: number | null) => contentFor(aCase({ hours_requested: 1, billed_minutes }));
    expect(price(null).total_cents).toBe(85_000);
    expect(price(25).total_cents).toBe(85_000);
    expect(price(25).lines[0].quantity).toBe("1 hour × $850.00/hr");
    expect(price(90).total_cents).toBe(127_500);
    expect(price(90).lines[0].quantity).toBe("1 hour 30 minutes × $850.00/hr");
    // 97 minutes at $850/hr is $1,374.1666…, to the nearest cent.
    expect(price(97).total_cents).toBe(137_417);
    // Two hours asked for, 75 minutes run: the time it ran.
    expect(contentFor(aCase({ hours_requested: 2, billed_minutes: 75 })).total_cents).toBe(106_250);
    // In person, at $1,500/hr.
    expect(contentFor(aCase({ hours_requested: 1, billed_minutes: 90, delivery_mode: "offline" })).total_cents).toBe(225_000);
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
    // A lower price on a page view changes nothing.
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
            is: () => chain,
            select: () => ({
              single: async () => result,
              // Awaited directly by a booking update that asks which rows it changed.
              then: (resolve: (v: { data: unknown[]; error: null }) => unknown) =>
                Promise.resolve({ data: [{ case_id: CASE_ID }], error: null }).then(resolve),
            }),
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
const mail = vi.hoisted(() => ({
  sendEmail: vi.fn<(email: { to: string; subject: string; html: string }) => Promise<object>>(async () => ({})),
}));
vi.mock("@/lib/mail", () => ({
  sendEmail: mail.sendEmail,
  emailWrapper: (html: string) => html,
  escHtml: (s: string) => s,
}));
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
    mail.sendEmail.mockClear();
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

  it("credits a sandbox-blind reopen nothing offline when the money was an online payment in the other Stripe mode", async () => {
    db.caseRow = row({ hours_requested: 1, filters: FILTERS });
    db.invoice = aRecord(contentFor(aCase({ hours_requested: 1 })), { total_cents: 85_000 });
    db.booking = { case_id: CASE_ID, slot_id: "slot-1", held_since: heldSince, paid_at: ct("2026-10-21", "16:00") };
    // Paid by card on the live site; this deployment (tests run as the sandbox) can't count it.
    db.payments = [{ id: "p1", amount_cents: 85_000, status: "succeeded", payment_type: "full", livemode: true }];
    await sync({ allowReopen: true });
    expect(db.updates[0]).toMatchObject({ paid_at: null });
    expect(db.updates[0]).not.toHaveProperty("offline_paid_cents");
  });

  it("bills a paid case for a focus group that ran over, and tells staff", async () => {
    db.caseRow = row({ hours_requested: 1, billed_minutes: 90 });
    db.invoice = aRecord(contentFor(aCase({ hours_requested: 1 })), { total_cents: 85_000 });
    db.booking = { case_id: CASE_ID, slot_id: "slot-1", held_since: heldSince, paid_at: ct("2026-10-21", "16:00") };
    db.payments = [{ id: "p1", amount_cents: 85_000, status: "succeeded", payment_type: "full", livemode: false }];
    const result = await sync({ allowReopen: true });
    expect(result?.reopened).toBe(true);
    expect(result?.invoice).toMatchObject({ status: "unpaid", totalCents: 127_500, paidCents: 85_000, remainingCents: 42_500 });
    expect(mail.sendEmail).toHaveBeenCalledTimes(1);
    expect(mail.sendEmail.mock.calls[0][0].subject).toContain("Paid case reopened");
  });

  it("restates a paid case whose focus group ran short, keeps it paid, and emails staff the refund", async () => {
    const paidAt = ct("2026-10-21", "16:00");
    db.caseRow = row({ hours_requested: 2, billed_minutes: 75 });
    db.invoice = aRecord();
    db.booking = { case_id: CASE_ID, slot_id: "slot-1", held_since: heldSince, paid_at: paidAt };
    db.payments = [{ id: "p1", amount_cents: 170_000, status: "succeeded", payment_type: "full", livemode: false }];

    // A page view leaves it as paid.
    await sync();
    expect(db.updates).toEqual([]);
    expect(mail.sendEmail).not.toHaveBeenCalled();

    const result = await sync({ allowReopen: true });
    expect(result?.refundDueCents).toBe(63_750);
    expect(result?.invoice).toMatchObject({ status: "paid", totalCents: 106_250, paidCents: 170_000, overpaidCents: 63_750 });
    // The paid mark stays; nothing offline to keep, as a card paid it.
    expect(db.updates[0]).not.toHaveProperty("paid_at");
    expect(db.updates[0]).not.toHaveProperty("offline_paid_cents");
    expect(mail.sendEmail).toHaveBeenCalledTimes(1);
    const sent = mail.sendEmail.mock.calls[0][0];
    expect(sent.to).toBe("info@texasjurystudy.com");
    expect(sent.subject).toBe("Refund due: $637.50 for Smith v. Jones");
    expect(invoiceFooterNote(result!.invoice!)).toContain("$637.50 more than its final total");
  });

  it("keeps a check that paid a case in full when its price falls, with when it was marked paid", async () => {
    const paidAt = ct("2026-10-21", "16:00");
    db.caseRow = row({ hours_requested: 2, billed_minutes: 60 });
    db.invoice = aRecord();
    db.booking = { case_id: CASE_ID, slot_id: "slot-1", held_since: heldSince, paid_at: paidAt };
    const result = await sync({ allowReopen: true });
    expect(db.updates[0]).toMatchObject({ offline_paid_cents: 170_000, offline_paid_at: paidAt });
    expect(db.updates[0]).not.toHaveProperty("paid_at");
    expect(result?.refundDueCents).toBe(85_000);
    expect(result?.invoice?.receipts).toHaveLength(1);
    expect(result?.invoice?.receipts[0]).toMatchObject({ amountCents: 170_000, paidAt });
  });

  it("marks a case paid when its price falls to what a deposit already covered", async () => {
    db.caseRow = row({ hours_requested: 1 });
    db.invoice = aRecord(contentFor(aCase({ hours_requested: 4 })), { total_cents: 340_000 });
    db.booking = {
      case_id: CASE_ID,
      slot_id: "slot-1",
      held_since: heldSince,
      paid_at: null,
      deposit_paid_at: ct("2026-10-21", "16:00"),
      deposit_livemode: false,
      deposit_cents: 102_000,
    };
    db.payments = [{ id: "p1", amount_cents: 102_000, status: "succeeded", payment_type: "deposit", livemode: false }];
    const result = await sync();
    expect(db.updates[0]).toMatchObject({ paid_at: new Date(NOW).toISOString(), paid_by: null });
    expect(db.updates[1]).toMatchObject({ total_cents: 85_000 });
    expect(result?.refundDueCents).toBe(17_000);
    expect(result?.invoice).toMatchObject({ status: "paid", totalCents: 85_000, overpaidCents: 17_000 });
    expect(mail.sendEmail.mock.calls[0][0].subject).toContain("Refund due: $170.00");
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

