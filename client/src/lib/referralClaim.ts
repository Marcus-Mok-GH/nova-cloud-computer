import { parseReferrerIdFromSearch } from "@shared/referral";

/**
 * The referrer id from a `?ref=<id>` link, remembered across the sign-in
 * journey so the freshly signed-in account can claim the referral bonus.
 *
 * A referral link lands on the marketing site (`/?ref=42`), which is a
 * different screen from the sign-in form: the parameter would be lost the
 * moment the visitor moves on, so it is mirrored into localStorage.
 *
 * localStorage, deliberately not sessionStorage: the mirror must survive a
 * closed tab AND a cookie deletion, so a visitor who clears their cookies
 * between arriving on the link and signing in cannot drop a pending
 * attribution (nothing already granted is affected - grants, the
 * one-claim marker, and the slot cap all live in the database).
 *
 * The 7-day TTL below is a storage-hygiene cap only: it can never reject a
 * valid claim, because the server only honors claims for accounts created
 * within `REFERRAL_CLAIM_WINDOW_MS` (48h). The account-age check stays
 * server-side - no client clock gates a claim.
 */

const STORAGE_KEY = "nova_referral_referrer";
/** Hygiene cap on the mirror: beyond it the value is dropped from storage. */
export const REFERRAL_MIRROR_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type StoredReferrer = { referrerId: number; rememberedAt: number };

function getStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readReferrer(now = Date.now()): number | null {
  try {
    const raw = getStorage()?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw) as Partial<StoredReferrer>;
    if (typeof stored.referrerId !== "number" || !Number.isInteger(stored.referrerId) || stored.referrerId <= 0) {
      return null;
    }
    const rememberedAt = typeof stored.rememberedAt === "number" ? stored.rememberedAt : now;
    if (now - rememberedAt > REFERRAL_MIRROR_TTL_MS) return null;
    return stored.referrerId;
  } catch {
    return null;
  }
}

/** Mirrors the `ref` parameter of `search` into the localStorage mirror. */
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
 * Reads the remembered referrer id without consuming it - used on sign-in
 * so the mirror survives a failed (non-settled) claim attempt and can be
 * retried on the next sign-in.
 */
export function peekRememberedReferrer(): number | null {
  return readReferrer();
}

/**
 * Takes the remembered referrer id, clearing the mirror. Returns null when
 * nothing is remembered, the mirror is past its TTL, or it is malformed.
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
