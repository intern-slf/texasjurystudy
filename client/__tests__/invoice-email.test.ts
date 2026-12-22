import { describe, it, expect, vi, beforeEach } from "vitest";
import { inflateSync } from "node:zlib";
import { invoiceContent, invoiceView, type InvoiceRecord } from "@/lib/invoice";

/* ---------------------------------------------------------------------------
   An admin emailing a case's invoice to its firm (lib/actions/adminInvoice.ts),
   and what the email says (lib/invoiceEmail.ts). syncInvoice is tested in
   invoice.test.ts, and who may open the page in invoice-page.test.ts.
--------------------------------------------------------------------------- */

const ct = (date: string, time: string) => new Date(`${date}T${time}:00-05:00`).toISOString();

const CASE_ID = "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b";
const slot = { starts_at: ct("2026-10-29", "09:00"), ends_at: ct("2026-10-29", "12:00") };
const heldSince = ct("2026-10-21", "15:00");

function data({
  title = "Smith v. Jones",
  email = "jane@firm.com" as string | null,
  paidAt = null as string | null,
  voidedAt = null as string | null,
  paymentPlan = "scheduled" as "deposit" | "full" | "scheduled",
  approved = true,
  depositPaidAt = null as string | null,
  payments = [] as NonNullable<Parameters<typeof invoiceView>[0]["payments"]>,
  withSlot = true,
} = {}) {
  const content = invoiceContent({
    theCase: {
      id: CASE_ID,
      title,
      filters: null,
      hours_requested: 2,
      delivery_mode: "online",
      admin_status: "approved",
      deleted_at: null,
      approved_at: null,
    },
    slot,
    sessionTime: null,
    firm: { name: "Jane Doe", email },
  });
  const record: InvoiceRecord = {
    id: "inv-1",
    invoice_number: "INV-2026-0007",
    case_id: CASE_ID,
    issued_at: heldSince,
    revised_at: null,
    voided_at: voidedAt,
    ...content,
  };
  return {
    invoice: invoiceView({
      record,
      booking: { held_since: heldSince, paid_at: paidAt, deposit_paid_at: depositPaidAt },
      slot: withSlot ? slot : null,
      sessionTime: null,
      nowMs: Date.parse(ct("2026-10-22", "09:00")),
      paymentPlan,
      approved,
      payments,
    }),
    ownerIds: ["firm-1"],
  };
}

const mocks = vi.hoisted(() => ({
  isAdmin: { current: true },
  payOnline: { current: false },
  syncInvoice: vi.fn(),
  payments: vi.fn(),
  sendEmail: vi.fn<
    (opts: {
      to: string;
      subject: string;
      html: string;
      attachments?: Array<{ filename: string; contentType: string; contentBase64: string }>;
    }) => Promise<unknown>
  >(),
}));

vi.mock("@/lib/requireAdmin", () => ({
  requireAdmin: async () => {
    if (!mocks.isAdmin.current) throw new Error("Not authorized");
    return "admin-1";
  },
}));
vi.mock("@/lib/invoiceData", () => ({ syncInvoice: mocks.syncInvoice }));
vi.mock("@/lib/invoicePaymentData", () => ({ getInvoicePayments: mocks.payments }));
vi.mock("@/lib/stripe", () => ({
  onlinePaymentEnabled: () => mocks.payOnline.current,
  stripeKeyIsLive: () => false,
  deploymentIsLive: () => false,
}));
vi.mock("@/lib/mail", async () => ({
  ...(await vi.importActual<typeof import("@/lib/mail")>("@/lib/mail")),
  sendEmail: mocks.sendEmail,
}));

const { emailInvoice } = await import("@/lib/actions/adminInvoice");

