import { CaseFilters, AgeRange } from "./filter-utils";
import {
  DEFAULT_DELIVERY_MODE,
  normalizeDeliveryMode,
  type DeliveryMode,
} from "./case/deliveryMode";
import { discountCents, isValidPercentOff } from "./promoCode";

const DEFAULT_AGE_MIN = 18;
const DEFAULT_AGE_MAX = 99;

function isNarrowingAgeRange(r: AgeRange | undefined | null): boolean {
  if (!r) return false;
  return r.min > DEFAULT_AGE_MIN || r.max < DEFAULT_AGE_MAX;
}

export interface FilterLineItem {
  label: string;
  costCents: number;
}

export interface ReceiptPriceBreakdown {
  /** Which rate produced `baseCostCents`. Surfaced so the receipt can name it. */
  deliveryMode: DeliveryMode;
  hours: number;
  /** The time billed, in minutes: `hours` × 60. Not a whole hour once staff record a session that ran over. */
  minutes: number;
  /** The per-hour rate this breakdown was built from. */
  baseRatePerHourCents: number;
  baseCostCents: number;
  filterItems: FilterLineItem[];
  filterCostCents: number;
  /** Base plus filters, before any discount. */
  subtotalCents: number;
  /**
   * The presenter discount, a whole percentage, or null for none
   * (lib/presenterDiscount.ts). It comes off the subtotal first.
   */
  presenterDiscountPercent: number | null;
  /** What the presenter discount takes off, as a positive number; 0 without one. */
  presenterDiscountCents: number;
  /**
   * The case's promo discount, a whole percentage, or null for none
   * (lib/promoCode.ts). It applies to what's left after the presenter discount.
   */
  discountPercent: number | null;
  /** What the promo discount takes off, as a positive number; 0 without one. */
  discountCents: number;
  /** What the firm pays: the subtotal less the presenter discount and the promo discount. */
  totalCostCents: number;
}

const ONLINE_BASE_COST_PER_HOUR_CENTS = 85_000; // $850 per hour, over Zoom
/**
 * In-person focus groups are a different product: a booked room, staff on site,
 * and participants paid more to travel ($40/hr vs $30/hr). Priced per hour like the online
 * rate so `hours_requested` still drives the quote.
 */
const OFFLINE_BASE_COST_PER_HOUR_CENTS = 150_000; // $1,500 per hour, in person

/** Backwards-compatible alias — the online rate is still the default rate. */
export const BASE_COST_PER_HOUR_CENTS = ONLINE_BASE_COST_PER_HOUR_CENTS;

const PER_FILTER_CENTS = 10_000; // $100

/**
 * What one hour of focus group costs the requestee, before filters. Filters are
 * charged on top at the same $100 each in both modes — narrowing the panel is
 * the same work either way.
 */
export function baseRatePerHourCents(deliveryMode?: DeliveryMode | string | null): number {
  return normalizeDeliveryMode(deliveryMode) === "offline"
    ? OFFLINE_BASE_COST_PER_HOUR_CENTS
    : ONLINE_BASE_COST_PER_HOUR_CENTS;
}

function hasArrayItems(arr?: string[]): boolean {
  return Array.isArray(arr) && arr.length > 0;
}

function eligibilityIsSet(value?: string): boolean {
  return !!value && value !== "Any";
}

/**
 * The hours a case is priced for, and the length of time slot it needs: what the
 * firm asked for, or 1 hour when that is empty or 0.
 */
export function billableHours(hoursRequested?: number | null): number {
  return hoursRequested && hoursRequested > 0 ? hoursRequested : 1;
}

/** No focus group is billed for less than this, however short it ran. */
export const MINIMUM_BILLED_MINUTES = 60;

/**
 * The minutes a case is billed for. Until staff record how long its focus
 * group actually ran (cases.billed_minutes, 20261222), that is the hours the
 * firm asked for. Once they do, it is that time to the minute, and never less
 * than one hour: 25 minutes bills as 60, 1 hour 30 minutes as 90.
 */
export function billableMinutes(hoursRequested?: number | null, billedMinutes?: number | null): number {
  if (billedMinutes != null && Number.isFinite(billedMinutes) && billedMinutes > 0) {
    return Math.max(MINIMUM_BILLED_MINUTES, Math.round(billedMinutes));
  }
  return Math.round(billableHours(hoursRequested) * 60);
}

/**
 * The subtotal, both discounts and the total, from what the case costs before
 * them. The presenter discount comes off the subtotal first, then the promo
 * percentage off what's left: 25% then 10% takes $1,000 to $750 to $675.
 */
function withDiscount(
  subtotalCents: number,
  presenterDiscountPercent: number | null | undefined,
  discountPercent: number | null | undefined
) {
  const presenterPercent = isValidPercentOff(presenterDiscountPercent) ? presenterDiscountPercent : null;
  const presenterOff = presenterPercent ? discountCents(subtotalCents, presenterPercent) : 0;
  const percent = isValidPercentOff(discountPercent) ? discountPercent : null;
  const off = percent ? discountCents(subtotalCents - presenterOff, percent) : 0;
  return {
    subtotalCents,
    presenterDiscountPercent: presenterPercent,
    presenterDiscountCents: presenterOff,
    discountPercent: percent,
    discountCents: off,
    totalCostCents: subtotalCents - presenterOff - off,
  };
}

