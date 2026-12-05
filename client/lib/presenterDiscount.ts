/**
 * The presenter discount: a firm whose own attorney presents its case gets a
 * quarter off. Pure, so the receipt, the invoice and the tests share it; the
 * switch that turns it on lives in lib/presenterDiscountServer.ts.
 */

export const PRESENTER_DISCOUNT_PERCENT = 25;

/** How the receipt and invoice name it. */
export function presenterDiscountLabel(): string {
  return `Presenter discount (${PRESENTER_DISCOUNT_PERCENT}% off)`;
}