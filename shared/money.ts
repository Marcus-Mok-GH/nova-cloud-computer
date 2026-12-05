/**
 * Dollar presentation for internal ledgers that store integer units.
 *
 * Account usage is shown as usage and tokens, never as a balance. These
 * helpers remain for the internal ledgers that do store money-like units -
 * notably an agent's wallet budget - where 1 unit is 1/1,000 of a currency
 * unit and every surface shows plain dollars.
 */

/** Internal ledger units per whole currency unit ($1 = 1,000 units). */
export const CREDITS_PER_CURRENCY_UNIT = 1_000;

/** Credits (1/1,000 currency units each) -> dollars. */
export function creditsToDollars(credits: number): number {
  return credits / CREDITS_PER_CURRENCY_UNIT;
}

/** Dollars -> integer credits, rounded to the nearest credit (0.001). */
export function dollarsToCredits(dollars: number): number {
  return Math.round(dollars * CREDITS_PER_CURRENCY_UNIT);
}

/** Formats dollars as plain-$ money: formatDollars(0.5) -> "$0.50". */
export function formatDollars(amount: number, locale = "en"): string {
  const number = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
  return `$${number}`;
}

/** Formats a raw credit count as dollars: formatCredits(500) -> "$0.50". */
export function formatCredits(credits: number, locale = "en"): string {
  return formatDollars(creditsToDollars(credits), locale);
}
