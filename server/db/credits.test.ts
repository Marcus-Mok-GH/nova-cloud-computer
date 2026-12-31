/**
 * Unit tests for the Nova plan entitlement predicates. `hasProAccessForUser`
 * gates every Pro feature: an active paid plan OR a console-operator role.
 * `hasActiveAccessForUser` gates usage itself: a paid or plus plan, an
 * operator role, or a standard account still inside its 14-day trial.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { TEST_ACCOUNT_OPEN_ID } from "@shared/const";
import { dailyCredits, userSubscriptions, users } from "../../drizzle/schema";
import { BASE_DAILY_USAGE_UNITS, DEFAULT_DAILY_CREDITS, type CreditRole } from "../credits";

const { getUserRole } = vi.hoisted(() => ({
  getUserRole: vi.fn(async (): Promise<CreditRole> => "user"),
}));
/** Rows for the userSubscriptions select; everything else the fake serves. */
let subscriptionRows: unknown[] = [];
/** Rows for the users select (the free-trial window is measured from createdAt). */
let userRows: unknown[] = [];
let dailyCreditRows: unknown[] = [];
const fakeDb = {
  execute: vi.fn(),
  select: () => ({
    from: (table: unknown) => ({
      where: () => ({
        limit: async () => (table === userSubscriptions ? subscriptionRows : table === users ? userRows : table === dailyCredits ? dailyCreditRows : []),
      }),
    }),
  }),
};

vi.mock("./core", () => ({ requireDb: async () => fakeDb }));
vi.mock("./users", () => ({ getUserRole, getUserEmailForUser: async () => "test@mailinator.com" }));
vi.mock("./workspace", () => ({ getOrCreateWorkspace: vi.fn(async () => ({ id: 10 })) }));
vi.mock("./usageBoosts", () => ({ getActiveBoostMultiplierForUser: async () => null }));
vi.mock("./referrals", () => ({ getReferralBonusPoolForUser: async () => ({ totalUnits: 0, usedUnits: 0, remainingUnits: 0 }) }));

beforeEach(() => {
  vi.clearAllMocks();
  getUserRole.mockResolvedValue("user");
  subscriptionRows = [];
  userRows = [];
  dailyCreditRows = [];
  fakeDb.execute.mockReset();
});

const {
  claimDailyCreditForUser,
  claimInferenceRequestForUser,
  getDailyCreditStatusForUser,
  getModelAccessForUser,
  getSubscriptionForUser,
  hasActiveAccessForUser,
  hasProAccessForUser,
  isFreeTrialActiveForUser,
  settleDailyCreditOverflowForUser,
  settleDailyCreditUsageForUser,
} = await import("./credits");
const { getOrCreateWorkspace } = await import("./workspace");
const dialect = new PgDialect();

