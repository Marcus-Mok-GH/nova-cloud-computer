import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";

/**
 * The referral tRPC procedures: the page's summary (link, slots, referred
 * accounts, bonus pool) and the one-time claim a fresh account makes after
 * signing in through someone's link.
 */

const getReferralSummaryForUser = vi.fn();
const claimReferralForUser = vi.fn();
const referralLinkForUser = vi.fn((ownerId: number, base: string) => `${base}/?ref=${ownerId}`);

vi.mock("./db", () => ({
  getReferralSummaryForUser,
}));
vi.mock("./referralClaim", () => ({
  claimReferralForUser,
  referralLinkForUser,
}));

const { appRouter } = await import("./routers");

function contextFor(user: TrpcContext["user"]): TrpcContext {
  return { user, req: { protocol: "https", headers: {} } as TrpcContext["req"], res: {} as TrpcContext["res"], banned: false, disposableRejected: false };
}
function userRow(id: number): NonNullable<TrpcContext["user"]> {
  return {
    id,
    openId: `user-${id}`,
    name: `User ${id}`,
    email: `user${id}@example.com`,
    loginMethod: "test",
    role: "user",
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
  } as NonNullable<TrpcContext["user"]>;
}

const SUMMARY = {
  slotsUsed: 2,
  slotsTotal: 5,
  wasReferred: false,
  referred: [
    { refereeId: 30, email: "friend@example.com", createdAt: "2026-12-01T00:00:00.000Z" },
    { refereeId: 31, email: "friend2@example.com", createdAt: "2026-12-02T00:00:00.000Z" },
  ],
  bonus: { totalUnits: 5000, usedUnits: 1000, remainingUnits: 4000 },
};

beforeEach(() => {
  vi.clearAllMocks();
  getReferralSummaryForUser.mockResolvedValue(SUMMARY);
  claimReferralForUser.mockResolvedValue({ granted: true, referralId: 41, refereeBonusUnits: 2500, referrerBonusUnits: 2500 });
});

describe("referral.summary", () => {
  it("reads the account's referral state and its link", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(7)));
    const summary = await caller.referral.summary();
    expect(summary).toMatchObject({
      slotsUsed: 2,
      slotsTotal: 5,
      wasReferred: false,
      referred: SUMMARY.referred,
      bonus: SUMMARY.bonus,
    });
    expect(getReferralSummaryForUser).toHaveBeenCalledWith(7, 5);
    expect(referralLinkForUser).toHaveBeenCalledTimes(1);
    expect(summary.link).toBe(referralLinkForUser.mock.results[0].value);
  });

  it("refuses an anonymous caller", async () => {
    const caller = appRouter.createCaller(contextFor(null));
    await expect(caller.referral.summary()).rejects.toThrow(/please login/i);
  });
});

describe("referral.claim", () => {
  it("passes the caller as referee and the input as referrer", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(2)));
    const outcome = await caller.referral.claim({ referrerId: 1 });
    expect(claimReferralForUser).toHaveBeenCalledWith(2, 1);
    expect(outcome).toEqual({ granted: true, referralId: 41, refereeBonusUnits: 2500, referrerBonusUnits: 2500 });
  });

  it("rejects malformed input", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(2)));
    await expect(caller.referral.claim({ referrerId: 0 })).rejects.toThrow();
    await expect(caller.referral.claim({ referrerId: 4.5 })).rejects.toThrow();
    expect(claimReferralForUser).not.toHaveBeenCalled();
  });

  it("refuses an anonymous caller", async () => {
    const caller = appRouter.createCaller(contextFor(null));
    await expect(caller.referral.claim({ referrerId: 1 })).rejects.toThrow(/please login/i);
  });
});
