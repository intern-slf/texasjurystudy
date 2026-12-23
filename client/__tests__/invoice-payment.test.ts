import { describe, it, expect, vi, beforeEach } from "vitest";
import { FakeDb } from "./helpers/fakeSupabase";
import {
  canMoveTo,
  checkoutEventOutcome,
  onlinePaymentBlock,
  paymentMethodLabel,
  settleOutcome,
} from "@/lib/invoicePayment";
import { summarizePayments } from "@/lib/paymentSchedule";
import { SUPPORT_EMAIL } from "@/lib/legal-constants";

/* ---------------------------------------------------------------------------
   Paying an invoice online with Stripe Checkout: the rules (lib/invoicePayment),
   the firm's action that opens Checkout (lib/actions/requesteeInvoicePayment),
   the webhook's bookkeeping (applyCheckoutEvent in lib/invoicePaymentData) and
   the webhook route's signature check (app/api/stripe/webhook).
--------------------------------------------------------------------------- */

const CASE_ID = "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b";
const FIRM = "firm-1";

const db = new FakeDb();

const mocks = vi.hoisted(() => ({
  host: { current: "app.example.com" },
  firm: { current: "firm-1" as string | null },
  enabled: { current: true },
  live: { current: false },
  syncInvoice: vi.fn(),
  sendEmail: vi.fn(async () => ({ attachments: 0 })),
  stripe: {
    checkout: {
      sessions: {
        create: vi.fn(),
        retrieve: vi.fn(),
        expire: vi.fn(async () => ({})),
      },
    },
    paymentIntents: { retrieve: vi.fn() },
    webhooks: { constructEvent: vi.fn() },
  },
}));

vi.mock("@/lib/requireRequestee", () => ({
  requireRequestee: async () => {
    if (!mocks.firm.current) throw new Error("Not authorized");
    return mocks.firm.current;
  },
}));
vi.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: (t: string) => db.from(t) } }));
vi.mock("@/lib/invoiceData", () => ({ syncInvoice: mocks.syncInvoice }));
vi.mock("@/lib/stripe", () => ({
  onlinePaymentEnabled: () => mocks.enabled.current,
  stripeKeyIsLive: () => mocks.live.current,
  deploymentIsLive: () => mocks.live.current,
  getStripe: () => mocks.stripe,
}));
vi.mock("@/lib/mail", () => ({
  sendEmail: mocks.sendEmail,
  emailWrapper: (s: string) => s,
  escHtml: (s: string) => s,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: mocks.host.current }) }));

function invoiceData({
  status = "unpaid",
  totalCents = 150000,
  ownerIds = [FIRM],
  paidAt = null as string | null,
  // Scheduled: the case holds a time, so payment is asked for.
  dueAt = "2026-11-20T05:59:00.000Z" as string | null,
  approved = true,
  paymentPlan = "full",
  paidCents = 0,
  depositPaid = false,
  remainingCents = null as number | null,
} = {}) {
  const remaining = remainingCents ?? totalCents;
  return {
    invoice: {
      number: "INV-2026-0007",
      caseTitle: "Smith v. Jones",
      issuedAt: "2026-11-01T15:00:00.000Z",
      dueAt,
      paidAt,
      status,
      billedTo: { name: "Jane Doe", email: "jane@firm.com" },
      lines: [],
      totalCents,
      approved,
      paymentPlan,
      depositCents: Math.round(totalCents * 0.3),
      balanceCents: totalCents - Math.round(totalCents * 0.3),
      paidCents,
      depositPaid,
      remainingCents: remaining,
      underway: null,
    },
    ownerIds,
  };
}

function payment(overrides: Record<string, unknown> = {}) {
  return {
    id: "pay-1",
    case_id: CASE_ID,
    invoice_id: "inv-1",
    stripe_checkout_session_id: "cs_old",
    stripe_payment_intent_id: null,
    amount_cents: 150000,
    payment_type: "full",
    livemode: false,
    status: "open",
    created_at: "2026-11-19T10:00:00.000Z",
    succeeded_at: null,
    method_type: null,
    method_brand: null,
    method_last4: null,
    ...overrides,
  };
}

function event(type: string, session: Record<string, unknown>) {
  return {
    id: "evt_1",
    type,
    created: Date.parse("2026-11-19T12:00:00.000Z") / 1000,
    livemode: false,
    data: { object: { id: "cs_old", metadata: { case_id: CASE_ID }, amount_total: 150000, ...session } },
  };
}

/** A PaymentIntent whose charge was made with `details`. */
function charged(details: Record<string, unknown>) {
  return { id: "pi_1", latest_charge: { id: "ch_1", payment_method_details: details } };
}

/** Every email sent, in order. */
function sentMail() {
  return (mocks.sendEmail.mock.calls as unknown as [
    { to: string; subject: string; html: string; attachments?: { filename: string; contentBase64: string }[] },
  ][]).map(([m]) => m);
}
const firmMail = () => sentMail().filter((m) => m.to === "jane@firm.com");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.firm.current = FIRM;
  mocks.enabled.current = true;
  mocks.live.current = false;
  mocks.stripe.checkout.sessions.create.mockImplementation(async () => ({
    id: "cs_new",
    url: "https://checkout.stripe.com/c/pay/cs_new",
    livemode: false,
  }));
  mocks.syncInvoice.mockResolvedValue(invoiceData());
  mocks.stripe.paymentIntents.retrieve.mockResolvedValue(charged({ type: "card", card: { brand: "visa", last4: "4242" } }));
  db.reset({ invoices: [{ id: "inv-1", case_id: CASE_ID }], invoice_payments: [], requestee_slot_bookings: [] });
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com";
});