describe("built-in test account entitlements", () => {
  beforeEach(() => {
    userRows = [{ openId: TEST_ACCOUNT_OPEN_ID, createdAt: new Date(0) }];
    subscriptionRows = [{ plan: "free", status: "cancelled" }];
  });

  it("keeps a synthetic active Pro plan despite a cancelled subscription and expired trial", async () => {
    await expect(getSubscriptionForUser(1)).resolves.toEqual({ plan: "paid", status: "active", provider: "test_account", currentPeriodEnd: null, cancelAtPeriodEnd: false, whopCheckoutConfigId: null });
    await expect(getModelAccessForUser(1)).resolves.toBe("pro");
    await expect(hasProAccessForUser(1)).resolves.toBe(true);
    await expect(hasActiveAccessForUser(1)).resolves.toBe(true);
    expect(getUserRole).not.toHaveBeenCalled();
  });

  it("reports developer-style unlimited usage even above the paid allowance with a disposable email", async () => {
    dailyCreditRows = [{ usedCredits: 1_000_000, inputTokens: 200, outputTokens: 300 }];
    await expect(getDailyCreditStatusForUser(1)).resolves.toMatchObject({ plan: "paid", unlimited: true, dailyCredits: null, multiplier: null, usedCredits: 1_000_000, usageLimitUnits: null, usageUsedUnits: 1_000_000, usagePercent: null, remainingCredits: null, inputTokens: 200, outputTokens: 300 });
  });

  it("claims daily credits through the same uncapped ledger path as a developer", async () => {
    fakeDb.execute.mockResolvedValue({ rows: [{ usedCredits: 1_000_001, allocatedCredits: DEFAULT_DAILY_CREDITS }] });
    await expect(claimDailyCreditForUser(1)).resolves.toEqual({ usedCredits: 1_000_001, allocatedCredits: DEFAULT_DAILY_CREDITS });
    const testAccountQuery = dialect.sqlToQuery(fakeDb.execute.mock.calls[0][0]);
    expect(testAccountQuery.sql).not.toContain('WHERE "daily_credits"."usedCredits"');
    userRows = [{ openId: "developer" }];
    getUserRole.mockResolvedValue("developer");
    await claimDailyCreditForUser(1);
    expect(dialect.sqlToQuery(fakeDb.execute.mock.calls[1][0])).toEqual(testAccountQuery);
  });

  it.each([null, 1, 0, -1, 1.5, NaN])("claims inference without a ledger write or workspace lookup for cap %s", async cap => {
    await expect(claimInferenceRequestForUser(1, cap)).resolves.toEqual({ usedRequests: 0 });
    expect(fakeDb.execute).not.toHaveBeenCalled();
    expect(getOrCreateWorkspace).not.toHaveBeenCalled();
  });

  it("settles usage and overflow without enforcing an allowance", async () => {
    fakeDb.execute.mockResolvedValue({ rows: [{ usedCredits: 2_000_000, inputTokens: 20, outputTokens: 30 }] });
    await expect(settleDailyCreditUsageForUser(1, 1_000_000, { prompt_tokens: 20, completion_tokens: 30 })).resolves.toEqual({ usedCredits: 2_000_000, inputTokens: 20, outputTokens: 30 });
    await expect(settleDailyCreditOverflowForUser(1, 1_000_000, {})).resolves.toEqual({ usedCredits: 2_000_000 });
    for (const [query] of fakeDb.execute.mock.calls) {
      expect(dialect.sqlToQuery(query).sql).not.toContain('WHERE "daily_credits"."usedCredits"');
    }
  });
});

describe("standard user usage regression", () => {
  beforeEach(() => {
    userRows = [{ openId: "ordinary_user", createdAt: new Date(0) }];
  });

  it("preserves the free plan and denies access after the trial", async () => {
    await expect(getSubscriptionForUser(2)).resolves.toEqual({ plan: "free", status: "inactive", provider: "whop", currentPeriodEnd: null, cancelAtPeriodEnd: false, whopCheckoutConfigId: null });
    await expect(getModelAccessForUser(2)).resolves.toBe("free");
    await expect(hasActiveAccessForUser(2)).resolves.toBe(false);
  });

  it("keeps disposable-email users limited and denies their daily claim", async () => {
    await expect(getDailyCreditStatusForUser(2)).resolves.toMatchObject({ plan: "free", unlimited: false, dailyCredits: BASE_DAILY_USAGE_UNITS });
    await expect(claimDailyCreditForUser(2)).resolves.toBeUndefined();
    expect(fakeDb.execute).not.toHaveBeenCalled();
  });

  it("continues to enforce inference caps in SQL and rejects invalid caps", async () => {
    fakeDb.execute.mockResolvedValue({ rows: [] });
    await expect(claimInferenceRequestForUser(2, 1)).resolves.toBeUndefined();
    expect(dialect.sqlToQuery(fakeDb.execute.mock.calls[0][0]).sql).toContain('WHERE "mistral_inference_allowances"."usedRequests" <');
    await expect(claimInferenceRequestForUser(2, 0)).resolves.toBeUndefined();
    expect(fakeDb.execute).toHaveBeenCalledTimes(1);
  });
});

