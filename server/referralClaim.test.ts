import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The referral gate pipeline: a NEW account arriving through someone's link
 * claims a one-time bonus for both parties, refused by any abuse signal.
 */

const getUserAccountForUser = vi.fn();
const getSubscriptionForUser = vi.fn(async () => ({ plan: "free" as const }));
const getActiveBoostMultiplierForUser = vi.fn(async (_id: number): Promise<number | null> => null);
const countReferralsForReferrer = vi.fn(async () => 0);
const hasReferralForReferee = vi.fn(async () => false);
const countFreshSignupsForIp = vi.fn(async (_id: number, _since: Date): Promise<number> => 1);
type SignupIpFn = (id: number) => Promise<string | null>;
const getSignupIpForUser = vi.fn<SignupIpFn>(async () => null);
type RecordResult =
  | { ok: true; referralId: number }
  | { ok: false; reason: "already_referred" | "referrer_full" };
const recordReferralEvent = vi.fn(async (): Promise<RecordResult> => ({ ok: true, referralId: 99 }));

vi.mock("./db/users", () => ({
  getUserAccountForUser,
}));
vi.mock("./db/credits", () => ({
  getSubscriptionForUser,
}));
vi.mock("./db/referrals", () => ({
  countReferralsForReferrer,
  hasReferralForReferee,
  countFreshSignupsForIp,
  getSignupIpForUser,
  recordReferralEvent,
}));
vi.mock("./db/usageBoosts", () => ({
  getActiveBoostMultiplierForUser,
}));

const { claimReferralForUser } = await import("./referralClaim");
const { REFERRAL_CLAIM_WINDOW_MS, REFERRAL_MIN_REFERRER_AGE_MS, REFERRAL_IP_BURST_LIMIT, REFERRAL_IP_BURST_WINDOW_MS } = await import("@shared/referral");

const hours = (n: number) => new Date(Date.now() - n * 60 * 60 * 1000);

function newAccounts() {
  getUserAccountForUser.mockImplementation(async (id: number) =>
    id === 2
      ? { id: 2, email: "referee@lasting.com", createdAt: new Date(Date.now() - 10 * 60 * 1000), role: "user" }
      : { id: 1, email: "referrer@lasting.com", createdAt: hours(72), role: "user" }
  );
  getSignupIpForUser.mockImplementation(async (id: number) => (id === 2 ? "10.0.0.2" : "10.0.0.1"));
}

beforeEach(() => {
  // Reset implementations (not just call records), so a case that pokes a
  // gate never leaks its override into the next one.
  vi.resetAllMocks();
  countReferralsForReferrer.mockResolvedValue(0);
  hasReferralForReferee.mockResolvedValue(false);
  countFreshSignupsForIp.mockResolvedValue(1);
  recordReferralEvent.mockResolvedValue({ ok: true, referralId: 99 });
  getSubscriptionForUser.mockResolvedValue({ plan: "free" });
  getActiveBoostMultiplierForUser.mockResolvedValue(null);
  newAccounts();
});

