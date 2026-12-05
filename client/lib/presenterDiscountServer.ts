import { PRESENTER_DISCOUNT_PERCENT } from "@/lib/presenterDiscount";

/**
 * The presenter discount, read from the server: switched off until
 * PRESENTER_DISCOUNT_ENABLED is "true". Kept apart from the pure pricing so a
 * browser never reads the environment.
 */

export function presenterDiscountEnabled(): boolean {
  return process.env.PRESENTER_DISCOUNT_ENABLED?.trim() === "true";
}

/** The case's presenter discount, or null when the switch is off or it isn't a presenting firm. */
export function presenterDiscountFor(
  theCase: { firm_presents?: boolean | null }
): number | null {
  return presenterDiscountEnabled() && theCase.firm_presents === true
    ? PRESENTER_DISCOUNT_PERCENT
    : null;
}