export function calculateReceiptPrice(
  filters: CaseFilters | null | undefined,
  hoursRequested?: number | null,
  /** Omitted means online — the historical behaviour and the column default. */
  deliveryMode?: DeliveryMode | string | null,
  /** The case's promo discount, a whole percentage off what the presenter discount leaves. Omitted, none. */
  discountPercent?: number | null,
  /** The presenter discount, a whole percentage off the subtotal first. Omitted, none. */
  presenterDiscountPercent?: number | null,
  /** How long the focus group actually ran, once staff record it (billableMinutes). Omitted, the hours asked for. */
  billedMinutes?: number | null
): ReceiptPriceBreakdown {
  const mode = deliveryMode ? normalizeDeliveryMode(deliveryMode) : DEFAULT_DELIVERY_MODE;
  const ratePerHour = baseRatePerHourCents(mode);
  const minutes = billableMinutes(hoursRequested, billedMinutes);
  const hours = minutes / 60;
  // Prorated to the minute, rounded to the nearest cent.
  const baseCostCents = Math.round((ratePerHour * minutes) / 60);
  const filterItems: FilterLineItem[] = [];

  if (!filters) {
    return {
      deliveryMode: mode,
      hours,
      minutes,
      baseRatePerHourCents: ratePerHour,
      baseCostCents,
      filterItems,
      filterCostCents: 0,
      ...withDiscount(baseCostCents, presenterDiscountPercent, discountPercent),
    };
  }

  if (hasArrayItems(filters.gender)) {
    filterItems.push({ label: "Gender", costCents: PER_FILTER_CENTS });
  }

  if (hasArrayItems(filters.race)) {
    filterItems.push({ label: "Race", costCents: PER_FILTER_CENTS });
  }

  const ageIsNarrowed =
    isNarrowingAgeRange(filters.age) ||
    (filters.ageRanges?.some(isNarrowingAgeRange) ?? false);
  if (ageIsNarrowed) {
    filterItems.push({ label: "Age", costCents: PER_FILTER_CENTS });
  }

  if (
    hasArrayItems(filters.location?.state) ||
    hasArrayItems(filters.location?.county)
  ) {
    filterItems.push({ label: "Location", costCents: PER_FILTER_CENTS });
  }

  if (hasArrayItems(filters.political_affiliation)) {
    filterItems.push({
      label: "Political Affiliation",
      costCents: PER_FILTER_CENTS,
    });
  }

  // Eligibility sub-filters (each counts separately)
  const eligibility = filters.eligibility;
  if (eligibility) {
    if (eligibilityIsSet(eligibility.served_on_jury)) {
      filterItems.push({
        label: "Served on Jury",
        costCents: PER_FILTER_CENTS,
      });
    }
    if (eligibilityIsSet(eligibility.has_children)) {
      filterItems.push({ label: "Has Children", costCents: PER_FILTER_CENTS });
    }
    if (eligibilityIsSet(eligibility.served_armed_forces)) {
      filterItems.push({
        label: "Armed Forces",
        costCents: PER_FILTER_CENTS,
      });
    }
    if (eligibilityIsSet(eligibility.currently_employed)) {
      filterItems.push({ label: "Employment", costCents: PER_FILTER_CENTS });
    }
    if (eligibilityIsSet(eligibility.convicted_felon)) {
      filterItems.push({
        label: "Convicted Felon",
        costCents: PER_FILTER_CENTS,
      });
    }
    if (eligibilityIsSet(eligibility.us_citizen)) {
      filterItems.push({ label: "US Citizen", costCents: PER_FILTER_CENTS });
    }
  }

  // Socioeconomic sub-filters
  const socio = filters.socioeconomic;
  if (socio) {
    if (hasArrayItems(socio.education_level)) {
      filterItems.push({
        label: "Education Level",
        costCents: PER_FILTER_CENTS,
      });
    }
    if (hasArrayItems(socio.marital_status)) {
      filterItems.push({
        label: "Marital Status",
        costCents: PER_FILTER_CENTS,
      });
    }
    if (hasArrayItems(socio.family_income)) {
      filterItems.push({
        label: "Family Income",
        costCents: PER_FILTER_CENTS,
      });
    }
    if (hasArrayItems(socio.availability)) {
      filterItems.push({
        label: "Availability",
        costCents: PER_FILTER_CENTS,
      });
    }
  }

  const filterCostCents = filterItems.reduce((s, i) => s + i.costCents, 0);

  return {
    deliveryMode: mode,
    hours,
    minutes,
    baseRatePerHourCents: ratePerHour,
    baseCostCents,
    filterItems,
    filterCostCents,
    ...withDiscount(baseCostCents + filterCostCents, presenterDiscountPercent, discountPercent),
  };
}

/** "$1,700.00", and "-$170.00" for the discount line. */
export function formatCents(cents: number): string {
  const amount = `$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  // A plain hyphen, not a minus sign: the invoice PDF's standard fonts can't draw U+2212.
  return cents < 0 ? `-${amount}` : amount;
}