describe("claimReferralForUser", () => {
  it("grants both parties a 0.5x bonus when every gate passes", async () => {
    const outcome = await claimReferralForUser(2, 1);
    expect(outcome).toEqual({ granted: true, referralId: 99, refereeBonusUnits: 2500, referrerBonusUnits: 2500 });
    expect(recordReferralEvent).toHaveBeenCalledWith({
      referrerId: 1,
      refereeId: 2,
      refereeBonusUnits: 2500,
      referrerBonusUnits: 2500,
    });
  });

  it("sizes the bonus off the boosted daily limit, not the unboosted plan allowance", async () => {
    // The referee holds a 5x usage boost: 0.5x of 25,000 = 12,500 units,
    // while the unboosted referrer still draws the plain 2,500.
    getActiveBoostMultiplierForUser.mockImplementation(async (id: number) => (id === 2 ? 5 : null));
    const outcome = await claimReferralForUser(2, 1);
    expect(outcome).toEqual({ granted: true, referralId: 99, refereeBonusUnits: 12500, referrerBonusUnits: 2500 });
  });

  it("counts only signups inside the 48h burst window", async () => {
    await claimReferralForUser(2, 1);
    const since = countFreshSignupsForIp.mock.calls[0][1] as Date;
    const ageMs = Date.now() - since.getTime();
    expect(ageMs).toBeGreaterThanOrEqual(REFERRAL_IP_BURST_WINDOW_MS - 1000);
    expect(ageMs).toBeLessThanOrEqual(REFERRAL_IP_BURST_WINDOW_MS + 1000);
  });

  it("refuses a self-referral before touching anything", async () => {
    const outcome = await claimReferralForUser(1, 1);
    expect(outcome).toEqual({ granted: false, reason: "self" });
    expect(recordReferralEvent).not.toHaveBeenCalled();
  });

  it("refuses an unknown referrer", async () => {
    getUserAccountForUser.mockImplementation(async (id: number) =>
      id === 2
        ? { id: 2, email: "referee@lasting.com", createdAt: hours(0.5), role: "user" }
        : null
    );
    expect(await claimReferralForUser(2, 1)).toEqual({ granted: false, reason: "unknown_referrer" });
  });

  it("refuses a referee that is not a new account (past the claim window)", async () => {
    getUserAccountForUser.mockImplementation(async (id: number) =>
      id === 2
        ? { id: 2, email: "referee@lasting.com", createdAt: hours(49), role: "user" }
        : { id: 1, email: "referrer@lasting.com", createdAt: hours(72), role: "user" }
    );
    expect(await claimReferralForUser(2, 1)).toEqual({ granted: false, reason: "referee_not_new" });
    expect(recordReferralEvent).not.toHaveBeenCalled();
  });

  it("refuses a referrer created within the minimum age (instant ping-pong)", async () => {
    getUserAccountForUser.mockImplementation(async (id: number) =>
      id === 2
        ? { id: 2, email: "referee@lasting.com", createdAt: hours(0.5), role: "user" }
        : { id: 1, email: "referrer@lasting.com", createdAt: new Date(Date.now() - REFERRAL_MIN_REFERRER_AGE_MS / 2), role: "user" }
    );
    expect(await claimReferralForUser(2, 1)).toEqual({ granted: false, reason: "referrer_too_new" });
  });

  it("refuses a referrer at the five-referral cap", async () => {
    countReferralsForReferrer.mockResolvedValue(5);
    expect(await claimReferralForUser(2, 1)).toEqual({ granted: false, reason: "referrer_full" });
    expect(recordReferralEvent).not.toHaveBeenCalled();
  });

  it("reports a replayed claim as already referred", async () => {
    hasReferralForReferee.mockResolvedValue(true);
    expect(await claimReferralForUser(2, 1)).toEqual({ granted: false, reason: "already_referred" });
    expect(recordReferralEvent).not.toHaveBeenCalled();
  });

  it("refuses a referee on a flagged (dummy) address", async () => {
    getUserAccountForUser.mockImplementation(async (id: number) =>
      id === 2
        ? { id: 2, email: "user1234@bulkmail.net", createdAt: hours(0.5), role: "user" }
        : { id: 1, email: "referrer@lasting.com", createdAt: hours(72), role: "user" }
    );
    expect(await claimReferralForUser(2, 1)).toEqual({ granted: false, reason: "account_risk" });
  });

  it("refuses a referrer on a flagged (dummy) address", async () => {
    getUserAccountForUser.mockImplementation(async (id: number) =>
      id === 2
        ? { id: 2, email: "referee@lasting.com", createdAt: hours(0.5), role: "user" }
        : { id: 1, email: "bot77@bulkmail.net", createdAt: hours(72), role: "user" }
    );
    expect(await claimReferralForUser(2, 1)).toEqual({ granted: false, reason: "referrer_risk" });
  });

  it("refuses a burst of fresh signups from one IP (the dummy farm)", async () => {
    countFreshSignupsForIp.mockResolvedValue(REFERRAL_IP_BURST_LIMIT + 1);
    expect(await claimReferralForUser(2, 1)).toEqual({ granted: false, reason: "ip_burst" });
  });

  it("refuses a referee minted on the referrer's own machine", async () => {
    getSignupIpForUser.mockImplementation(async () => "10.0.0.7");
    expect(await claimReferralForUser(2, 1)).toEqual({ granted: false, reason: "self_device" });
  });

  it("maps a record-time replay to already_referred", async () => {
    recordReferralEvent.mockResolvedValue({ ok: false, reason: "already_referred" });
    expect(await claimReferralForUser(2, 1)).toEqual({ granted: false, reason: "already_referred" });
  });
});
