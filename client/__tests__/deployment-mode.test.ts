import { describe, it, expect, afterEach } from "vitest";
import { deploymentIsLive } from "@/lib/stripe";
import { depositMarkerCounts, sameModeRows } from "@/lib/invoicePayment";

/* ---------------------------------------------------------------------------
   What counts as a live payment is decided by the deployment, not only the
   Stripe key: production has no key yet but must never count a test payment
   made on a preview sharing its database.
--------------------------------------------------------------------------- */

const ENV = process.env.VERCEL_ENV;
const KEY = process.env.STRIPE_SECRET_KEY;

afterEach(() => {
  if (ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = ENV;
  if (KEY === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = KEY;
});

describe("deployment mode", () => {
  it("treats production as live with no key, so preview test rows never count", () => {
    process.env.VERCEL_ENV = "production";
    delete process.env.STRIPE_SECRET_KEY;

    expect(deploymentIsLive()).toBe(true);
    const rows = [{ id: "test", livemode: false }, { id: "live", livemode: true }];
    expect(sameModeRows(rows).map((r) => r.id)).toEqual(["live"]);
    expect(depositMarkerCounts({ deposit_paid_at: "2026-11-19T12:00:00.000Z", deposit_livemode: false })).toBe(false);
    expect(depositMarkerCounts({ deposit_paid_at: "2026-11-19T12:00:00.000Z", deposit_livemode: true })).toBe(true);
    expect(depositMarkerCounts({ deposit_paid_at: "2026-11-19T12:00:00.000Z", deposit_livemode: null })).toBe(true);
  });

  it("follows a test key on a preview", () => {
    process.env.VERCEL_ENV = "preview";
    process.env.STRIPE_SECRET_KEY = "sk_test_x";

    expect(deploymentIsLive()).toBe(false);
    const rows = [{ id: "test", livemode: false }, { id: "live", livemode: true }];
    expect(sameModeRows(rows).map((r) => r.id)).toEqual(["test"]);
  });

  it("follows a live key on a preview", () => {
    process.env.VERCEL_ENV = "preview";
    process.env.STRIPE_SECRET_KEY = "sk_live_x";

    expect(deploymentIsLive()).toBe(true);
  });
});
