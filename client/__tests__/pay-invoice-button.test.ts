import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

vi.mock("@/lib/actions/requesteeInvoicePayment", () => ({ startInvoicePayment: vi.fn() }));

import PayInvoiceButton from "@/components/PayInvoiceButton";

/* ---------------------------------------------------------------------------
   Each Pay button says which part of the invoice it pays, so a firm on the
   30/70 plan can tell the deposit from paying in full.
--------------------------------------------------------------------------- */

const render = (kind: "deposit" | "balance" | "full", amountLabel: string) =>
  renderToStaticMarkup(createElement(PayInvoiceButton, { caseId: "c1", amountLabel, kind }));

describe("PayInvoiceButton", () => {
  it("names the deposit as 30%", () => {
    expect(render("deposit", "$255.00")).toContain("Pay deposit (30%) — $255.00");
  });

  it("names paying the whole invoice as in full", () => {
    expect(render("full", "$850.00")).toContain("Pay in full — $850.00");
  });

  it("names the balance after a deposit", () => {
    expect(render("balance", "$595.00")).toContain("Pay balance — $595.00");
  });

  it("uses a custom label for a reopened paid invoice", () => {
    const html = renderToStaticMarkup(
      createElement(PayInvoiceButton, {
        caseId: "c1",
        amountLabel: "$300.00",
        kind: "full",
        label: "Pay remaining balance",
      })
    );
    expect(html).toContain("Pay remaining balance — $300.00");
  });
});
