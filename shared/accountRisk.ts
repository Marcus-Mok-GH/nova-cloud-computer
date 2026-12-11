import { isDisposableEmail } from "./disposableEmail";

/**
 * The email-address risk classifier: the second layer of the dummy-account
 * defense (the first is the per-IP signup burst limit in
 * `server/referralClaim.ts`, the third is the referral gates themselves).
 *
 * The heuristics are the standard ones signup guards borrow from each other:
 *
 *  - a throwaway/disposable mailbox domain (`shared/disposableEmail.ts`) -
 *    a HARD reject: signing in with one is refused, same as before;
 *  - a generic bulk handle (`user1234`, `bot77`, `test5`) - a HARD reject:
 *    no real person signs up as `user<digits>`;
 *  - bulk-farm shapes (5+ trailing digits, digit-heavy locals, long
 *    high-entropy strings, sequential digit runs) - SOFT flags: the address
 *    may still sign in, but an account created with one draws NO referral
 *    bonus on either side, which is exactly the abuse this feature must
 *    not fund.
 */

export type EmailRiskReason =
  | "disposable_mailbox"
  | "generic_handle"
  | "digit_suffixed"
  | "digit_heavy"
  | "random_local"
  | "sequential_digits";

export type EmailRisk = {
  /** A first-time sign-in from this address must be rejected outright. */
  reject: boolean;
  /** Every heuristic that fired; non-empty blocks referral bonuses. */
  reasons: EmailRiskReason[];
};

/** A handle a person would not use: an obvious template name plus digits. */
const GENERIC_HANDLE =
  /^(user|guest|test|temp|tmp|dummy|fake|bot|robot|spam|mail|email|acct|account|admin|new|demo|sample|trial|auto|mailbot|register|signup|user1)\d*$/;

/** A short word glued to five-or-more digits - the bulk-farm signature. */
const DIGIT_SUFFIXED = /^[a-z]{2,12}\d{5,}$/;

/** Four-or-more ascending or descending consecutive digits (1234, 8765). */
const SEQUENTIAL_DIGITS = /(0123|1234|2345|3456|4567|5678|6789|9876|8765|7654|6543|5432|4321)/;

/**
 * Shannon entropy (bits per character) of the local part - a long, random
 * string reads very differently from a typed name.
 */
function shannonEntropy(value: string): number {
  const counts: Record<string, number> = {};
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    counts[char] = (counts[char] ?? 0) + 1;
  }
  let entropy = 0;
  for (const key of Object.keys(counts)) {
    const p = counts[key] / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function classifyEmailRisk(email: string | null | undefined): EmailRisk {
  const value = (email ?? "").trim().toLowerCase();
  const at = value.lastIndexOf("@");
  if (at <= 0) return { reject: false, reasons: [] };
  const local = value.slice(0, at);
  const reasons: EmailRiskReason[] = [];

  if (isDisposableEmail(value)) reasons.push("disposable_mailbox");
  if (GENERIC_HANDLE.test(local)) reasons.push("generic_handle");
  if (DIGIT_SUFFIXED.test(local)) reasons.push("digit_suffixed");
  if (local.length >= 14 && shannonEntropy(local) >= 3.0) reasons.push("random_local");
  const digitCount = (local.match(/\d/g) ?? []).length;
  if (digitCount >= 6 && digitCount / local.length >= 0.5) reasons.push("digit_heavy");
  if (SEQUENTIAL_DIGITS.test(local)) reasons.push("sequential_digits");

  const reject =
    reasons.includes("disposable_mailbox") || reasons.includes("generic_handle");
  return { reject, reasons };
}
