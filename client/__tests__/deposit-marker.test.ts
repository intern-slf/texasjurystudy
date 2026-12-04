import { describe, it, expect, afterEach } from "vitest";
import { depositMarkerCounts } from "@/lib/invoicePayment";

/* ---------------------------------------------------------------------------
   A deposit marker is a check deposit (deposit_livemode null), which is real
   money in every Stripe mode, or an online one, which only counts in the mode
   it was paid in: a test card on a preview sharing the database must not count
   as a deposit on the live site.
--------------------------------------------------------------------------- */

const KEY = process.env.STRIPE_SECRET_KEY;

afterEach(() => {
  if (KEY === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = KEY;
});

describe("depositMarkerCounts", () => {
  it("counts a check marker (livemode null) in both modes", () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_123";
    expect(depositMarkerCounts({ deposit_paid_at: "2026-11-19T12:00:00.000Z", deposit_livemode: null })).toBe(true);
    process.env.STRIPE_SECRET_KEY = "sk_live_123";
    expect(depositMarkerCounts({ deposit_paid_at: "2026-11-19T12:00:00.000Z", deposit_livemode: null })).toBe(true);
  });

  it("counts an online marker only in its own Stripe mode", () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_123";
    expect(depositMarkerCounts({ deposit_paid_at: "2026-11-19T12:00:00.000Z", deposit_livemode: true })).toBe(false);
    expect(depositMarkerCounts({ deposit_paid_at: "2026-11-19T12:00:00.000Z", deposit_livemode: false })).toBe(true);

    process.env.STRIPE_SECRET_KEY = "sk_live_123";
    expect(depositMarkerCounts({ deposit_paid_at: "2026-11-19T12:00:00.000Z", deposit_livemode: true })).toBe(true);
    expect(depositMarkerCounts({ deposit_paid_at: "2026-11-19T12:00:00.000Z", deposit_livemode: false })).toBe(false);
  });

  it("doesn't count a booking with no deposit marker", () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_123";
    expect(depositMarkerCounts({ deposit_paid_at: null, deposit_livemode: true })).toBe(false);
    expect(depositMarkerCounts(null)).toBe(false);
    expect(depositMarkerCounts(undefined)).toBe(false);
  });
});