describe("onlinePaymentBlock", () => {
  const owed = { status: "unpaid" as const, totalCents: 150000, dueAt: "2026-10-30T04:59:00.000Z", approved: true };

  it("lets an unpaid or overdue invoice be paid", () => {
    expect(onlinePaymentBlock(owed, [])).toBeNull();
    expect(onlinePaymentBlock({ ...owed, status: "overdue" }, [{ status: "expired", livemode: false }, { status: "failed", livemode: false }])).toBeNull();
  });

  it("refuses a paid, void, in-flight or sub-50-cent invoice", () => {
    expect(onlinePaymentBlock({ ...owed, status: "paid" }, [])).toBe("paid");
    // A succeeded full row only reads as paid once it covers the invoice.
    expect(onlinePaymentBlock(owed, [{ status: "succeeded", livemode: false, amount_cents: 150000 }])).toBe("paid");
    expect(onlinePaymentBlock({ ...owed, status: "void" }, [])).toBe("void");
    expect(onlinePaymentBlock(owed, [{ status: "processing", livemode: false }])).toBe("processing");
    expect(onlinePaymentBlock({ ...owed, totalCents: 49 }, [])).toBe("too_small");
  });

  it("lets a reopened paid invoice be paid for the difference", () => {
    const reopened = {
      ...owed,
      paymentPlan: "full" as const,
      totalCents: 115000,
      paidCents: 85000,
      dueAt: null,
    };
    const paidInFull = [{ status: "succeeded" as const, livemode: false, amount_cents: 85000, payment_type: "full" as const }];
    expect(onlinePaymentBlock(reopened, paidInFull)).toBeNull();
    // Once the difference also arrives, the summary is fully paid.
    expect(onlinePaymentBlock({ ...reopened, paidCents: 115000 }, paidInFull)).toBe("paid");
  });

  it("asks for a one-payment invoice once it has a due date, as before", () => {
    expect(onlinePaymentBlock({ ...owed, dueAt: null }, [])).toBeNull();
    expect(onlinePaymentBlock({ ...owed, dueAt: null }, [], "balance")).toBe("not_scheduled");
    // Already paid still reads as paid.
    expect(onlinePaymentBlock({ ...owed, status: "paid", dueAt: null }, [])).toBe("paid");
  });

  it("holds the deposit until the case is approved, and the balance until the focus group has a day", () => {
    expect(onlinePaymentBlock({ ...owed, approved: false }, [], "deposit")).toBe("not_due");
    expect(onlinePaymentBlock({ ...owed, approved: false, dueAt: null }, [], "full")).toBe("not_due");
    expect(onlinePaymentBlock({ ...owed, approved: true, dueAt: null }, [], "deposit")).toBeNull();
    expect(onlinePaymentBlock({ ...owed, approved: true, dueAt: null }, [], "balance")).toBe("not_scheduled");
  });

  it("lets a firm on the 30/70 plan pay the whole invoice up front once approved", () => {
    const plan = { ...owed, paymentPlan: "deposit" as const, dueAt: null };
    expect(onlinePaymentBlock(plan, [], "full")).toBeNull();
    // Not before approval, and not the deposit after it has arrived.
    expect(onlinePaymentBlock({ ...plan, approved: false }, [], "full")).toBe("not_due");
    expect(onlinePaymentBlock(plan, [{ status: "succeeded", payment_type: "deposit", amount_cents: 45000, livemode: false }], "deposit")).toBe(
      "paid"
    );
    // A check deposit counts even though it has no payment row.
    expect(onlinePaymentBlock({ ...plan, depositPaid: true }, [], "deposit")).toBe("paid");
  });

  it("only asks for the balance once the deposit is in and the focus group has a day", () => {
    const plan = { ...owed, paymentPlan: "deposit" as const };
    expect(onlinePaymentBlock(plan, [], "balance")).toBe("not_due");
    expect(onlinePaymentBlock(plan, [{ status: "succeeded", payment_type: "deposit", amount_cents: 45000, livemode: false }], "balance")).toBeNull();
    expect(
      onlinePaymentBlock({ ...plan, dueAt: null }, [{ status: "succeeded", payment_type: "deposit", amount_cents: 45000, livemode: false }], "balance")
    ).toBe("not_scheduled");
    // Other plans have no 30/70 balance.
    expect(onlinePaymentBlock({ ...plan, paymentPlan: "full" as const }, [], "balance")).toBe("not_due");
    expect(onlinePaymentBlock({ ...plan, paymentPlan: "scheduled" as const }, [], "balance")).toBe("not_due");
  });

  it("ignores a succeeded payment from the other Stripe mode", () => {
    mocks.live.current = true;
    const plan = { ...owed, paymentPlan: "deposit" as const, dueAt: null };
    const sandboxDeposit = [
      { status: "succeeded" as const, payment_type: "deposit" as const, amount_cents: 45000, livemode: false },
    ];
    // A sandbox deposit doesn't make a live invoice's deposit paid.
    expect(onlinePaymentBlock(plan, sandboxDeposit, "deposit")).toBeNull();
    expect(onlinePaymentBlock(plan, [{ ...sandboxDeposit[0], livemode: true }], "deposit")).toBe("paid");
  });

  it("asks for the pay-in-full plan once approved, even before the focus group has a day", () => {
    const plan = { ...owed, paymentPlan: "full" as const, dueAt: null };
    expect(onlinePaymentBlock(plan, [], "full")).toBeNull();
    expect(onlinePaymentBlock({ ...plan, approved: false }, [], "full")).toBe("not_due");
    // Legacy one-payment invoices keep the focus-group-day rule.
    const legacy = { ...owed, paymentPlan: "scheduled" as const, dueAt: null };
    expect(onlinePaymentBlock(legacy, [], "full")).toBe("not_scheduled");
    expect(onlinePaymentBlock({ ...legacy, dueAt: owed.dueAt, approved: false }, [], "full")).toBeNull();
  });
});

describe("summarizePayments", () => {
  const deposit = { amount_cents: 45000, status: "succeeded", payment_type: "deposit" as const };
  const balance = { amount_cents: 105000, status: "succeeded", payment_type: "balance" as const };
  const full = { amount_cents: 150000, status: "succeeded", payment_type: "full" as const };

  it("splits the invoice 30/70, rounding the deposit", () => {
    expect(summarizePayments(150000, [])).toMatchObject({
      depositCents: 45000,
      balanceCents: 105000,
      paidCents: 0,
      remainingCents: 150000,
      depositPaid: false,
      fullyPaid: false,
      underway: null,
    });
    expect(summarizePayments(999, []).depositCents).toBe(300);
    expect(summarizePayments(999, []).balanceCents).toBe(699);
  });

  it("counts a check deposit, but not twice once it arrives online", () => {
    expect(summarizePayments(150000, [], true)).toMatchObject({
      paidCents: 45000,
      remainingCents: 105000,
      depositPaid: true,
      fullyPaid: false,
    });
    expect(summarizePayments(150000, [deposit], true)).toMatchObject({ paidCents: 45000, remainingCents: 105000 });
    expect(summarizePayments(150000, [full], true)).toMatchObject({
      paidCents: 150000,
      fullyPaid: true,
    });
    // A later online balance is a separate 70%, so the check deposit still counts.
    expect(summarizePayments(150000, [balance], true)).toMatchObject({
      paidCents: 150000,
      fullyPaid: true,
      depositPaid: true,
    });
  });

  it("counts a check deposit alongside an online full payment of the remainder", () => {
    // The firm paid the 30% deposit by check, then paid the remaining 70%
    // online with kind "full": together they cover the invoice.
    const remainder = { amount_cents: 105000, status: "succeeded", payment_type: "full" as const };
    expect(summarizePayments(150000, [remainder], true)).toMatchObject({
      paidCents: 150000,
      remainingCents: 0,
      depositPaid: true,
      fullyPaid: true,
    });
    // Two online full-type rows that together reach the total also cover the
    // deposit, so the check marker stops counting.
    const part = { amount_cents: 75000, status: "succeeded", payment_type: "full" as const };
    expect(summarizePayments(150000, [part, part], true)).toMatchObject({
      paidCents: 150000,
      remainingCents: 0,
      fullyPaid: true,
    });
  });

  it("counts a check deposit at the amount it was recorded for", () => {
    expect(summarizePayments(115000, [], true, 25500)).toMatchObject({
      paidCents: 25500,
      depositCents: 25500,
      balanceCents: 89500,
      remainingCents: 89500,
      depositPaid: true,
      fullyPaid: false,
    });
    // Rows recorded before the amount was kept fall back to 30% of the total.
    expect(summarizePayments(115000, [], true, null)).toMatchObject({
      paidCents: 34500,
      depositCents: 34500,
      balanceCents: 80500,
      remainingCents: 80500,
      depositPaid: true,
    });
  });

  it("credits the deposit actually received after the total changes", () => {
    const deposit = { amount_cents: 25500, status: "succeeded", payment_type: "deposit" as const };
    expect(summarizePayments(115000, [deposit])).toMatchObject({
      depositPaid: true,
      depositCents: 25500,
      balanceCents: 89500,
      paidCents: 25500,
      remainingCents: 89500,
    });
  });

  it("tracks the installments as they arrive", () => {
    expect(summarizePayments(150000, [deposit])).toMatchObject({
      paidCents: 45000,
      remainingCents: 105000,
      depositPaid: true,
      fullyPaid: false,
    });
    expect(summarizePayments(150000, [deposit, balance])).toMatchObject({
      paidCents: 150000,
      remainingCents: 0,
      fullyPaid: true,
    });
  });

  it("counts offline money kept from a reopened case as the deposit received", () => {
    // $850 by check, then the price rose to $1,150: the 30% is long covered.
    const summary = summarizePayments(115000, [], false, null, 85000);
    expect(summary).toMatchObject({ paidCents: 85000, remainingCents: 30000, depositPaid: true });
  });

  it("counts offline money kept when a paid case reopens", () => {
    expect(summarizePayments(115000, [], false, null, 85000)).toMatchObject({
      paidCents: 85000,
      remainingCents: 30000,
      fullyPaid: false,
    });
    // It is separate from a recorded check deposit.
    expect(summarizePayments(115000, [], true, 25500, 85000)).toMatchObject({
      paidCents: 110500,
      remainingCents: 4500,
    });
  });

  it("reports money on its way or under review, without counting it", () => {
    expect(summarizePayments(150000, [{ amount_cents: 45000, status: "processing", payment_type: "deposit" }])).toMatchObject({
      paidCents: 0,
      depositPaid: false,
      underway: "processing",
    });
    expect(summarizePayments(150000, [{ amount_cents: 45000, status: "review", payment_type: "deposit" }])).toMatchObject({
      paidCents: 0,
      underway: "review",
    });
  });
});

