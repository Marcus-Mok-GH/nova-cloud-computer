/**
 * Usage boosts (top-ups).
 *
 * A boost is a one-time purchase that raises the account's daily usage limit
 * to a multiple of the base daily allowance (1.5x, 2x, 3x, 5x) for a fixed
 * window (30 days). It never changes the subscription plan or model access:
 * it only lifts the daily usage cap for the boost's lifetime.
 *
 * The effective daily limit is `max(plan multiplier, active boost multiplier)`
 * x the base allowance, so a Pro account buying a 5x boost spends at 5x for
 * the boost window rather than losing its plan. A new boost bought while one
 * is active extends the window instead of multiplying again.
 */

/** Currency for every boost. Matches the Nova subscriptions. */
export const USAGE_BOOST_CURRENCY = "sgd";

/** How long one boost lasts, in days. */
export const USAGE_BOOST_DURATION_DAYS = 30;

/** Multipliers offered, in ascending order. The smallest is 1.5x. */
export const USAGE_BOOST_MULTIPLIERS = [1.5, 2, 3, 5] as const;

export type UsageBoostMultiplier = (typeof USAGE_BOOST_MULTIPLIERS)[number];

export type UsageBoostProduct = {
  /** Stable slug: the Whop metadata value and the primary key of the ledger row. */
  id: string;
  /** Usage multiplier this boost grants. */
  multiplier: UsageBoostMultiplier;
  /** Price in integer cents (SGD), proportional to the multiplier x 499. */
  priceCents: number;
  /** Whop product marker written into checkout metadata. */
  marker: "usage-boost";
};

const BASE_UNIT_PRICE_CENTS = 499;

function slugFor(multiplier: number): string {
  return `boost-${String(multiplier).replace(".", "x")}`;
}

export const USAGE_BOOST_PRODUCTS: readonly UsageBoostProduct[] = USAGE_BOOST_MULTIPLIERS.map(
  multiplier => ({
    id: slugFor(multiplier),
    multiplier,
    priceCents: Math.round(BASE_UNIT_PRICE_CENTS * multiplier),
    marker: "usage-boost",
  })
);

export function getUsageBoostProduct(id: string): UsageBoostProduct | undefined {
  return USAGE_BOOST_PRODUCTS.find(product => product.id === id);
}

export function getUsageBoostProductByMultiplier(multiplier: number): UsageBoostProduct | undefined {
  return USAGE_BOOST_PRODUCTS.find(product => product.multiplier === multiplier);
}

/** Whop checkout metadata marker for a usage boost purchase. */
export const USAGE_BOOST_PRODUCT_MARKER = "usage-boost";

/** Metadata key carrying the boost multiplier on a Whop payment. */
export const USAGE_BOOST_MULTIPLIER_META_KEY = "nova_usage_boost_multiplier";

export function formatUsageBoostPrice(priceCents: number): string {
  const whole = priceCents % 100 === 0;
  return `$${(priceCents / 100).toFixed(whole ? 0 : 2)}`;
}