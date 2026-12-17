import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import CasePaymentPrompt, { CasePaymentBadge } from "@/components/CasePaymentPrompt";

/* ---------------------------------------------------------------------------
   The payment box under a case on the firm's dashboard: nothing before the
   case is scheduled, then its due date and a way to pay, and no Pay once the
   money is paid or on its way.
--------------------------------------------------------------------------- */

const CASE_ID = "0c000000-0000-4000-8000-000000000001";
// Thu Nov 26, 11:59 PM CST.
const DUE = new Date("2026-11-27T05:59:00.000Z");
const BEFORE = Date.parse("2026-11-26T15:00:00.000Z");
const AFTER = Date.parse("2026-11-27T12:00:00.000Z");

const render = (over: Partial<Parameters<typeof CasePaymentPrompt>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(CasePaymentPrompt, {
      caseId: CASE_ID,
      dueAt: DUE,
      paid: false,
      underway: null,
      payOnline: true,
      nowMs: BEFORE,
      ...over,
    })
  );

describe("CasePaymentPrompt", () => {
  it("shows nothing before the case is scheduled", () => {
    expect(render({ dueAt: null })).toBe("");
  });

  it("asks for payment by the end of the day, with a Pay button to the invoice", () => {
    const html = render();
    expect(html).toContain("Payment is due by Thu, Nov 26, 11:59 PM CT.");
    expect(html).toContain("Pay invoice");
    expect(html).toContain(`href="/invoice/${CASE_ID}"`);
  });

  it("says it was due once the day is over", () => {
    expect(render({ nowMs: AFTER })).toContain("Payment was due Thu, Nov 26, 11:59 PM CT.");
  });

  it("links to the invoice, not Pay, while online payment is off", () => {
    const html = render({ payOnline: false });
    expect(html).toContain("View invoice");
    expect(html).not.toContain("Pay invoice");
  });

  it("doesn't ask again once a bank payment is on its way, or a payment is being checked", () => {
    expect(render({ underway: "processing" })).toContain("bank payment is on its way");
    expect(render({ underway: "review" })).toContain("checking it against the invoice");
    expect(render({ underway: "processing" })).not.toContain("Pay invoice");
  });

  it("says paid once paid, scheduled or not", () => {
    expect(render({ paid: true, dueAt: null })).toContain("Invoice paid");
    expect(render({ paid: true })).not.toContain("Pay invoice");
  });

  it("asks for the 30% deposit as soon as the case is approved, before it has a date", () => {
    const html = render({ dueAt: null, paymentPlan: "deposit", approved: true, depositCents: 45000 });
    expect(html).toContain("Your 30% deposit of $450.00 is due now.");
    expect(html).toContain("Pay deposit (30%)");
  });

  it("says the deposit was received until the balance is due", () => {
    const html = render({ dueAt: null, paymentPlan: "deposit", approved: true, depositPaid: true });
    expect(html).toContain("Deposit received");
    expect(html).toContain("remaining balance is due on the day of your focus group");
    expect(html).not.toContain("Pay invoice");
    expect(html).not.toContain("Pay deposit");
  });

  it("asks for the balance on the focus-group day once the deposit is in", () => {
    expect(render({ paymentPlan: "deposit", approved: true, depositPaid: true })).toContain(
      "Payment is due by Thu, Nov 26, 11:59 PM CT."
    );
    expect(render({ paymentPlan: "deposit", approved: true, depositPaid: true, nowMs: AFTER })).toContain(
      "Payment was due Thu, Nov 26, 11:59 PM CT."
    );
  });

  it("asks for nothing on a rejected case, even with a deposit in", () => {
    const rejected = { rejected: true, paymentPlan: "deposit", approved: true, depositPaid: true } as const;
    expect(render(rejected)).toBe("");
    expect(render({ ...rejected, dueAt: null })).toBe("");
    expect(render({ ...rejected, paid: true })).toContain("Invoice paid");
  });

  it("asks for the whole invoice once approved on the pay-in-full plan", () => {
    const html = render({ dueAt: null, paymentPlan: "full", approved: true });
    expect(html).toContain("Your invoice is due now.");
    expect(html).toContain("Pay in full");
    expect(render({ dueAt: null, paymentPlan: "full", approved: false })).toBe("");
  });

  it("asks for nothing on the 30/70 plan until approved", () => {
    expect(render({ dueAt: null, paymentPlan: "deposit", approved: false })).toBe("");
    expect(render({ dueAt: DUE, paymentPlan: "deposit", approved: false })).toBe("");
  });
});

describe("CasePaymentBadge, beside the case's name", () => {
  const badge = (over: Partial<Parameters<typeof CasePaymentBadge>[0]> = {}) =>
    renderToStaticMarkup(createElement(CasePaymentBadge, { dueAt: DUE, paid: false, underway: null, nowMs: BEFORE, ...over }));

  it("says when the invoice is due, then that it's overdue", () => {
    expect(badge()).toContain("Invoice due Nov 26");
    expect(badge({ nowMs: AFTER })).toContain("Invoice overdue");
  });

  it("says paid, or that a payment is underway", () => {
    expect(badge({ paid: true })).toContain("Invoice paid");
    expect(badge({ underway: "processing" })).toContain("Payment processing");
    expect(badge({ underway: "review" })).toContain("Payment received");
  });

  it("shows nothing before the case is scheduled", () => {
    expect(badge({ dueAt: null })).toBe("");
  });

  it("shows the deposit due once approved, with its amount", () => {
    expect(badge({ dueAt: null, paymentPlan: "deposit", approved: true, depositCents: 45000 })).toContain(
      "Deposit due $450.00"
    );
    expect(badge({ dueAt: null, paymentPlan: "deposit", approved: true })).toContain("Deposit due");
  });

  it("shows the deposit received once it is, even with no date yet", () => {
    expect(badge({ dueAt: null, paymentPlan: "deposit", approved: true, depositPaid: true })).toContain(
      "Deposit paid"
    );
  });

  it("shows the pay-in-full plan due once approved, then overdue after the focus-group day", () => {
    expect(badge({ dueAt: null, paymentPlan: "full", approved: true })).toContain("Invoice due");
    expect(badge({ paymentPlan: "full", approved: true })).toContain("Invoice due");
    expect(badge({ paymentPlan: "full", approved: true, nowMs: AFTER })).toContain("Invoice overdue");
  });

  it("keeps old cases on the focus-group-day schedule", () => {
    expect(badge()).toContain("Invoice due Nov 26");
    expect(badge({ paymentPlan: "scheduled", approved: true })).toContain("Invoice due Nov 26");
    expect(badge({ paymentPlan: "scheduled", approved: true, nowMs: AFTER })).toContain("Invoice overdue");
  });
});