describe("checkoutEventOutcome", () => {
  it("marks paid only when the money has arrived", () => {
    expect(checkoutEventOutcome("checkout.session.completed", "paid")).toBe("paid");
    expect(checkoutEventOutcome("checkout.session.completed", "unpaid")).toBe("processing");
    expect(checkoutEventOutcome("checkout.session.async_payment_succeeded", "paid")).toBe("paid");
    expect(checkoutEventOutcome("checkout.session.async_payment_failed", "unpaid")).toBe("failed");
    expect(checkoutEventOutcome("checkout.session.expired", "unpaid")).toBe("expired");
    expect(checkoutEventOutcome("payment_intent.succeeded", "paid")).toBeNull();
  });

  it("never moves a row backwards", () => {
    expect(canMoveTo("expired")).not.toContain("succeeded");
    expect(canMoveTo("failed")).not.toContain("succeeded");
    expect(canMoveTo("processing")).toEqual(["open"]);
  });
});

describe("paymentMethodLabel", () => {
  const method = (method_type: string | null, method_brand: string | null = null, method_last4: string | null = null) => ({
    method_type,
    method_brand,
    method_last4,
  });

  it("names a card by its brand and last 4, as a receipt does", () => {
    expect(paymentMethodLabel(method("card", "visa", "4242"))).toBe("Visa ending in 4242");
    expect(paymentMethodLabel(method("card", "amex", "0005"))).toBe("American Express ending in 0005");
    expect(paymentMethodLabel(method("card", "some_new_brand", "1111"))).toBe("Some new brand ending in 1111");
    expect(paymentMethodLabel(method("card"))).toBe("Card");
  });

  it("names a bank transfer, with the bank and account's last 4 when Stripe gives them", () => {
    expect(paymentMethodLabel(method("us_bank_account", "STRIPE TEST BANK", "6789"))).toBe(
      "Bank transfer (ACH) · STRIPE TEST BANK ending in 6789"
    );
    expect(paymentMethodLabel(method("us_bank_account", null, "6789"))).toBe("Bank transfer (ACH) · Account ending in 6789");
    expect(paymentMethodLabel(method("us_bank_account"))).toBe("Bank transfer (ACH)");
  });

  it("says nothing when it doesn't know", () => {
    expect(paymentMethodLabel(method(null))).toBeNull();
    expect(paymentMethodLabel(method("link"))).toBe("Link");
  });
});

describe("settleOutcome", () => {
  const at = "2026-11-19T12:00:00.000Z";
  const invoice = (status: string, totalCents = 150000, paidAt: string | null = null) =>
    ({ status, totalCents, paidAt }) as never;

  it("pays only when the money is exactly what the invoice says now", () => {
    expect(settleOutcome(invoice("unpaid"), 150000, at)).toBe("pay");
    expect(settleOutcome(invoice("overdue"), 150000, at)).toBe("pay");
    expect(settleOutcome(invoice("unpaid", 170000), 150000, at)).toBe("amount");
    expect(settleOutcome(invoice("unpaid", 120000), 150000, at)).toBe("amount");
  });

  it("sends a payment on a paid, void or missing invoice for review", () => {
    expect(settleOutcome(invoice("paid", 150000, "2026-11-18T09:00:00.000Z"), 150000, at)).toBe("already_paid");
    expect(settleOutcome(invoice("void"), 150000, at)).toBe("void");
    expect(settleOutcome(null, 150000, at)).toBe("no_invoice");
  });

  it("knows a retry of the payment that already paid it", () => {
    expect(settleOutcome(invoice("paid", 150000, "2026-11-19T12:00:00+00:00"), 150000, at)).toBe("pay");
  });

  it("takes an exact 30% deposit as a deposit, never as paying the invoice", () => {
    expect(settleOutcome(invoice("unpaid"), 45000, at, "deposit")).toBe("deposit");
    // The old total's 30% after the invoice moved on is held for review.
    expect(settleOutcome(invoice("unpaid", 170000), 45000, at, "deposit")).toBe("amount");
  });

  it("sends a second deposit for review once the deposit is already in", () => {
    // The first arrived online, so the webhook adds up its payment row...
    expect(settleOutcome(invoice("unpaid"), 45000, at, "deposit", 45000)).toBe("deposit_already_paid");
    // ...or the webhook passes the invoice's own paid figure, which includes
    // a check deposit that has no payment row.
    expect(settleOutcome(invoice("unpaid"), 45000, at, "deposit", 45000)).toBe("deposit_already_paid");
    expect(settleOutcome(invoice("unpaid"), 45000, at, "deposit", 60000)).toBe("deposit_already_paid");
    // Less than the deposit means the first one hasn't arrived.
    expect(settleOutcome(invoice("unpaid"), 45000, at, "deposit", 44999)).toBe("deposit");
  });

  it("takes the balance only when the payments before it complete the invoice", () => {
    expect(settleOutcome(invoice("unpaid"), 105000, at, "balance", 45000)).toBe("pay");
    expect(settleOutcome(invoice("unpaid"), 105000, at, "balance", 0)).toBe("amount");
    // A check deposit has no payment row, so the webhook passes the invoice's
    // own paid figure as already received.
    expect(settleOutcome(invoice("unpaid"), 105000, at, "balance", 45000)).toBe("pay");
    expect(settleOutcome(invoice("unpaid"), 90000, at, "full", 60000)).toBe("pay");
  });
});

