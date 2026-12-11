/**
 * Referral events: a new account signing up through someone's link grants
 * both parties a one-time usage bonus - `REFERRAL_BONUS_SHARE` of the
 * account's daily usage limit - stackable across events, consumed before the
 * daily and paid allowances, and never replenished at the midnight reset.
 *
 * This module is import-free so the client, the server, and the unit tests
 * all share the same constants from one place.
 */

/** The share of one day's usage limit that a single referral grants. */
export const REFERRAL_BONUS_SHARE = 0.5;

/** How many accounts one account may refer at a time. */
export const MAX_REFERRALS_PER_ACCOUNT = 5;

/** The referral must be claimed within this window of the referee's creation. */
export const REFERRAL_CLAIM_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Referrers must have been around at least this long before they may grant a bonus. */
export const REFERRAL_MIN_REFERRER_AGE_MS = 24 * 60 * 60 * 1000;

/** How many fresh signups may share one client IP within the window before referral grants are refused. */
export const REFERRAL_IP_BURST_LIMIT = 3;
/** The window over which fresh signups are counted per IP. */
export const REFERRAL_IP_BURST_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The bonus units one referral event grants, for a party whose daily usage
 * limit is `dailyLimitUnits`. An unlimited account (a null limit) has no
 * finite allowance to grow, so it receives nothing.
 */
export function referralBonusUnits(dailyLimitUnits: number | null): number {
  if (dailyLimitUnits === null) return 0;
  return Math.max(0, Math.round(dailyLimitUnits * REFERRAL_BONUS_SHARE));
}

/**
 * The public referral link for an account: the app's origin with a `ref`
 * query parameter carrying the account id.
 */
export function buildReferralLink(baseUrl: string, ownerId: number): string {
  const origin = baseUrl.replace(/\/+$/, "");
  return `${origin}/?ref=${ownerId}`;
}

/**
 * Reads the referrer id out of a URL search string (`?ref=42`). Returns null
 * when the parameter is absent or not a positive integer - a malformed ref
 * must degrade to "no referral", never to an error.
 */
export function parseReferrerIdFromSearch(search: string | null | undefined): number | null {
  if (!search) return null;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  } catch {
    return null;
  }
  const raw = params.get("ref");
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 1_000_000_000) return null;
  return parsed;
}
