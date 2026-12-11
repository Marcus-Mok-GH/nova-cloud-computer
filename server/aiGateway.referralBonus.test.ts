import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Referral bonus funding: a request draws one preflight unit from the
 * account's one-time bonus stack BEFORE the daily allowance, and the settle
 * delta that the stack could not hold overflows to the daily ledger.
 */

const claimDailyCreditForUser = vi.fn();
const settleDailyCreditUsageForUser = vi.fn(async () => ({ usedCredits: 1 }));
const settleDailyCreditOverflowForUser = vi.fn(async () => ({ usedCredits: 1 }));
const claimInferenceRequestForUser = vi.fn(async () => ({ usedRequests: 1 }));
const getInferenceAllowanceForUser = vi.fn(async () => ({ usedRequests: 0 }));
const claimReferralBonusUnitForUser = vi.fn(async () => false);
const settleReferralBonusForUser = vi.fn(async () => 0);

vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  getModelAccessForUser: vi.fn(async () => "pro"),
  claimDailyCreditForUser,
  settleDailyCreditUsageForUser,
  settleDailyCreditOverflowForUser,
  claimInferenceRequestForUser,
  getInferenceAllowanceForUser,
  getChatModelForUser: vi.fn(async () => null),
  setChatModelForUser: vi.fn(),
  getUserRole: vi.fn(async () => "user"),
}));

vi.mock("./db/referrals", () => ({
  claimReferralBonusUnitForUser,
  settleReferralBonusForUser,
}));

vi.mock("./credits", async () => {
  const actual = await vi.importActual<typeof import("./credits")>("./credits");
  return {
    ...actual,
    calculateInferenceCredits: vi.fn(() => 5),
  };
});

const { completeWithAiGateway, AiGatewayClientError } = await import("./aiGateway");

function gatewayResponse() {
  return {
    ok: true,
    json: async () => ({
      choices: [{ message: { content: "hi" } }],
      model: "nova-lite",
      usage: { prompt_tokens: 10, completion_tokens: 20 },
    }),
    text: async () => "",
  } as unknown as Response;
}

beforeEach(() => {
  vi.clearAllMocks();
  claimInferenceRequestForUser.mockResolvedValue({ usedRequests: 1 });
  claimDailyCreditForUser.mockResolvedValue({ usedCredits: 1, allocatedCredits: 5000 });
  claimReferralBonusUnitForUser.mockResolvedValue(false);
  settleReferralBonusForUser.mockResolvedValue(0);
  process.env.POLLINATIONS_API_KEY = "sk_" + "k".repeat(40);
  process.env.POLLINATIONS_GATEWAY_URL = "";
  global.fetch = vi.fn(async (url: string | URL) =>
    String(url).includes("/models")
      ? ({ ok: true, json: async () => ({ data: [] }), text: async () => "" } as unknown as Response)
      : gatewayResponse()
  ) as unknown as typeof fetch;
});

describe("referral bonus funding", () => {
  it("draws the request from the bonus stack before the daily allowance when one is held", async () => {
    claimReferralBonusUnitForUser.mockResolvedValue(true);
    settleReferralBonusForUser.mockResolvedValue(4);

    await completeWithAiGateway(42, "hello");

    // The settle delta is ceil(5) - 1 preflight unit = 4, absorbed fully by
    // the stack: zero units overflow to the daily ledger, but the provider
    // tokens still land there through the zero-unit overflow settle.
    expect(settleReferralBonusForUser).toHaveBeenCalledWith(42, 4);
    expect(settleDailyCreditOverflowForUser).toHaveBeenCalledWith(42, 0, {
      prompt_tokens: 10,
      completion_tokens: 20,
    });
    expect(settleDailyCreditUsageForUser).not.toHaveBeenCalled();
    expect(claimDailyCreditForUser).not.toHaveBeenCalled();
  });

  it("overflows to the daily ledger whatever the stack could not hold", async () => {
    claimReferralBonusUnitForUser.mockResolvedValue(true);
    settleReferralBonusForUser.mockResolvedValue(2);

    await completeWithAiGateway(42, "hello");

    expect(settleReferralBonusForUser).toHaveBeenCalledWith(42, 4);
    expect(settleDailyCreditOverflowForUser).toHaveBeenCalledWith(42, 2, {
      prompt_tokens: 10,
      completion_tokens: 20,
    });
    expect(settleDailyCreditUsageForUser).not.toHaveBeenCalled();
  });

  it("falls back to the daily allowance when no bonus unit is held", async () => {
    await completeWithAiGateway(42, "hello");

    expect(claimDailyCreditForUser).toHaveBeenCalledWith(42);
    expect(settleDailyCreditUsageForUser).toHaveBeenCalledWith(42, 5, {
      prompt_tokens: 10,
      completion_tokens: 20,
    });
    expect(settleReferralBonusForUser).not.toHaveBeenCalled();
    expect(settleDailyCreditOverflowForUser).not.toHaveBeenCalled();
  });

  it("still refuses with usage_exhausted when neither bonus nor daily remains", async () => {
    claimDailyCreditForUser.mockResolvedValue(undefined);

    await expect(completeWithAiGateway(42, "hello")).rejects.toThrow(AiGatewayClientError);
    await expect(completeWithAiGateway(42, "hello")).rejects.toThrow(/usage limit/i);
  });
});