describe("hasProAccessForUser", () => {
  it("grants Pro access to an admin role without any subscription", async () => {
    getUserRole.mockResolvedValue("admin");
    subscriptionRows = [];
    await expect(hasProAccessForUser(1)).resolves.toBe(true);
  });

  it("grants Pro access to a developer role without any subscription", async () => {
    getUserRole.mockResolvedValue("developer");
    subscriptionRows = [];
    await expect(hasProAccessForUser(2)).resolves.toBe(true);
  });

  it("denies a standard user on a free plan", async () => {
    getUserRole.mockResolvedValue("user");
    subscriptionRows = [];
    await expect(hasProAccessForUser(3)).resolves.toBe(false);
  });

  it("grants a standard user with an active paid subscription", async () => {
    getUserRole.mockResolvedValue("user");
    subscriptionRows = [
      {
        plan: "paid",
        status: "active",
        provider: "whop",
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        cancelAtPeriodEnd: false,
        whopCheckoutConfigId: null,
      },
    ];
    await expect(hasProAccessForUser(4)).resolves.toBe(true);
  });

  it("a Plus subscription is not Pro access", async () => {
    getUserRole.mockResolvedValue("user");
    subscriptionRows = [
      {
        plan: "plus",
        status: "active",
        provider: "whop",
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        cancelAtPeriodEnd: false,
        whopCheckoutConfigId: null,
      },
    ];
    await expect(hasProAccessForUser(6)).resolves.toBe(false);
  });
});

describe("getModelAccessForUser", () => {
  it("reads Pro for a console-operator role", async () => {
    getUserRole.mockResolvedValue("admin");
    subscriptionRows = [];
    await expect(getModelAccessForUser(1)).resolves.toBe("pro");
  });

  it("reads Pro for a paid plan and Plus for a Plus plan", async () => {
    getUserRole.mockResolvedValue("user");
    subscriptionRows = [
      {
        plan: "paid",
        status: "active",
        provider: "whop",
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        cancelAtPeriodEnd: false,
        whopCheckoutConfigId: null,
      },
    ];
    await expect(getModelAccessForUser(2)).resolves.toBe("pro");
    subscriptionRows = [
      {
        plan: "plus",
        status: "active",
        provider: "whop",
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        cancelAtPeriodEnd: false,
        whopCheckoutConfigId: null,
      },
    ];
    await expect(getModelAccessForUser(3)).resolves.toBe("plus");
  });

  it("reads free without an active subscription", async () => {
    getUserRole.mockResolvedValue("user");
    subscriptionRows = [];
    await expect(getModelAccessForUser(4)).resolves.toBe("free");
  });
});

describe("getSubscriptionForUser tier mapping", () => {
  it("reports plus for an active plus subscription", async () => {
    subscriptionRows = [
      {
        plan: "plus",
        status: "active",
        provider: "whop",
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        cancelAtPeriodEnd: false,
        whopCheckoutConfigId: null,
      },
    ];
    await expect(getSubscriptionForUser(1)).resolves.toMatchObject({ plan: "plus" });
  });

  it("reports free once the plus period has ended", async () => {
    subscriptionRows = [
      {
        plan: "plus",
        status: "active",
        provider: "whop",
        currentPeriodEnd: new Date(Date.now() - 86_400_000),
        cancelAtPeriodEnd: false,
        whopCheckoutConfigId: null,
      },
    ];
    await expect(getSubscriptionForUser(2)).resolves.toMatchObject({ plan: "free" });
  });

  it("reports paid for an active Pro subscription", async () => {
    subscriptionRows = [
      {
        plan: "paid",
        status: "active",
        provider: "whop",
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        cancelAtPeriodEnd: false,
        whopCheckoutConfigId: null,
      },
    ];
    await expect(getSubscriptionForUser(3)).resolves.toMatchObject({ plan: "paid" });
  });
});

