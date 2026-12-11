import {
  BASE_DAILY_USAGE_UNITS,
  DEFAULT_CREDIT_REGION,
  DEFAULT_DAILY_CREDITS,
  USAGE_PLAN_MULTIPLIERS,
  getDailyCreditPolicyForAccount,
} from "./credits";
import { classifyEmailRisk } from "@shared/accountRisk";
import { isDisposableEmail } from "@shared/disposableEmail";
import {
  MAX_REFERRALS_PER_ACCOUNT,
  REFERRAL_CLAIM_WINDOW_MS,
  REFERRAL_IP_BURST_LIMIT,
  REFERRAL_IP_BURST_WINDOW_MS,
  REFERRAL_MIN_REFERRER_AGE_MS,
  buildReferralLink,
  referralBonusUnits,
} from "@shared/referral";
import {
  countFreshSignupsForIp,
  countReferralsForReferrer,
  getSignupIpForUser,
  hasReferralForReferee,
  recordReferralEvent,
} from "./db/referrals";
import { getSubscriptionForUser } from "./db/credits";
import { getActiveBoostMultiplierForUser } from "./db/usageBoosts";
import { getUserAccountForUser } from "./db/users";

/**
 * The referral-claim pipeline: a NEW account (the referee) arriving through
 * someone's link asks for the bonus both parties earn. Every gate here is
 * the owner's spec, in the order that keeps replays friendly and abuses
 * out:
 *
 *  - self-referrals are meaningless;
 *  - the referee must be a NEW account (created within the claim window) -
 *    a logged-in account that merely visits a link earns nothing;
 *  - the referrer must have an account of at least a day (no instant
 *    two-account ping-pong) and must still hold a referral slot;
 *  - both addresses must clear the dummy-account classifier: a flagged
 *    mailbox earns no bonus on either side, and a disposable one earns none;
 *  - a burst of fresh signups from one IP (dummy-account farming) is
 *    refused, as is a referee created from the referrer's own machine.
 *
 * The bonus itself is 0.5x of each party's daily usage limit at grant time,
 * minted as one-time units consumed before the daily/paid allowances.
 */

export type ReferralClaimReason =
  | "self"
  | "unknown_referrer"
  | "referee_not_new"
  | "referrer_too_new"
  | "referrer_full"
  | "already_referred"
  | "account_risk"
  | "referrer_risk"
  | "ip_burst"
  | "self_device";

export type ReferralClaimOutcome =
  | { granted: true; referralId: number; refereeBonusUnits: number; referrerBonusUnits: number }
  | { granted: false; reason: ReferralClaimReason };

async function bonusUnitsForAccount(account: { id: number; email: string | null; role: string }): Promise<number> {
  const plan = (await getSubscriptionForUser(account.id)).plan;
  const disposableEmail = isDisposableEmail(account.email);
  const policy = getDailyCreditPolicyForAccount(account.role as "user" | "admin" | "developer", plan, DEFAULT_CREDIT_REGION, { disposableEmail });
  // An unlimited account has no finite allowance to grow, and a flagged
  // (disposable) address draws nothing at all - both land on 0 units.
  if (policy.unlimited || disposableEmail) return 0;
  // The bonus is 0.5x of the account's EFFECTIVE daily limit: the plan
  // allowance raised by any active usage boost - the same calculation the
  // usage status and the daily claim use, so a boosted account earns the
  // boost-sized share instead of the unboosted one.
  const boostMultiplier = await getActiveBoostMultiplierForUser(account.id);
  const planMultiplier = USAGE_PLAN_MULTIPLIERS[plan];
  const effectiveMultiplier = boostMultiplier && boostMultiplier > planMultiplier ? boostMultiplier : planMultiplier;
  const baseDaily = policy.dailyCredits ?? DEFAULT_DAILY_CREDITS;
  const effectiveLimit = Math.max(baseDaily, Math.round(BASE_DAILY_USAGE_UNITS * effectiveMultiplier));
  return referralBonusUnits(effectiveLimit);
}

/** Runs the whole gate pipeline and records the event when every gate passes. */
export async function claimReferralForUser(refereeId: number, referrerId: number): Promise<ReferralClaimOutcome> {
  if (referrerId === refereeId) return { granted: false, reason: "self" };

  const [referee, referrer] = await Promise.all([getUserAccountForUser(refereeId), getUserAccountForUser(referrerId)]);
  if (!referee) return { granted: false, reason: "referee_not_new" };
  if (!referrer) return { granted: false, reason: "unknown_referrer" };

  const now = Date.now();
  // "Only works on a new account": the referee must have been created
  // recently, not be a returning account that happened to open a link.
  if (now - referee.createdAt.getTime() > REFERRAL_CLAIM_WINDOW_MS) return { granted: false, reason: "referee_not_new" };
  // No instant ping-pong between two accounts created in the same session.
  if (now - referrer.createdAt.getTime() < REFERRAL_MIN_REFERRER_AGE_MS) return { granted: false, reason: "referrer_too_new" };

  if ((await countReferralsForReferrer(referrerId)) >= MAX_REFERRALS_PER_ACCOUNT) {
    return { granted: false, reason: "referrer_full" };
  }
  // A replay of a settled claim reports itself, not a risk gate the referee
  // has already passed.
  if (await hasReferralForReferee(refereeId)) return { granted: false, reason: "already_referred" };

  // Dummy-account detection: an automated or throwaway address on EITHER side
  // earns no bonus on either side.
  const refereeRisk = classifyEmailRisk(referee.email);
  if (refereeRisk.reject || refereeRisk.reasons.length > 0) return { granted: false, reason: "account_risk" };
  const referrerRisk = classifyEmailRisk(referrer.email);
  if (referrerRisk.reject || referrerRisk.reasons.length > 0) return { granted: false, reason: "referrer_risk" };

  // A burst of fresh signups from one IP is the dummy-account farm: refuse.
  const burst = await countFreshSignupsForIp(refereeId, new Date(now - REFERRAL_IP_BURST_WINDOW_MS));
  if (burst > REFERRAL_IP_BURST_LIMIT) return { granted: false, reason: "ip_burst" };

  // A referee minted on the referrer's own machine is self-referral in
  // disguise - the link and the dummy both came from one operator.
  const [refereeIp, referrerIp] = await Promise.all([getSignupIpForUser(refereeId), getSignupIpForUser(referrerId)]);
  if (refereeIp && referrerIp && refereeIp === referrerIp) return { granted: false, reason: "self_device" };

  const [refereeBonusUnits, referrerBonusUnits] = await Promise.all([bonusUnitsForAccount(referee), bonusUnitsForAccount(referrer)]);
  const recorded = await recordReferralEvent({ referrerId, refereeId, refereeBonusUnits, referrerBonusUnits });
  if (recorded.ok) return { granted: true, referralId: recorded.referralId, refereeBonusUnits, referrerBonusUnits };
  return { granted: false, reason: recorded.reason };
}

/** The public referral link for an account, built on the app's public URL. */
export function referralLinkForUser(ownerId: number, publicAppUrl: string): string {
  return buildReferralLink(publicAppUrl, ownerId);
}