describe("startInvoicePayment", () => {
  async function start(kind: "deposit" | "balance" | "full" = "full") {
    const { startInvoicePayment } = await import("@/lib/actions/requesteeInvoicePayment");
    return startInvoicePayment(CASE_ID, kind);
  }

  it("opens Checkout for the invoice total and records the session", async () => {
    const result = await start();

    expect(result).toEqual({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_new" });
    const params = mocks.stripe.checkout.sessions.create.mock.calls[0][0];
    expect(params.mode).toBe("payment");
    expect(params.line_items[0].price_data.unit_amount).toBe(150000);
    expect(params.metadata).toEqual({ case_id: CASE_ID, invoice_number: "INV-2026-0007", payment_type: "full" });
    expect(params.customer_email).toBe("jane@firm.com");
    expect(params.success_url).toBe(`https://app.example.com/invoice/${CASE_ID}?payment=done&kind=full`);
    // Dynamic payment methods: card and ACH come from the Dashboard, not the code.
    expect(params).not.toHaveProperty("payment_method_types");
    expect(db.rows("invoice_payments")).toMatchObject([
      {
        case_id: CASE_ID,
        invoice_id: "inv-1",
        stripe_checkout_session_id: "cs_new",
        amount_cents: 150000,
        created_by: FIRM,
        livemode: false,
      },
    ]);
  });

  it("lets only one of two racing clicks open a session", async () => {
    // The other click's row lands between our check and our insert.
    mocks.stripe.checkout.sessions.create.mockImplementation(async () => {
      db.rows("invoice_payments").push(payment({ stripe_checkout_session_id: "cs_other" }));
      return { id: "cs_new", url: "https://checkout.stripe.com/c/pay/cs_new", livemode: false };
    });

    expect(await start()).toEqual({ ok: false, error: expect.stringContaining("just started in another window") });
    expect(mocks.stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_new");
    expect(db.rows("invoice_payments").map((p) => p.stripe_checkout_session_id)).toEqual(["cs_other"]);
  });

  it("won't take another payment while one is being checked", async () => {
    db.reset({ invoices: [{ id: "inv-1", case_id: CASE_ID }], invoice_payments: [payment({ status: "review" })] });
    expect(await start()).toEqual({ ok: false, error: expect.stringContaining("checking it") });
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("sends a preview's payers back to the preview address they paid from, not the live site", async () => {
    process.env.VERCEL_ENV = "preview";
    process.env.VERCEL_URL = "texasjurystudy-abc123.vercel.app";
    process.env.VERCEL_BRANCH_URL = "texasjurystudy-git-feat-slf.vercel.app";
    process.env.PREVIEW_RETURN_HOSTS = "tjs-stripe-preview.vercel.app, other-alias.vercel.app";
    const backTo = async (host: string) => {
      db.reset({ invoices: [{ id: "inv-1", case_id: CASE_ID }], invoice_payments: [] });
      mocks.stripe.checkout.sessions.create.mockClear();
      mocks.host.current = host;
      await start();
      const params = mocks.stripe.checkout.sessions.create.mock.calls[0][0];
      expect(params.cancel_url).toBe(params.success_url.replace("payment=done", "payment=cancelled"));
      return params.success_url.replace(`/invoice/${CASE_ID}?payment=done&kind=full`, "");
    };
    try {
      // Its own addresses, where the firm is logged in.
      expect(await backTo("tjs-stripe-preview.vercel.app")).toBe("https://tjs-stripe-preview.vercel.app");
      expect(await backTo("texasjurystudy-git-feat-slf.vercel.app")).toBe("https://texasjurystudy-git-feat-slf.vercel.app");
      expect(await backTo("texasjurystudy-abc123.vercel.app")).toBe("https://texasjurystudy-abc123.vercel.app");
      // Anything else, even another *.vercel.app site, gets the deployment's own address.
      expect(await backTo("someone-else.vercel.app")).toBe("https://texasjurystudy-abc123.vercel.app");
      expect(await backTo("evil.example.com")).toBe("https://texasjurystudy-abc123.vercel.app");
    } finally {
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_URL;
      delete process.env.VERCEL_BRANCH_URL;
      delete process.env.PREVIEW_RETURN_HOSTS;
      mocks.host.current = "app.example.com";
    }
  });

  it("refuses another firm's case without touching Stripe", async () => {
    mocks.syncInvoice.mockResolvedValue(invoiceData({ ownerIds: ["someone-else"] }));
    expect(await start()).toEqual({ ok: false, error: "That invoice doesn't exist." });
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("refuses a deposit before approval, and a balance before a date, without touching Stripe", async () => {
    mocks.syncInvoice.mockResolvedValue(invoiceData({ dueAt: null, approved: false, paymentPlan: "deposit" }));
    expect(await start("deposit")).toEqual({ ok: false, error: "This part of the invoice isn't due yet." });
    expect(await start("balance")).toEqual({
      ok: false,
      error: "You can pay the balance once your focus group has a date.",
    });
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("opens Checkout for the 30% deposit once the case is approved", async () => {
    mocks.syncInvoice.mockResolvedValue(invoiceData({ dueAt: null, paymentPlan: "deposit", remainingCents: 150000 }));
    expect(await start("deposit")).toEqual({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_new" });
    const params = mocks.stripe.checkout.sessions.create.mock.calls[0][0];
    expect(params.line_items[0].price_data.unit_amount).toBe(45000);
    expect(params.metadata).toMatchObject({ payment_type: "deposit" });
    expect(db.rows("invoice_payments")[0]).toMatchObject({ amount_cents: 45000, payment_type: "deposit" });
  });

  it("charges only what's left for the balance after a deposit", async () => {
    mocks.syncInvoice.mockResolvedValue(
      invoiceData({ paymentPlan: "deposit", paidCents: 45000, remainingCents: 105000 })
    );
    expect(await start("balance")).toEqual({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_new" });
    const params = mocks.stripe.checkout.sessions.create.mock.calls[0][0];
    expect(params.line_items[0].price_data.unit_amount).toBe(105000);
    expect(params.metadata).toMatchObject({ payment_type: "balance" });
  });

  it("refuses while online payment is off", async () => {
    mocks.enabled.current = false;
    expect((await start()).ok).toBe(false);
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("refuses while a bank payment is processing", async () => {
    db.reset({ invoices: [{ id: "inv-1", case_id: CASE_ID }], invoice_payments: [payment({ status: "processing" })] });
    const result = await start();
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ error: expect.stringContaining("already on its way") });
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("reuses an open session for the same amount, so two tabs can't both pay", async () => {
    db.reset({ invoices: [{ id: "inv-1", case_id: CASE_ID }], invoice_payments: [payment()] });
    mocks.stripe.checkout.sessions.retrieve.mockResolvedValue({
      id: "cs_old",
      status: "open",
      amount_total: 150000,
      livemode: false,
      metadata: { payment_type: "full" },
      cancel_url: `https://app.example.com/invoice/${CASE_ID}?payment=cancelled&kind=full`,
      url: "https://checkout.stripe.com/c/pay/cs_old",
    });

    expect(await start()).toEqual({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_old" });
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("opens a new session rather than reuse one that would return the firm to another address", async () => {
    db.reset({ invoices: [{ id: "inv-1", case_id: CASE_ID }], invoice_payments: [payment()] });
    mocks.stripe.checkout.sessions.retrieve.mockResolvedValue({
      id: "cs_old",
      status: "open",
      amount_total: 150000,
      cancel_url: `https://texasjurystudy-old.vercel.app/invoice/${CASE_ID}?payment=cancelled`,
      url: "https://checkout.stripe.com/c/pay/cs_old",
    });

    expect((await start()).ok).toBe(true);
    expect(mocks.stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_old");
    expect(mocks.stripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it("expires an open session for an old amount before opening a new one", async () => {
    db.reset({ invoices: [{ id: "inv-1", case_id: CASE_ID }], invoice_payments: [payment({ amount_cents: 120000 })] });
    mocks.stripe.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_old", status: "open", amount_total: 120000, url: "x" });

    expect((await start()).ok).toBe(true);
    expect(mocks.stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_old");
    expect(db.rows("invoice_payments").map((p) => [p.stripe_checkout_session_id, p.status ?? "open"])).toEqual([
      ["cs_old", "expired"],
      ["cs_new", "open"],
    ]);
  });

  it("won't open a second session while a completed one awaits its webhook", async () => {
    db.reset({ invoices: [{ id: "inv-1", case_id: CASE_ID }], invoice_payments: [payment()] });
    mocks.stripe.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_old", status: "complete", amount_total: 150000 });

    expect((await start()).ok).toBe(false);
    expect(mocks.stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });
});

describe("applyCheckoutEvent", () => {
  async function apply(type: string, session: Record<string, unknown> = {}) {
    const { applyCheckoutEvent } = await import("@/lib/invoicePaymentData");
    return applyCheckoutEvent(event(type, session) as never);
  }

  it("marks the case paid when a card payment completes, and tells info@", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [{ case_id: CASE_ID, slot_id: "slot-1", held_since: "x", paid_at: null }] });

    expect(await apply("checkout.session.completed", { payment_status: "paid", payment_intent: "pi_1" })).toBe("paid");
    expect(db.rows("requestee_slot_bookings")[0]).toMatchObject({ paid_at: "2026-11-19T12:00:00.000Z", paid_by: null, slot_id: "slot-1" });
    expect(db.rows("invoice_payments")[0]).toMatchObject({ status: "succeeded", stripe_payment_intent_id: "pi_1" });
    expect(sentMail().map((m) => m.to)).toEqual([SUPPORT_EMAIL, "jane@firm.com"]);
  });

  it("confirms a full payment to the firm", async () => {
    mocks.live.current = true;
    db.reset({ invoice_payments: [payment({ livemode: true })], requestee_slot_bookings: [] });
    const { applyCheckoutEvent } = await import("@/lib/invoicePaymentData");

    await applyCheckoutEvent({
      ...event("checkout.session.completed", { payment_status: "paid", payment_intent: "pi_1" }),
      livemode: true,
    } as never);
    const mail = firmMail()[0];
    expect(mail.subject).toBe("Payment received: $1,500.00 for Smith v. Jones");
    expect(mail.html).toContain("Your invoice is paid in full");
    expect(mail.html).toContain("INV-2026-0007");
    expect(mail.html).toContain("Visa ending in 4242");
    expect(mail.html).toContain("Nov 19, 2026");
    expect(mail.html).toContain(`https://app.example.com/invoice/${CASE_ID}`);
  });

  it("attaches the payment's receipt to the firm's confirmation", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });
    const paid = invoiceData();
    const receipt = {
      number: "INV-2026-0007-1",
      label: "Payment in full",
      paidAt: "2026-11-19T12:00:00.000Z",
      method: "Visa ending in 4242",
      amountCents: 150000,
      balanceAfterCents: 0,
      paymentId: "pay-1",
    };
    // Read to settle the payment, to mark the case paid, then for the receipt.
    mocks.syncInvoice
      .mockResolvedValueOnce(invoiceData())
      .mockResolvedValueOnce(invoiceData())
      .mockResolvedValueOnce({ ...paid, invoice: { ...paid.invoice, receipts: [receipt] } });

    await apply("checkout.session.completed", { payment_status: "paid", payment_intent: "pi_1" });
    const mail = firmMail()[0];
    expect(mail.html).toContain("INV-2026-0007-1");
    expect(mail.html).toContain("Your receipt is attached");
    expect(mail.attachments).toHaveLength(1);
    expect(mail.attachments![0].filename).toBe("Receipt INV-2026-0007-1 - Texas Jury Study.pdf");
    expect(Buffer.from(mail.attachments![0].contentBase64, "base64").toString("latin1")).toMatch(/^%PDF/);
  });

  it("still confirms the payment when its receipt can't be made", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });
    mocks.syncInvoice.mockResolvedValueOnce(invoiceData()).mockRejectedValue(new Error("db down"));

    await apply("checkout.session.completed", { payment_status: "paid" });
    expect(firmMail()).toHaveLength(1);
    expect(firmMail()[0].attachments).toBeUndefined();
    expect(firmMail()[0].html).not.toContain("receipt is attached");
  });

  it("confirms a deposit to the firm with the balance left, marked as a test in the sandbox", async () => {
    db.reset({ invoice_payments: [payment({ amount_cents: 45000, payment_type: "deposit" })], requestee_slot_bookings: [] });

    await apply("checkout.session.completed", { payment_status: "paid", amount_total: 45000 });
    const mail = firmMail()[0];
    expect(mail.subject).toBe("[Test] Deposit received: $450.00 for Smith v. Jones");
    expect(mail.html).toContain("$1,050.00");
    expect(mail.html).toContain("due on the day of your focus group");
    expect(mail.html).not.toContain("paid in full");
  });

  it("confirms a bank payment to the firm once it clears, not when it starts", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });

    await apply("checkout.session.completed", { payment_status: "unpaid" });
    expect(firmMail()).toHaveLength(0);
    await apply("checkout.session.async_payment_succeeded", { payment_status: "paid" });
    expect(firmMail()).toHaveLength(1);
  });

  it("doesn't confirm a payment held for review to the firm", async () => {
    db.reset({ invoice_payments: [payment({ amount_cents: 120000 })], requestee_slot_bookings: [] });

    await apply("checkout.session.completed", { payment_status: "paid", amount_total: 120000 });
    expect(sentMail().map((m) => m.to)).toEqual([SUPPORT_EMAIL]);
  });

  it("still records the payment when the emails fail or the firm has no address", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });
    mocks.sendEmail.mockRejectedValueOnce(new Error("mailer down")).mockRejectedValueOnce(new Error("mailer down"));
    expect(await apply("checkout.session.completed", { payment_status: "paid" })).toBe("paid");

    mocks.sendEmail.mockClear();
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });
    const noEmail = invoiceData();
    mocks.syncInvoice.mockResolvedValue({ ...noEmail, invoice: { ...noEmail.invoice, billedTo: { name: "Jane Doe", email: null } } });
    expect(await apply("checkout.session.completed", { payment_status: "paid" })).toBe("paid");
    expect(sentMail().map((m) => m.to)).toEqual([SUPPORT_EMAIL]);
  });

  it("records a paid case with no time held as a slot-less booking", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });

    await apply("checkout.session.completed", { payment_status: "paid" });
    expect(db.rows("requestee_slot_bookings")).toMatchObject([{ case_id: CASE_ID, paid_at: "2026-11-19T12:00:00.000Z" }]);
  });

  it("records a deposit against the booking without marking the case paid", async () => {
    db.reset({
      invoice_payments: [payment({ amount_cents: 45000, payment_type: "deposit" })],
      requestee_slot_bookings: [{ case_id: CASE_ID, slot_id: "slot-1", held_since: "x", paid_at: null }],
    });

    expect(
      await apply("checkout.session.completed", {
        payment_status: "paid",
        amount_total: 45000,
        payment_intent: "pi_1",
        metadata: { case_id: CASE_ID, payment_type: "deposit" },
      })
    ).toBe("deposit paid");
    expect(db.rows("requestee_slot_bookings")[0]).toMatchObject({
      deposit_paid_at: "2026-11-19T12:00:00.000Z",
      deposit_paid_by: null,
      deposit_livemode: false,
      paid_at: null,
    });
    expect(db.rows("invoice_payments")[0]).toMatchObject({ status: "succeeded", amount_cents: 45000 });
    const mail = (mocks.sendEmail.mock.calls[0] as unknown as [{ subject: string; html: string }])[0];
    expect(mail.subject).toContain("Deposit paid: $450.00");
    expect(mail.html).toContain("a <strong>$450.00</strong> deposit");
    expect(mail.html).toContain("The remaining balance is due on the day of the focus group");
  });

  it("records a deposit for a case with no booking yet", async () => {
    db.reset({ invoice_payments: [payment({ amount_cents: 45000, payment_type: "deposit" })], requestee_slot_bookings: [] });

    expect(
      await apply("checkout.session.completed", {
        payment_status: "paid",
        amount_total: 45000,
        metadata: { case_id: CASE_ID, payment_type: "deposit" },
      })
    ).toBe("deposit paid");
    expect(db.rows("requestee_slot_bookings")).toMatchObject([
      { case_id: CASE_ID, deposit_paid_at: "2026-11-19T12:00:00.000Z", deposit_livemode: false },
    ]);
    expect(db.rows("requestee_slot_bookings")[0].paid_at ?? null).toBeNull();
  });

  it("holds a deposit that isn't 30% of the invoice as it stands for review", async () => {
    db.reset({
      invoice_payments: [payment({ amount_cents: 40000, payment_type: "deposit" })],
      requestee_slot_bookings: [{ case_id: CASE_ID, slot_id: "slot-1", held_since: "x", paid_at: null }],
    });

    expect(
      await apply("checkout.session.completed", {
        payment_status: "paid",
        amount_total: 40000,
        metadata: { case_id: CASE_ID, payment_type: "deposit" },
      })
    ).toBe("review (amount)");
    expect(db.rows("invoice_payments")[0]).toMatchObject({ status: "review" });
    expect(db.rows("requestee_slot_bookings")[0].deposit_paid_at ?? null).toBeNull();
    expect(db.rows("requestee_slot_bookings")[0].paid_at).toBeNull();
  });

  it("finishes a retried deposit whose marker its first delivery wrote before dying", async () => {
    db.reset({
      invoice_payments: [payment({ amount_cents: 45000, payment_type: "deposit" })],
      requestee_slot_bookings: [
        {
          case_id: CASE_ID,
          slot_id: "slot-1",
          held_since: "x",
          paid_at: null,
          deposit_paid_at: "2026-11-19T12:00:00.000Z",
          deposit_paid_by: null,
        },
      ],
    });
    // The marker reads as a check deposit to the invoice, which has no payment row yet.
    mocks.syncInvoice.mockResolvedValue(invoiceData({ paymentPlan: "deposit", paidCents: 45000, depositPaid: true }));

    expect(
      await apply("checkout.session.completed", {
        payment_status: "paid",
        amount_total: 45000,
        payment_intent: "pi_1",
        metadata: { case_id: CASE_ID, payment_type: "deposit" },
      })
    ).toBe("deposit paid");
    expect(db.rows("invoice_payments")[0]).toMatchObject({ status: "succeeded", amount_cents: 45000 });
    expect(db.rows("requestee_slot_bookings")[0]).toMatchObject({
      deposit_paid_at: "2026-11-19T12:00:00.000Z",
      deposit_paid_by: null,
    });
  });

it("sends an online deposit for review when a check deposit is already recorded", async () => {
    db.reset({
      invoice_payments: [payment({ amount_cents: 45000, payment_type: "deposit" })],
      requestee_slot_bookings: [
        {
          case_id: CASE_ID,
          slot_id: "slot-1",
          held_since: "x",
          paid_at: null,
          deposit_paid_at: "2026-11-19T12:00:00.000Z",
          deposit_paid_by: "admin-1",
        },
      ],
    });
    mocks.syncInvoice.mockResolvedValue(invoiceData({ paymentPlan: "deposit", paidCents: 45000, depositPaid: true }));

    expect(
      await apply("checkout.session.completed", {
        payment_status: "paid",
        amount_total: 45000,
        metadata: { case_id: CASE_ID, payment_type: "deposit" },
      })
    ).toBe("review (deposit_already_paid)");
    expect(db.rows("invoice_payments")[0]).toMatchObject({ status: "review" });
  });

it("sends a second deposit for review when the deposit was already recorded", async () => {
    db.reset({
      invoice_payments: [payment({ amount_cents: 45000, payment_type: "deposit" })],
      requestee_slot_bookings: [
        { case_id: CASE_ID, slot_id: "slot-1", held_since: "x", paid_at: null, deposit_paid_at: "2026-11-01T12:00:00.000Z" },
      ],
    });
    // The invoice's own paid figure carries the check deposit, which has no row.
    mocks.syncInvoice.mockResolvedValue(invoiceData({ paymentPlan: "deposit", paidCents: 45000, depositPaid: true }));

    expect(
      await apply("checkout.session.completed", {
        payment_status: "paid",
        amount_total: 45000,
        metadata: { case_id: CASE_ID, payment_type: "deposit" },
      })
    ).toBe("review (deposit_already_paid)");
    expect(db.rows("invoice_payments")[0]).toMatchObject({ status: "review" });
    expect(db.rows("requestee_slot_bookings")[0]).toMatchObject({ deposit_paid_at: "2026-11-01T12:00:00.000Z" });
    const mail = (mocks.sendEmail.mock.calls[0] as unknown as [{ subject: string; html: string }])[0];
    expect(mail.html).toContain("looks like a second deposit");
  });

  it("marks the case paid when the balance completes it, counting a check deposit", async () => {
    db.reset({
      invoice_payments: [payment({ amount_cents: 105000, payment_type: "balance" })],
      requestee_slot_bookings: [
        { case_id: CASE_ID, slot_id: "slot-1", held_since: "x", paid_at: null, deposit_paid_at: "2026-11-01T12:00:00.000Z" },
      ],
    });
    mocks.syncInvoice.mockResolvedValue(invoiceData({ paymentPlan: "deposit", paidCents: 45000, depositPaid: true }));

    expect(
      await apply("checkout.session.completed", {
        payment_status: "paid",
        amount_total: 105000,
        metadata: { case_id: CASE_ID, payment_type: "balance" },
      })
    ).toBe("paid");
    expect(db.rows("requestee_slot_bookings")[0]).toMatchObject({ paid_at: "2026-11-19T12:00:00.000Z" });
    expect(db.rows("invoice_payments")[0]).toMatchObject({ status: "succeeded" });
  });

  it("waits for a bank payment to clear before marking paid", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });

    expect(await apply("checkout.session.completed", { payment_status: "unpaid" })).toBe("processing");
    expect(db.rows("requestee_slot_bookings")).toEqual([]);

    expect(await apply("checkout.session.async_payment_succeeded", { payment_status: "paid" })).toBe("paid");
    expect(db.rows("requestee_slot_bookings")).toHaveLength(1);
  });

  it("records a bounced bank payment and leaves the case unpaid", async () => {
    db.reset({ invoice_payments: [payment({ status: "processing" })], requestee_slot_bookings: [] });

    expect(await apply("checkout.session.async_payment_failed")).toBe("failed");
    expect(db.rows("invoice_payments")[0].status).toBe("failed");
    expect(db.rows("requestee_slot_bookings")).toEqual([]);
  });

  it("is safe to replay, and ignores sessions that aren't ours", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });
    await apply("checkout.session.completed", { payment_status: "paid" });
    mocks.sendEmail.mockClear();

    expect(await apply("checkout.session.completed", { payment_status: "paid" })).toBe("already paid");
    expect(await apply("checkout.session.expired")).toBe("no change (succeeded)");
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(db.rows("requestee_slot_bookings")).toHaveLength(1);

    expect(await apply("checkout.session.completed", { id: "cs_someone_else", payment_status: "paid" })).toBe("unknown session");
  });

  it("records what the firm paid with, and tells info@", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });

    await apply("checkout.session.completed", { payment_status: "paid", payment_intent: "pi_1" });
    expect(mocks.stripe.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1", { expand: ["latest_charge"] });
    expect(db.rows("invoice_payments")[0]).toMatchObject({ method_type: "card", method_brand: "visa", method_last4: "4242" });
    const mail = (mocks.sendEmail.mock.calls[0] as unknown as [{ html: string }])[0];
    expect(mail.html).toContain("Paid with Visa ending in 4242");
  });

  it("records the bank and account's last 4 as soon as a bank payment starts", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });
    mocks.stripe.paymentIntents.retrieve.mockResolvedValue(
      charged({ type: "us_bank_account", us_bank_account: { bank_name: "STRIPE TEST BANK", last4: "6789" } })
    );

    await apply("checkout.session.completed", { payment_status: "unpaid", payment_intent: "pi_1" });
    expect(db.rows("invoice_payments")[0]).toMatchObject({
      status: "processing",
      method_type: "us_bank_account",
      method_brand: "STRIPE TEST BANK",
      method_last4: "6789",
    });
  });

  it("still marks the case paid when Stripe can't say what it was paid with", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });
    mocks.stripe.paymentIntents.retrieve.mockRejectedValue(new Error("Stripe is down"));

    expect(await apply("checkout.session.completed", { payment_status: "paid", payment_intent: "pi_1" })).toBe("paid");
    expect(db.rows("invoice_payments")[0]).toMatchObject({ status: "succeeded", method_type: null });
    expect(db.rows("requestee_slot_bookings")).toHaveLength(1);
  });

  it("keeps only a last 4 that is 4 digits", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });
    mocks.stripe.paymentIntents.retrieve.mockResolvedValue(charged({ type: "card", card: { brand: "visa", last4: "42424242" } }));

    await apply("checkout.session.completed", { payment_status: "paid", payment_intent: "pi_1" });
    expect(db.rows("invoice_payments")[0]).toMatchObject({ method_brand: "visa", method_last4: null });
  });

  it("holds a payment that no longer matches the invoice for review, and leaves the case unpaid", async () => {
    // Checkout opened at a discount; the discount was removed before paying.
    db.reset({ invoice_payments: [payment({ amount_cents: 120000 })], requestee_slot_bookings: [] });

    expect(await apply("checkout.session.completed", { payment_status: "paid", amount_total: 120000 })).toBe(
      "review (amount)"
    );
    expect(db.rows("invoice_payments")[0]).toMatchObject({ status: "review", amount_cents: 120000, succeeded_at: null });
    expect(db.rows("requestee_slot_bookings")).toEqual([]);
    const mail = (mocks.sendEmail.mock.calls[0] as unknown as [{ subject: string; html: string }])[0];
    expect(mail.subject).toContain("Check this payment");
    expect(mail.html).toContain("not</strong> been marked paid");
    expect(mail.html).toContain("$1,500.00");
  });

  it("holds a bank payment for review when the case changed while it cleared", async () => {
    db.reset({ invoice_payments: [payment({ status: "processing" })], requestee_slot_bookings: [] });
    mocks.syncInvoice.mockResolvedValue(invoiceData({ totalCents: 190000 }));

    expect(await apply("checkout.session.async_payment_succeeded", { payment_status: "paid" })).toBe("review (amount)");
    expect(db.rows("requestee_slot_bookings")).toEqual([]);
  });

  it("holds a second payment for an invoice already paid by hand", async () => {
    db.reset({
      invoice_payments: [payment()],
      requestee_slot_bookings: [{ case_id: CASE_ID, paid_at: "2026-11-18T09:00:00.000Z", paid_by: "admin-1" }],
    });
    mocks.syncInvoice.mockResolvedValue(invoiceData({ status: "paid", paidAt: "2026-11-18T09:00:00.000Z" }));

    expect(await apply("checkout.session.completed", { payment_status: "paid" })).toBe("review (already_paid)");
    expect(db.rows("requestee_slot_bookings")[0]).toMatchObject({ paid_by: "admin-1" });
  });

  it("holds a payment on a void invoice for review", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });
    mocks.syncInvoice.mockResolvedValue(invoiceData({ status: "void" }));
    expect(await apply("checkout.session.completed", { payment_status: "paid" })).toBe("review (void)");
  });

  it("ignores a sandbox event while running live, and a live one while in the sandbox", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });

    mocks.live.current = true;
    expect(await apply("checkout.session.completed", { payment_status: "paid" })).toBe("ignored (test/live mismatch)");
    mocks.live.current = false;
    const live = { ...event("checkout.session.completed", { payment_status: "paid" }), livemode: true };
    const { applyCheckoutEvent } = await import("@/lib/invoicePaymentData");
    expect(await applyCheckoutEvent(live as never)).toBe("ignored (test/live mismatch)");

    expect(db.rows("invoice_payments")[0].status).toBe("open");
    expect(db.rows("requestee_slot_bookings")).toEqual([]);
  });

  it("ignores an event whose mode doesn't match the payment's own", async () => {
    db.reset({ invoice_payments: [payment({ livemode: true })], requestee_slot_bookings: [] });
    expect(await apply("checkout.session.completed", { payment_status: "paid" })).toBe("ignored (test/live mismatch)");
    expect(db.rows("requestee_slot_bookings")).toEqual([]);
  });

  it("ignores another Stripe mode's money when settling this payment", async () => {
    // A live deployment: the case was paid by a sandbox deposit, which is not
    // money received on the live invoice, so the live deposit still pays it.
    mocks.live.current = true;
    db.reset({
      invoice_payments: [
        payment({ amount_cents: 45000, payment_type: "deposit", livemode: true }),
        payment({ id: "pay-test", stripe_checkout_session_id: "cs_test", amount_cents: 45000, payment_type: "deposit", livemode: false, status: "succeeded" }),
      ],
      requestee_slot_bookings: [],
    });
    mocks.syncInvoice.mockResolvedValue(invoiceData({ paymentPlan: "deposit" }));
    const liveEvent = { ...event("checkout.session.completed", { payment_status: "paid", amount_total: 45000 }), livemode: true };
    const { applyCheckoutEvent } = await import("@/lib/invoicePaymentData");

    expect(await applyCheckoutEvent(liveEvent as never)).toBe("deposit paid");
    expect(db.rows("invoice_payments").find((p) => p.id === "pay-1")).toMatchObject({ status: "succeeded" });
    expect(db.rows("invoice_payments").find((p) => p.id === "pay-test")).toMatchObject({ status: "succeeded" });
  });

  it("closes the case's other open payment pages once it's paid", async () => {
    db.reset({
      invoice_payments: [payment(), payment({ id: "pay-2", stripe_checkout_session_id: "cs_tab2", status: "expired" })],
      requestee_slot_bookings: [],
    });
    // The database keeps it to one open page per case; this one is from before that rule.
    db.rows("invoice_payments")[1].status = "open";
    mocks.stripe.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_tab2", status: "open" });

    expect(await apply("checkout.session.completed", { payment_status: "paid" })).toBe("paid");
    expect(mocks.stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_tab2");
    expect(db.rows("invoice_payments").find((p) => p.id === "pay-2")?.status).toBe("expired");
  });
});

