import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";

/* ---------------------------------------------------------------------------
   The two emails that now carry the payment schedule: the approval email
   (lib/mail.ts sendApprovalEmail) and the slot-held email
   (lib/slotBookingEmails.ts sendSlotHeldEmail). The real mail.ts runs; only the
   mailer request is intercepted, to read the HTML it would send.
--------------------------------------------------------------------------- */

process.env.MAILER_URL = "http://mailer.test";
process.env.MAILER_SHARED_SECRET = "mailer-test-secret";

vi.mock("@/lib/mailerAuth", () => ({ getMailerAuthToken: async () => null }));

const sent: Array<{ to: string; subject: string; html: string }> = [];
const fetchMock = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
  sent.push(JSON.parse(String(init?.body)));
  return new Response(JSON.stringify({ id: "msg-1", threadId: "thread-1" }), { status: 200 });
});

const slot = { starts_at: "2026-10-29T14:00:00.000Z", ends_at: "2026-10-29T17:00:00.000Z" };
const dueAt = new Date("2026-10-30T04:59:00.000Z");

describe("payment schedule emails", () => {
  let sendApprovalEmail: (typeof import("@/lib/mail"))["sendApprovalEmail"];
  let sendSlotHeldEmail: (typeof import("@/lib/slotBookingEmails"))["sendSlotHeldEmail"];
  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchMock);
    ({ sendApprovalEmail } = await import("@/lib/mail"));
    ({ sendSlotHeldEmail } = await import("@/lib/slotBookingEmails"));
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    sent.length = 0;
    fetchMock.mockClear();
  });

  const html = () => {
    expect(sent).toHaveLength(1);
    return sent[0].html;
  };

  it("tells an approved firm the 30% deposit is due, and the balance on the focus-group day", async () => {
    await sendApprovalEmail("jane@firm.com", "Smith v. Jones", {
      plan: "deposit",
      depositCents: 51000,
      balanceCents: 119000,
      totalCents: 170000,
      payOnline: true,
    });
    const body = html();
    expect(body).toContain("30% deposit due now");
    expect(body).toContain("$510.00");
    expect(body).toContain("Balance due on the day of your focus group");
    expect(body).toContain("$1,190.00");
    expect(body).toContain("pay the full $1,700.00 up front");
  });

  it("points an approved firm at a check for the deposit when online payment is off", async () => {
    await sendApprovalEmail("jane@firm.com", "Smith v. Jones", {
      plan: "deposit",
      depositCents: 51000,
      balanceCents: 119000,
      totalCents: 170000,
      payOnline: false,
    });
    const body = html();
    expect(body).toContain(
      "You can pay the deposit by check — the details are on your invoice — or pay the full $1,700.00 up front if you prefer."
    );
    expect(body).not.toContain("pay the deposit online");
  });

  it("tells an approved firm on the pay-in-full plan that the invoice is due", async () => {
    await sendApprovalEmail("jane@firm.com", "Smith v. Jones", {
      plan: "full",
      depositCents: 51000,
      balanceCents: 119000,
      totalCents: 170000,
      payOnline: true,
    });
    const body = html();
    expect(body).toContain("Your invoice of <strong>$1,700.00</strong> is ready to pay online");
    expect(body).not.toContain("30% deposit");
  });

  it("points an approved pay-in-full firm at a check when online payment is off", async () => {
    await sendApprovalEmail("jane@firm.com", "Smith v. Jones", {
      plan: "full",
      depositCents: 51000,
      balanceCents: 119000,
      totalCents: 170000,
      payOnline: false,
    });
    const body = html();
    expect(body).toContain(
      "Your invoice of <strong>$1,700.00</strong> is ready on your case page; the details for paying by check are on it."
    );
    expect(body).not.toContain("ready to pay online");
  });

  it("says nothing about payment on a legacy one-payment approval", async () => {
    await sendApprovalEmail("jane@firm.com", "Smith v. Jones", {
      plan: "scheduled",
      depositCents: 51000,
      balanceCents: 119000,
      totalCents: 170000,
      payOnline: true,
    });
    const body = html();
    expect(body).not.toContain("30% deposit");
    expect(body).not.toContain("ready to pay online");
  });

  it("asks an approved 30/70 firm for the deposit when it books a time", async () => {
    await sendSlotHeldEmail({
      to: "jane@firm.com",
      caseId: "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b",
      caseTitle: "Smith v. Jones",
      slot,
      dueAt,
      paymentPlan: "deposit",
      approved: true,
      hoursRequested: 2,
    });
    const body = html();
    expect(body).toContain("30% deposit due now; balance due this day");
    expect(body).toContain("Your <strong>30% deposit</strong> is due now that your case is approved");
  });

  it("does not ask for a deposit before the case is approved", async () => {
    await sendSlotHeldEmail({
      to: "jane@firm.com",
      caseId: "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b",
      caseTitle: "Smith v. Jones",
      slot,
      dueAt,
      paymentPlan: "deposit",
      approved: false,
      hoursRequested: 2,
    });
    const body = html();
    expect(body).toContain("30% deposit due once approved");
    expect(body).toContain("Once your case is approved, your <strong>30% deposit</strong> is due");
    expect(body).not.toContain("is due now that your case is approved");
  });

  it("asks only for the balance once the deposit has been received", async () => {
    await sendSlotHeldEmail({
      to: "jane@firm.com",
      caseId: "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b",
      caseTitle: "Smith v. Jones",
      slot,
      dueAt,
      paymentPlan: "deposit",
      approved: true,
      depositPaid: true,
      hoursRequested: 2,
    });
    const body = html();
    expect(body).toContain("Please pay the remaining balance");
    expect(body).not.toContain("30% deposit due now");
  });

  it("says a pay-in-full invoice is due now once the case is approved", async () => {
    await sendSlotHeldEmail({
      to: "jane@firm.com",
      caseId: "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b",
      caseTitle: "Smith v. Jones",
      slot,
      dueAt,
      paymentPlan: "full",
      approved: true,
      hoursRequested: 2,
    });
    const body = html();
    expect(body).toContain("Due now");
    expect(body).toContain("Your invoice is due now that your case is approved.");
    expect(body).not.toContain("end of your focus group's day");
  });

  it("says a pay-in-full invoice is due once the case is approved", async () => {
    await sendSlotHeldEmail({
      to: "jane@firm.com",
      caseId: "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b",
      caseTitle: "Smith v. Jones",
      slot,
      dueAt,
      paymentPlan: "full",
      approved: false,
      hoursRequested: 2,
    });
    const body = html();
    expect(body).toContain("Due once your case is approved");
    expect(body).toContain("Once your case is approved, your invoice is due.");
    expect(body).not.toContain("end of your focus group's day");
  });

  it("keeps the one-payment wording for legacy and pay-in-full cases", async () => {
    await sendSlotHeldEmail({
      to: "jane@firm.com",
      caseId: "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b",
      caseTitle: "Smith v. Jones",
      slot,
      dueAt,
      paymentPlan: "scheduled",
      approved: true,
      hoursRequested: 2,
    });
    const body = html();
    expect(body).toContain("Please pay the invoice");
    expect(body).not.toContain("30% deposit");
  });
});