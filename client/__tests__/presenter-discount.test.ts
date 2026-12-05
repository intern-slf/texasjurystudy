import { describe, it, expect, afterEach } from "vitest";
import {
  PRESENTER_DISCOUNT_PERCENT,
  presenterDiscountLabel,
} from "@/lib/presenterDiscount";
import {
  presenterDiscountEnabled,
  presenterDiscountFor,
} from "@/lib/presenterDiscountServer";
import { calculateReceiptPrice } from "@/lib/receipt-pricing";
import { invoiceContent, type InvoiceCase } from "@/lib/invoice";
import type { CaseFilters } from "@/lib/filter-utils";

// ---------------------------------------------------------------------------
// The presenter discount (lib/presenterDiscount.ts): a firm whose own attorney
// presents its case gets 25% off, switched off until PRESENTER_DISCOUNT_ENABLED
// is "true". It comes off the subtotal first, then the promo percentage off
// what's left.
// ---------------------------------------------------------------------------

const FILTERS = {
  gender: ["Female"],
  race: ["Asian"],
} as unknown as CaseFilters;

describe("the label", () => {
  it("names the percentage from the constant", () => {
    expect(PRESENTER_DISCOUNT_PERCENT).toBe(25);
    expect(presenterDiscountLabel()).toBe("Presenter discount (25% off)");
  });
});

describe("the switch", () => {
  const original = process.env.PRESENTER_DISCOUNT_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.PRESENTER_DISCOUNT_ENABLED;
    else process.env.PRESENTER_DISCOUNT_ENABLED = original;
  });

  it("is off by default, even for a presenting firm", () => {
    delete process.env.PRESENTER_DISCOUNT_ENABLED;
    expect(presenterDiscountEnabled()).toBe(false);
    expect(presenterDiscountFor({ firm_presents: true })).toBeNull();
  });

  it("is on when PRESENTER_DISCOUNT_ENABLED is \"true\"", () => {
    process.env.PRESENTER_DISCOUNT_ENABLED = "true";
    expect(presenterDiscountEnabled()).toBe(true);
    expect(presenterDiscountFor({ firm_presents: true })).toBe(25);
  });

  it("is null when firm_presents is false", () => {
    process.env.PRESENTER_DISCOUNT_ENABLED = "true";
    expect(presenterDiscountFor({ firm_presents: false })).toBeNull();
    expect(presenterDiscountFor({ firm_presents: null })).toBeNull();
    expect(presenterDiscountFor({})).toBeNull();
  });
});

describe("the receipt", () => {
  it("is unchanged without either discount", () => {
    const breakdown = calculateReceiptPrice(FILTERS, 2, "online");
    expect(breakdown).toMatchObject({
      subtotalCents: 190_000,
      presenterDiscountPercent: null,
      presenterDiscountCents: 0,
      discountPercent: null,
      discountCents: 0,
      totalCostCents: 190_000,
    });
    expect(calculateReceiptPrice(FILTERS, 2, "online", null, null)).toEqual(breakdown);
  });

  it("takes 25% off the subtotal with the presenter discount alone", () => {
    const breakdown = calculateReceiptPrice(FILTERS, 2, "online", null, 25);
    expect(breakdown).toMatchObject({
      subtotalCents: 190_000,
      presenterDiscountPercent: 25,
      presenterDiscountCents: 47_500,
      discountPercent: null,
      discountCents: 0,
      totalCostCents: 142_500,
    });
  });

  it("takes the promo off the whole subtotal with the promo alone", () => {
    const breakdown = calculateReceiptPrice(FILTERS, 2, "online", 10);
    expect(breakdown).toMatchObject({
      presenterDiscountPercent: null,
      presenterDiscountCents: 0,
      discountPercent: 10,
      discountCents: 19_000,
      totalCostCents: 171_000,
    });
  });

  it("compounds: 25% off the subtotal, then 10% off what's left", () => {
    // $1,000 -> $750 -> $675, in cents.
    const presenterOff = Math.round((100_000 * 25) / 100);
    const promoOff = Math.round(((100_000 - presenterOff) * 10) / 100);
    expect(presenterOff).toBe(25_000);
    expect(promoOff).toBe(7_500);
    expect(100_000 - presenterOff - promoOff).toBe(67_500);

    // The same order on a real receipt: $1,900 -> $1,425 -> $1,282.50.
    const breakdown = calculateReceiptPrice(FILTERS, 2, "online", 10, 25);
    expect(breakdown).toMatchObject({
      subtotalCents: 190_000,
      presenterDiscountPercent: 25,
      presenterDiscountCents: 47_500,
      discountPercent: 10,
      discountCents: 14_250,
      totalCostCents: 128_250,
    });
    expect(
      breakdown.presenterDiscountCents + breakdown.discountCents + breakdown.totalCostCents
    ).toBe(breakdown.subtotalCents);
  });

  it("ignores a presenter percentage out of range, like the promo one", () => {
    for (const bad of [0, 100, 150, -5, 12.5]) {
      const breakdown = calculateReceiptPrice(FILTERS, 2, "online", 10, bad);
      expect(breakdown.presenterDiscountPercent).toBeNull();
      expect(breakdown.presenterDiscountCents).toBe(0);
      expect(breakdown.discountCents).toBe(19_000);
      expect(breakdown.totalCostCents).toBe(171_000);
    }
  });
});

describe("the invoice", () => {
  const theCase: InvoiceCase = {
    id: "3f9a12bc-1d2e-4f50-8a6b-7c8d9e0f1a2b",
    title: "Smith v. Jones",
    filters: FILTERS,
    hours_requested: 2,
    delivery_mode: "online",
    admin_status: "approved",
    deleted_at: null,
    approved_at: "2026-10-20T15:00:00.000Z",
    firm_presents: true,
  };
  const firm = { name: "Jane Doe", email: "jane@firm.com" };
  const content = (
    discountPercent: number | null,
    presenterDiscountPercent: number | null
  ) =>
    invoiceContent({
      theCase,
      slot: null,
      sessionTime: null,
      firm,
      discountPercent,
      presenterDiscountPercent,
    });

  it("puts the presenter line after the filters and before the promo line", () => {
    const { lines, total_cents } = content(10, 25);
    expect(lines.map((l) => l.description)).toEqual([
      "Online focus group — Smith v. Jones",
      "Gender filter",
      "Race filter",
      "Presenter discount (25% off)",
      "Discount (10% off)",
    ]);
    expect(lines[3]).toEqual({
      description: "Presenter discount (25% off)",
      details: [],
      quantity: null,
      amountCents: -47_500,
    });
    expect(lines[4]).toEqual({
      description: "Discount (10% off)",
      details: [],
      quantity: null,
      amountCents: -14_250,
    });
    expect(total_cents).toBe(128_250);
    expect(lines.reduce((sum, l) => sum + l.amountCents, 0)).toBe(total_cents);
  });

  it("has only the presenter line when there is no promo", () => {
    const { lines, total_cents } = content(null, 25);
    expect(lines.map((l) => l.description)).toEqual([
      "Online focus group — Smith v. Jones",
      "Gender filter",
      "Race filter",
      "Presenter discount (25% off)",
    ]);
    expect(total_cents).toBe(142_500);
  });

  it("has no presenter line when the discount is null, as before", () => {
    const { lines, total_cents } = content(10, null);
    expect(lines.map((l) => l.description)).toEqual([
      "Online focus group — Smith v. Jones",
      "Gender filter",
      "Race filter",
      "Discount (10% off)",
    ]);
    expect(total_cents).toBe(171_000);
  });
});