describe("emailInvoice", () => {
  beforeEach(() => {
    mocks.isAdmin.current = true;
    mocks.payOnline.current = false;
    mocks.syncInvoice.mockReset();
    mocks.syncInvoice.mockResolvedValue(data());
    mocks.sendEmail.mockReset();
    mocks.sendEmail.mockResolvedValue({ id: "m-1", threadId: "t-1", attachments: 1 });
    mocks.payments.mockReset();
    mocks.payments.mockResolvedValue([]);
  });

  it("sends staff's subject and message, to the address they chose", async () => {
    expect(
      await emailInvoice(CASE_ID, {
        to: "billing@firm.com",
        subject: "Updated invoice",
        note: "Your session ran <20> minutes over.\nThank you",
      })
    ).toEqual({ ok: true, sentTo: "billing@firm.com" });
    const { to, subject, html } = mocks.sendEmail.mock.calls[0][0];
    expect(to).toBe("billing@firm.com");
    expect(subject).toBe("Updated invoice");
    expect(html).toContain("Your session ran &lt;20&gt; minutes over.<br />Thank you");
    expect(html).not.toContain("You are copied");
  });

  it("sends each person copied their own copy, naming who it went to", async () => {
    expect(await emailInvoice(CASE_ID, { cc: ["Partner@firm.com", "partner@firm.com", "jane@firm.com"] })).toEqual({
      ok: true,
      sentTo: "jane@firm.com",
    });
    expect(mocks.sendEmail.mock.calls.map(([m]) => m.to)).toEqual(["jane@firm.com", "partner@firm.com"]);
    expect(mocks.sendEmail.mock.calls[1][0].html).toContain("You are copied on this email, which was sent to jane@firm.com");
    expect(mocks.sendEmail.mock.calls[1][0].attachments).toHaveLength(1);
  });

  it("says so when a copy fails after the firm's email went", async () => {
    mocks.sendEmail.mockResolvedValueOnce({ id: "m-1", threadId: "t-1", attachments: 1 }).mockRejectedValueOnce(new Error("down"));
    expect(await emailInvoice(CASE_ID, { cc: ["partner@firm.com"] })).toMatchObject({
      ok: true,
      warning: expect.stringContaining("partner@firm.com"),
    });
  });

  it("refuses a bad address, a multi-line subject, or too many copies, and sends nothing", async () => {
    expect(await emailInvoice(CASE_ID, { to: "not an email" })).toMatchObject({ ok: false });
    expect(await emailInvoice(CASE_ID, { cc: ["a@b.com", "nope"] })).toMatchObject({ ok: false });
    expect(await emailInvoice(CASE_ID, { subject: "Hi\r\nBcc: x@y.com" })).toMatchObject({ ok: false });
    expect(await emailInvoice(CASE_ID, { cc: ["a@b.co", "b@b.co", "c@b.co", "d@b.co", "e@b.co", "f@b.co"] })).toMatchObject({ ok: false });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("emails the invoice to the address it's billed to, with the PDF attached", async () => {
    expect(await emailInvoice(CASE_ID)).toEqual({ ok: true, sentTo: "jane@firm.com" });
    expect(mocks.syncInvoice).toHaveBeenCalledWith(CASE_ID);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const { to, subject, html } = mocks.sendEmail.mock.calls[0][0];
    expect(to).toBe("jane@firm.com");
    expect(subject).toBe("Invoice INV-2026-0007: Smith v. Jones | Texas Jury Study");
    expect(html).toContain("INV-2026-0007");
    expect(html).toContain("$1,700.00");
    expect(html).toContain("Balance due");
    expect(html).toContain("Unpaid");
    expect(html).toContain(`/invoice/${CASE_ID}`);
    expect(html).toContain("A PDF copy is attached");
    expect(html).toContain("Please make checks payable to:");
    expect(html).toContain("Conroe, TX 77301");

    const { attachments } = mocks.sendEmail.mock.calls[0][0];
    expect(attachments).toHaveLength(1);
    expect(attachments![0].filename).toBe("Invoice INV-2026-0007 - Texas Jury Study.pdf");
    expect(attachments![0].contentType).toBe("application/pdf");
    const pdf = Buffer.from(attachments![0].contentBase64, "base64");
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("warns the admin when the mail service sent it without the PDF", async () => {
    // A mailer deployed before it took attachments doesn't say how many it sent.
    mocks.sendEmail.mockResolvedValue({ id: "m-1", threadId: "t-1" });
    expect(await emailInvoice(CASE_ID)).toEqual({
      ok: true,
      sentTo: "jane@firm.com",
      warning: expect.stringContaining("without the PDF"),
    });
  });

  it("makes a PDF even when the firm typed what the PDF fonts can't print", async () => {
    mocks.syncInvoice.mockResolvedValue(data({ title: "Doe v. Roe 🎉 — 日本" }));
    expect(await emailInvoice(CASE_ID)).toEqual({ ok: true, sentTo: "jane@firm.com" });
  });

  it("turns away anyone who isn't an admin before reading anything", async () => {
    mocks.isAdmin.current = false;
    await expect(emailInvoice(CASE_ID)).rejects.toThrow("Not authorized");
    expect(mocks.syncInvoice).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("refuses a case id that isn't one", async () => {
    expect(await emailInvoice("../etc")).toMatchObject({ ok: false });
    expect(mocks.syncInvoice).not.toHaveBeenCalled();
  });

  it("sends nothing when there's no case, no invoice yet, a void invoice, or no address", async () => {
    mocks.syncInvoice.mockResolvedValueOnce(null);
    expect(await emailInvoice(CASE_ID)).toEqual({ ok: false, error: "That case doesn't exist." });

    mocks.syncInvoice.mockResolvedValueOnce({ invoice: null, ownerIds: ["firm-1"] });
    expect(await emailInvoice(CASE_ID)).toMatchObject({ ok: false, error: expect.stringContaining("no invoice yet") });

    mocks.syncInvoice.mockResolvedValueOnce(data({ voidedAt: heldSince }));
    expect(await emailInvoice(CASE_ID)).toMatchObject({ ok: false, error: expect.stringContaining("void") });

    mocks.syncInvoice.mockResolvedValueOnce(data({ email: null }));
    expect(await emailInvoice(CASE_ID)).toMatchObject({ ok: false, error: expect.stringContaining("no email address") });

    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("tells the admin when the invoice can't be read or the email fails", async () => {
    mocks.syncInvoice.mockRejectedValueOnce(new Error("db down"));
    expect(await emailInvoice(CASE_ID)).toMatchObject({ ok: false, error: expect.stringContaining("Couldn't read") });

    mocks.sendEmail.mockRejectedValueOnce(new Error("mailer down"));
    expect(await emailInvoice(CASE_ID)).toEqual({
      ok: false,
      error: "The email to jane@firm.com failed. Try again in a minute.",
    });
  });

  it("says Total paid on a paid invoice, and escapes what the firm typed", async () => {
    mocks.syncInvoice.mockResolvedValue(data({ title: "<b>Doe</b> & Co", paidAt: ct("2026-10-21", "16:00") }));
    await emailInvoice(CASE_ID);
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).toContain("Total paid");
    expect(html).toContain("paid in full");
    expect(html).not.toContain("checks payable");
    expect(html).not.toContain("<b>Doe</b>");
    expect(html).toContain("&lt;b&gt;Doe&lt;/b&gt; &amp; Co");
  });

  // pdf-lib deflates each page's drawing and writes each line of text in it as hex.
  const pdfHas = (text: string) => {
    const { attachments } = mocks.sendEmail.mock.calls[0][0];
    const pdf = Buffer.from(attachments![0].contentBase64, "base64");
    const hex = `<${Buffer.from(text, "latin1").toString("hex").toUpperCase()}>`;
    const raw = pdf.toString("latin1");
    for (let at = raw.indexOf("stream\n"); at !== -1; at = raw.indexOf("stream\n", at + 1)) {
      const end = raw.indexOf("endstream", at);
      try {
        if (inflateSync(pdf.subarray(at + 7, end)).toString("latin1").includes(hex)) return true;
      } catch {
        // not a deflated stream
      }
    }
    return false;
  };

  it("lists each payment with its receipt on a paid invoice and its PDF", async () => {
    const card = { status: "succeeded", livemode: false, method_type: "card", method_brand: "visa", method_last4: "4242" };
    mocks.syncInvoice.mockResolvedValue(
      data({
        paymentPlan: "deposit",
        paidAt: ct("2026-10-29", "16:00"),
        payments: [
          { ...card, payment_type: "deposit", amount_cents: 51000, succeeded_at: ct("2026-10-21", "16:00") },
          { ...card, payment_type: "balance", amount_cents: 119000, succeeded_at: ct("2026-10-29", "16:00") },
        ],
      })
    );
    expect(await emailInvoice(CASE_ID)).toEqual({ ok: true, sentTo: "jane@firm.com" });
    const { html } = mocks.sendEmail.mock.calls[0][0];
    for (const text of ["-$510.00", "-$1,190.00", "Total paid", "Balance due", "$0.00"]) {
      expect(html).toContain(text);
      expect(pdfHas(text)).toBe(true);
    }
    expect(pdfHas("Oct 21, 2026 · Visa ending in 4242 · Receipt INV-2026-0007-1")).toBe(true);
    expect(pdfHas("Oct 29, 2026 · Visa ending in 4242 · Receipt INV-2026-0007-2")).toBe(true);
    expect(html).toContain(`/invoice/${CASE_ID}/receipt/2`);
  });

  it("still sends a paid invoice when its payments can't be read, without the line", async () => {
    mocks.syncInvoice.mockResolvedValue(data({ paidAt: ct("2026-10-21", "16:00") }));
    mocks.payments.mockRejectedValue(new Error("db down"));
    expect(await emailInvoice(CASE_ID)).toEqual({ ok: true, sentTo: "jane@firm.com" });
    expect(pdfHas("Total paid")).toBe(true);
    expect(pdfHas("Visa ending in 4242")).toBe(false);
  });

  it("doesn't offer online payment when the payments can't be read", async () => {
    // A bank payment may be processing; an empty list would look like none is.
    mocks.payOnline.current = true;
    mocks.syncInvoice.mockResolvedValue(data({ paymentPlan: "deposit" }));
    mocks.payments.mockRejectedValue(new Error("db down"));
    expect(await emailInvoice(CASE_ID)).toEqual({ ok: true, sentTo: "jane@firm.com" });
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).not.toContain("You can pay online");
    expect(html).toContain("View Invoice Online");
    expect(html).not.toContain("View &amp; Pay Online");
    expect(html).toContain("30% deposit due now");
    expect(pdfHas("30% deposit due now")).toBe(true);
  });

  it("reads the payment rows for an unpaid invoice too, to say what's due now", async () => {
    await emailInvoice(CASE_ID);
    expect(mocks.payments).toHaveBeenCalledWith(CASE_ID);
  });

  it("asks for the 30% deposit and lays out the schedule on the 30/70 plan", async () => {
    mocks.payOnline.current = true;
    mocks.syncInvoice.mockResolvedValue(data({ paymentPlan: "deposit" }));
    await emailInvoice(CASE_ID);
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).toContain("Payment schedule");
    expect(html).toContain("30% deposit");
    expect(html).toContain("$510.00");
    expect(html).toContain("70% balance");
    expect(html).toContain("$1,190.00");
    expect(html).toContain("is due now");
    expect(html).toContain("30% deposit due now");
    expect(html).toContain("Balance due $1,700.00");
    expect(html).toContain("You can pay online");
    // The section label is letter-spaced, so check the rows instead.
    expect(pdfHas("30% deposit due now")).toBe(true);
    expect(pdfHas("Balance due $1,700.00")).toBe(true);
    expect(pdfHas("30% deposit (due now)")).toBe(true);
    expect(pdfHas("70% balance (due Thu, Oct 29, 11:59 PM CT)")).toBe(true);
    expect(pdfHas("Total paid")).toBe(true);
  });

  it("says the deposit is due when the case is approved, and offers no online payment yet", async () => {
    mocks.syncInvoice.mockResolvedValue(data({ paymentPlan: "deposit", approved: false }));
    await emailInvoice(CASE_ID);
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).toContain("Once your case is approved");
    expect(html).toContain("30% deposit");
    expect(html).toContain("due when approved");
    expect(html).not.toContain("You can pay online");
    expect(pdfHas("30% deposit (due when approved)")).toBe(true);
  });

  it("says what's left once the deposit is in", async () => {
    mocks.syncInvoice.mockResolvedValue(
      data({
        paymentPlan: "deposit",
        payments: [{ amount_cents: 51000, status: "succeeded", payment_type: "deposit", livemode: false }],
      })
    );
    mocks.payments.mockResolvedValue([{ status: "succeeded", amount_cents: 51000, payment_type: "deposit", livemode: false }]);
    await emailInvoice(CASE_ID);
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).toContain("Your deposit is received");
    expect(html).toContain("Balance due");
    expect(html).toContain("$1,190.00");
    expect(html).toContain("Deposit");
    expect(html).toContain("(received)");
    expect(pdfHas("Deposit (received)")).toBe(true);
    expect(pdfHas("Balance (due Thu, Oct 29, 11:59 PM CT)")).toBe(true);
  });

  it("counts a check deposit an admin recorded on the booking", async () => {
    mocks.syncInvoice.mockResolvedValue(
      data({ paymentPlan: "deposit", depositPaidAt: ct("2026-10-21", "16:00") })
    );
    await emailInvoice(CASE_ID);
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).toContain("Your deposit is received");
    expect(html).toContain("$1,190.00");
  });

  it("leaves the payment schedule off a paid 30/70 invoice", async () => {
    mocks.syncInvoice.mockResolvedValue(
      data({ paymentPlan: "deposit", paidAt: ct("2026-10-21", "16:00") })
    );
    await emailInvoice(CASE_ID);
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).toContain("Total paid");
    expect(html).not.toContain("Payment schedule");
    expect(html).not.toContain("Due now");
    expect(pdfHas("30% deposit (due now)")).toBe(false);
    expect(pdfHas("Received so far")).toBe(false);
  });

  it("asks for the whole invoice on the pay-in-full plan, with no 30/70 schedule", async () => {
    mocks.payOnline.current = true;
    mocks.syncInvoice.mockResolvedValue(data({ paymentPlan: "full" }));
    await emailInvoice(CASE_ID);
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).toContain("Your invoice is ready to pay now");
    expect(html).not.toContain("Payment schedule");
    expect(html).not.toContain("30% deposit");
    expect(html).toContain("$1,700.00");
    expect(html).toContain("You can pay online");
    expect(pdfHas("Payment due now")).toBe(true);
  });

  it("keeps the old one-payment wording for cases billed before installments", async () => {
    await emailInvoice(CASE_ID);
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).not.toContain("Payment schedule");
    expect(html).not.toContain("30% deposit");
    expect(html).toContain("Please pay it by");
    expect(pdfHas("30% deposit")).toBe(false);
  });

  it("offers online payment on a legacy one-payment invoice when nothing is on its way", async () => {
    mocks.payOnline.current = true;
    mocks.syncInvoice.mockResolvedValue(data({ paymentPlan: "scheduled" }));
    await emailInvoice(CASE_ID);
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).toContain("You can pay online");
    expect(html).toContain("View &amp; Pay Online");
  });

  it("doesn't offer online payment on a legacy invoice while a bank payment is processing", async () => {
    // The scheduled branch's own checks don't read the payment rows, so it
    // could say "View & Pay Online" while the server refuses the payment.
    mocks.payOnline.current = true;
    mocks.syncInvoice.mockResolvedValue(data({ paymentPlan: "scheduled" }));
    mocks.payments.mockResolvedValue([
      { status: "processing", amount_cents: 170000, payment_type: "full", livemode: false },
    ]);
    await emailInvoice(CASE_ID);
    const { html } = mocks.sendEmail.mock.calls[0][0];
    expect(html).not.toContain("You can pay online");
    expect(html).toContain("View Invoice Online");
    expect(html).not.toContain("View &amp; Pay Online");
    expect(html).toContain("Please pay it by");
  });
});

describe("billedTimeEmailDraft", () => {
  it("says how far the session ran over and that billing it is discretionary", async () => {
    const { billedTimeEmailDraft } = await import("@/lib/invoiceEmail");
    const { invoice } = data();
    const draft = billedTimeEmailDraft({ invoice, requestedMinutes: 60, billedMinutes: 80 });
    expect(draft.subject).toBe("Updated invoice INV-2026-0007: Smith v. Jones | Texas Jury Study");
    expect(draft.note).toContain("booked for 1 hour and ran 1 hour 20 minutes");
    expect(draft.note).toContain("at our discretion");
    expect(draft.note).toContain("15 minutes or less over");
    expect(draft.note).toContain("ran 20 minutes over");
    expect(draft.note).toContain("$1,700.00");
  });

  it("makes no overrun claim when the session didn't run over", async () => {
    const { billedTimeEmailDraft } = await import("@/lib/invoiceEmail");
    const draft = billedTimeEmailDraft({ invoice: data().invoice, requestedMinutes: 120, billedMinutes: 90 });
    expect(draft.note).not.toContain("discretion");
    expect(draft.note).toContain("bill 1 hour 30 minutes");
  });
});