describe("dashboard payment rows", () => {
  it("only reports payments made in this deployment's Stripe mode", async () => {
    mocks.live.current = true;
    db.reset({
      invoice_payments: [
        payment({ id: "pay-live", status: "succeeded", livemode: true }),
        payment({ id: "pay-test", stripe_checkout_session_id: "cs_test", status: "succeeded", livemode: false }),
        payment({ id: "pay-processing", stripe_checkout_session_id: "cs_processing", status: "processing", livemode: false }),
      ],
    });
    const { getInvoicePaymentsForCases, getPaymentsUnderway } = await import("@/lib/invoicePaymentData");

    const rows = await getInvoicePaymentsForCases([CASE_ID]);
    expect(rows.get(CASE_ID)).toHaveLength(1);
    expect(rows.get(CASE_ID)?.[0]).toMatchObject({ status: "succeeded", payment_type: "full" });
    expect(await getPaymentsUnderway([CASE_ID])).toEqual(new Map());
  });
});

describe("closeOpenPayments", () => {
  async function close() {
    const { closeOpenPayments } = await import("@/lib/invoicePaymentData");
    return closeOpenPayments(CASE_ID);
  }

  it("expires a payment page left open, so it can't be paid at the old amount", async () => {
    db.reset({ invoice_payments: [payment()] });
    mocks.stripe.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_old", status: "open" });

    expect(await close()).toBe("clear");
    expect(mocks.stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_old");
    expect(db.rows("invoice_payments")[0].status).toBe("expired");
  });

  it("says money is on its way: a bank payment clearing, or a page paid but not yet recorded", async () => {
    db.reset({ invoice_payments: [payment({ status: "processing" })] });
    expect(await close()).toBe("in_flight");

    db.reset({ invoice_payments: [payment()] });
    mocks.stripe.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_old", status: "complete" });
    expect(await close()).toBe("in_flight");
    expect(db.rows("invoice_payments")[0].status).toBe("open");
  });

  it("catches a firm finishing payment just as the page is closed", async () => {
    db.reset({ invoice_payments: [payment()] });
    mocks.stripe.checkout.sessions.retrieve
      .mockResolvedValueOnce({ id: "cs_old", status: "open" })
      .mockResolvedValueOnce({ id: "cs_old", status: "complete" });
    mocks.stripe.checkout.sessions.expire.mockRejectedValueOnce(new Error("session is not open"));
    expect(await close()).toBe("in_flight");
  });

  it("leaves the other Stripe mode's open rows alone: this key can't retrieve them", async () => {
    mocks.live.current = true;
    db.reset({ invoice_payments: [payment({ livemode: false })] });

    expect(await close()).toBe("clear");
    expect(mocks.stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
    expect(db.rows("invoice_payments")[0].status).toBe("open");

    // The same row in this deployment's mode is still retrieved and expired.
    db.reset({ invoice_payments: [payment({ livemode: true })] });
    mocks.stripe.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_old", status: "open" });
    expect(await close()).toBe("clear");
    expect(mocks.stripe.checkout.sessions.retrieve).toHaveBeenCalledWith("cs_old");
    expect(mocks.stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_old");
    expect(db.rows("invoice_payments")[0].status).toBe("expired");
  });

  it("isn't blocked by a bank payment processing in the other Stripe mode", async () => {
    db.reset({ invoice_payments: [payment({ livemode: true, status: "processing" })] });
    mocks.live.current = false;

    expect(await close()).toBe("clear");
    expect(mocks.stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
  });
});

describe("the webhook route", () => {
  async function post(signature: string | null) {
    process.env.STRIPE_SECRET_KEY = "rk_test_x";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_x";
    const { POST } = await import("@/app/api/stripe/webhook/route");
    const headers = new Headers(signature ? { "stripe-signature": signature } : {});
    return POST(new Request("https://app.example.com/api/stripe/webhook", { method: "POST", body: "{}", headers }) as never);
  }

  it("refuses a request with no signature or a bad one", async () => {
    expect((await post(null)).status).toBe(400);

    mocks.stripe.webhooks.constructEvent.mockImplementation(() => {
      throw new Error("No signatures found matching the expected signature");
    });
    expect((await post("t=1,v1=bad")).status).toBe(400);
  });

  it("applies a verified event", async () => {
    db.reset({ invoice_payments: [payment()], requestee_slot_bookings: [] });
    mocks.stripe.webhooks.constructEvent.mockReturnValue(event("checkout.session.completed", { payment_status: "paid" }));

    expect((await post("t=1,v1=good")).status).toBe(200);
    expect(db.rows("invoice_payments")[0].status).toBe("succeeded");
  });
});
