import { parseReferrerIdFromSearch } from "@shared/referral";

/**
 * The referrer id from a `?ref=<id>` link, remembered across the sign-in
 * journey so the freshly signed-in account can claim the referral bonus.
 *
 * A referral link lands on the marketing site (`/?ref=42`), which is a
 * different screen from the sign-in form: the parameter would be lost the
 * moment the visitor moves on, so it is mirrored into sessionStorage -
 * the same per-tab pattern `pendingSignIn.ts` uses for the OTP step.
 *
 * The mirror lives for the tab's whole lifetime: the SERVER is the source
 * of truth for the account-age window (a claim only works for a freshly
 * created account, `REFERRAL_CLAIM_WINDOW_MS` from creation). A client-side
 * visit-age clock would wrongly drop a visitor who lingered three days
 * before creating their account - whose new account IS still claimable -
 * so no client TTL is enforced.
 */

const STORAGE_KEY = "nova_referral_referrer";

type StoredReferrer = { referrerId: number };

function getStorage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function readReferrer(): number | null {
  try {
    const raw = getStorage()?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw) as Partial<StoredReferrer>;
    return typeof stored.referrerId === "number" && Number.isInteger(stored.referrerId) && stored.referrerId > 0
      ? stored.referrerId
      : null;
  } catch {
    return null;
  }
}

/** Mirrors the `ref` parameter of `search` for the duration of the tab session. */
export function rememberReferrerFromSearch(search: string | null | undefined) {
  const referrerId = parseReferrerIdFromSearch(search);
  if (referrerId === null) return;
  try {
    getStorage()?.setItem(STORAGE_KEY, JSON.stringify({ referrerId } satisfies StoredReferrer));
  } catch {
    // Storage unavailable: the claim simply does not happen.
  }
}

/**
 * Reads the remembered referrer id without consuming it - used on sign-in
 * so the mirror survives a failed (non-settled) claim attempt and can be
 * retried on the next sign-in.
 */
export function peekRememberedReferrer(): number | null {
  return readReferrer();
}

/**
 * Takes the remembered referrer id, clearing the mirror. Returns null
 * when nothing is remembered or the mirror is malformed.
 */
export function takeRememberedReferrer(): number | null {
  const referrerId = readReferrer();
  clearRememberedReferrer();
  return referrerId;
}

/** Drops the remembered referrer, e.g. after the claim settled. */
export function clearRememberedReferrer() {
  try {
    getStorage()?.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}