describe("isFreeTrialActiveForUser", () => {
  it("is active inside the 14-day window from account creation", async () => {
    userRows = [{ createdAt: new Date(Date.now() - 3 * 86_400_000) }];
    await expect(isFreeTrialActiveForUser(1)).resolves.toBe(true);
  });

  it("is active on the last day of the window", async () => {
    userRows = [{ createdAt: new Date(Date.now() - 13 * 86_400_000) }];
    await expect(isFreeTrialActiveForUser(2)).resolves.toBe(true);
  });

  it("is inactive once the 14-day window has passed", async () => {
    userRows = [{ createdAt: new Date(Date.now() - 15 * 86_400_000) }];
    await expect(isFreeTrialActiveForUser(3)).resolves.toBe(false);
  });

  it("stays active when the user row is missing (fail open, never lock someone out of data)", async () => {
    userRows = [];
    await expect(isFreeTrialActiveForUser(4)).resolves.toBe(true);
  });
});

describe("hasActiveAccessForUser", () => {
  // Usage entitlement: Pro access (a paid plan or an operator role) OR a
  // still-open 14-day free trial on a standard account.
  it("lets a fresh standard account use Nova inside the trial", async () => {
    getUserRole.mockResolvedValue("user");
    subscriptionRows = [];
    userRows = [{ createdAt: new Date(Date.now() - 86_400_000) }];
    await expect(hasActiveAccessForUser(1)).resolves.toBe(true);
  });

  it("ends when the trial window closes and no plan was bought", async () => {
    getUserRole.mockResolvedValue("user");
    subscriptionRows = [];
    userRows = [{ createdAt: new Date(Date.now() - 15 * 86_400_000) }];
    await expect(hasActiveAccessForUser(2)).resolves.toBe(false);
  });

  it("a paid plan overrides an expired trial", async () => {
    getUserRole.mockResolvedValue("user");
    subscriptionRows = [
      {
        plan: "paid",
        status: "active",
        provider: "whop",
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        cancelAtPeriodEnd: false,
        whopCheckoutConfigId: null,
      },
    ];
    userRows = [{ createdAt: new Date(Date.now() - 400 * 86_400_000) }];
    await expect(hasActiveAccessForUser(3)).resolves.toBe(true);
  });

  it("a Plus plan keeps an old account usable after its trial would have closed", async () => {
    getUserRole.mockResolvedValue("user");
    subscriptionRows = [
      {
        plan: "plus",
        status: "active",
        provider: "whop",
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        cancelAtPeriodEnd: false,
        whopCheckoutConfigId: null,
      },
    ];
    userRows = [{ createdAt: new Date(Date.now() - 400 * 86_400_000) }];
    await expect(hasActiveAccessForUser(6)).resolves.toBe(true);
  });

  it("a lapsed plan leaves an old account locked: the trial was spent long ago", async () => {
    getUserRole.mockResolvedValue("user");
    subscriptionRows = [
      {
        plan: "paid",
        status: "cancelled",
        provider: "whop",
        currentPeriodEnd: new Date(Date.now() - 86_400_000),
        cancelAtPeriodEnd: true,
        whopCheckoutConfigId: null,
      },
    ];
    userRows = [{ createdAt: new Date(Date.now() - 400 * 86_400_000) }];
    await expect(hasActiveAccessForUser(4)).resolves.toBe(false);
  });

  it("an operator role keeps access forever, trial clock ignored", async () => {
    getUserRole.mockResolvedValue("developer");
    subscriptionRows = [];
    userRows = [{ createdAt: new Date(Date.now() - 400 * 86_400_000) }];
    await expect(hasActiveAccessForUser(5)).resolves.toBe(true);
  });
});
