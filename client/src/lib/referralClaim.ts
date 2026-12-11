import { parseReferrerIdFromSearch, REFERRAL_CLAIM_WINDOW_MS } from "@shared/referral";

/**
 * The referrer id from a `?ref=<id>` link, remembered across the sign-in
 * journey so the freshly signed-in account can claim the referral bonus on
 * the next app visit.
 *
 * A referral link lands on the marketing site (`/?ref=42`), which is a
 * different screen from the sign-in form: the parameter would be lost the
 * moment the visitor moves on, so it is mirrored into sessionStorage -
 * the same per-tab pattern `pendingSignIn.ts` uses for the OTP step.
 *
 * The mirror lives for the referee's claim window (48h from account
 * creation): longer is pointless, because the server refuses the claim for
 * an account that old anyway, and shorter would drop a visitor who reads
 * their email a day later.
 */

const STORAGE_KEY = "nova_referral_referrer";
const REFERRAL_MEMORY_TTL_MS = REFERRAL_CLAIM_WINDOW_MS;

type StoredReferrer = { referrerId: number; rememberedAt: number };

function getStorage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** Mirrors the `ref` parameter of `search` for the duration of the tab session. */
export function rememberReferrerFromSearch(search: string | null | undefined) {
  const referrerId = parseReferrerIdFromSearch(search);
  if (referrerId === null) return;
  try {
    getStorage()?.setItem(
      STORAGE_KEY,
      JSON.stringify({ referrerId, rememberedAt: Date.now() } satisfies StoredReferrer)
    );
  } catch {
    // Storage unavailable: the claim simply does not happen.
  }
}

/**
 * Takes the remembered referrer id exactly once, clearing the mirror.
 * Returns null when nothing is remembered, it is malformed, or it is past
 * the claim window - a stale mirror must read as "no referral".
 */
export function takeRememberedReferrer(now = Date.now()): number | null {
  let referrerId: number | null = null;
  try {
    const raw = getStorage()?.getItem(STORAGE_KEY);
    if (raw) {
      const stored = JSON.parse(raw) as Partial<StoredReferrer>;
      if (typeof stored.referrerId === "number" && stored.referrerId > 0) {
        const age = now - (typeof stored.rememberedAt === "number" ? stored.rememberedAt : now);
        if (age <= REFERRAL_MEMORY_TTL_MS) referrerId = stored.referrerId;
      }
    }
  } catch {
    referrerId = null;
  }
  clearRememberedReferrer();
  return referrerId;
}

/** Drops the remembered referrer, e.g. after the claim was made or refused. */
export function clearRememberedReferrer() {
  try {
    getStorage()?.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}
