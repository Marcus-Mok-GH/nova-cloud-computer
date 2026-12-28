import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN_DAILY_CREDITS, BASE_DAILY_USAGE_UNITS, DEFAULT_DAILY_CREDITS, PLUS_DAILY_CREDITS, PRO_DAILY_CREDITS, calculateInferenceCredits, dailyCreditClaimAllowed, getDailyCreditPolicyForAccount, getDailyUsageLimitForPlan, getTokenCreditRates } from "./credits";

describe("plan-aware daily credit policy", () => {
  it("grants a $5.00 daily usage budget on the 1x tier, scaled by plan", () => {
    // One ledger unit is one cent of upstream cost: $5.00 = 500 units, and
    // the plan multipliers scale it to $7.50 (Plus) and $10.00 (Pro).
    expect(BASE_DAILY_USAGE_UNITS).toBe(500);
    expect(getDailyUsageLimitForPlan("free")).toBe(500);
    expect(getDailyUsageLimitForPlan("plus")).toBe(750);
    expect(getDailyUsageLimitForPlan("paid")).toBe(1_000);
  });

  it("gives free accounts the default allocation", () => {
    expect(getDailyCreditPolicyForAccount("user", "free")).toEqual({ region: "global", dailyCredits: DEFAULT_DAILY_CREDITS, unlimited: false });
  });

  it("raises the allowance for Plus", () => {
    expect(getDailyCreditPolicyForAccount("user", "plus")).toEqual({ region: "global", dailyCredits: PLUS_DAILY_CREDITS, unlimited: false });
  });

  it("raises the allowance for Pro", () => {
    expect(getDailyCreditPolicyForAccount("user", "paid")).toEqual({ region: "global", dailyCredits: PRO_DAILY_CREDITS, unlimited: false });
  });

  it("keeps admins at least at the admin allocation", () => {
    expect(getDailyCreditPolicyForAccount("admin", "free").dailyCredits).toBe(ADMIN_DAILY_CREDITS);
    expect(getDailyCreditPolicyForAccount("admin", "plus").dailyCredits).toBe(PLUS_DAILY_CREDITS);
  });

  it("marks developers unlimited regardless of plan", () => {
    expect(getDailyCreditPolicyForAccount("developer", "paid")).toEqual({ region: "global", dailyCredits: null, unlimited: true });
  });
});

describe("temporary-email accounts draw no daily credits", () => {
  it("gives a throwaway standard account nothing, whatever its plan", () => {
    expect(getDailyCreditPolicyForAccount("user", "free", "global", { disposableEmail: true })).toEqual({ region: "global", dailyCredits: 0, unlimited: false });
    expect(getDailyCreditPolicyForAccount("user", "paid", "global", { disposableEmail: true })).toEqual({ region: "global", dailyCredits: 0, unlimited: false });
  });

  it("does not let a throwaway account inherit an admin allocation", () => {
    expect(getDailyCreditPolicyForAccount("admin", "free", "global", { disposableEmail: true }).dailyCredits).toBe(0);
  });

  it("leaves the pinned developer unlimited", () => {
    expect(getDailyCreditPolicyForAccount("developer", "free", "global", { disposableEmail: true })).toEqual({ region: "global", dailyCredits: null, unlimited: true });
  });

  it("does not let a zero-allowance account claim a first credit of the day", () => {
    expect(dailyCreditClaimAllowed({ unlimited: false, dailyCredits: 0 })).toBe(false);
    expect(dailyCreditClaimAllowed({ unlimited: false, dailyCredits: 500 })).toBe(true);
    expect(dailyCreditClaimAllowed({ unlimited: true, dailyCredits: null })).toBe(true);
  });

  it("leaves lasting addresses on the normal ladder", () => {
    expect(getDailyCreditPolicyForAccount("user", "free", "global", { disposableEmail: false }).dailyCredits).toBe(DEFAULT_DAILY_CREDITS);
  });
});

describe("credit usage pricing", () => {
  const originalRates = process.env.NOVA_CREDIT_RATES_JSON;

  beforeEach(() => {
    // Built-in route-price assertions must not inherit an operator override
    // from the test environment; the afterEach below restores it.
    delete process.env.NOVA_CREDIT_RATES_JSON;
  });

  afterEach(() => {
    if (originalRates === undefined) delete process.env.NOVA_CREDIT_RATES_JSON;
    else process.env.NOVA_CREDIT_RATES_JSON = originalRates;
  });

  it("keeps a one-credit floor when providers omit usage", () => {
    expect(calculateInferenceCredits("testco/test-model", null)).toBe(1);
    expect(calculateInferenceCredits("testco/test-model", { total_tokens: 0 })).toBe(1);
  });

  it("charges configured input and output token rates", () => {
    process.env.NOVA_CREDIT_RATES_JSON = JSON.stringify({
      "testco/test-model": { inputCreditsPerMillionTokens: 100, outputCreditsPerMillionTokens: 300 },
    });
    expect(getTokenCreditRates("testco/test-model")).toEqual({
      inputCreditsPerMillionTokens: 100,
      outputCreditsPerMillionTokens: 300,
    });
    expect(calculateInferenceCredits("testco/test-model", { prompt_tokens: 10_000, completion_tokens: 1_000, total_tokens: 11_000 })).toBe(2);
  });

  it("prices models at their serving route's per-million-token prices", () => {
    // Anthropic list prices via LLMFlux: Opus $4/$20, Sonnet $2/$10 per 1M.
    expect(getTokenCreditRates("claude-opus-5-5")).toEqual({
      inputCreditsPerMillionTokens: 400,
      outputCreditsPerMillionTokens: 2_000,
    });
    expect(getTokenCreditRates("claude-sonnet-5-6")).toEqual({
      inputCreditsPerMillionTokens: 200,
      outputCreditsPerMillionTokens: 1_000,
    });
    // The same token counts burn in proportion to route cost: Opus costs
    // exactly double Sonnet, and both dwarf the cheap Pollinations routes.
    const usage = { prompt_tokens: 100_000, completion_tokens: 10_000, total_tokens: 110_000 };
    expect(calculateInferenceCredits("claude-opus-5-5", usage)).toBe(60);
    expect(calculateInferenceCredits("claude-sonnet-5-6", usage)).toBe(30);
    expect(calculateInferenceCredits("x-ai/grok-4.7", usage)).toBe(20);
    expect(calculateInferenceCredits("deepseek/deepseek-v4.1-flash-1017", usage)).toBe(4);
    expect(calculateInferenceCredits("openai/gpt-6-luna", usage)).toBe(2);
  });

  it("prices the same model differently per serving route", () => {
    // GPT-6 Luna on Pollinations ($0.075/$0.375) vs Coarena list ($0.10/$0.50).
    expect(getTokenCreditRates("openai/gpt-6-luna")).toEqual({
      inputCreditsPerMillionTokens: 7.5,
      outputCreditsPerMillionTokens: 37.5,
    });
    expect(getTokenCreditRates("gpt-6-luna")).toEqual({
      inputCreditsPerMillionTokens: 10,
      outputCreditsPerMillionTokens: 50,
    });
  });

  it("settles unpriced models at the standard default rate", () => {
    expect(getTokenCreditRates("testco/custom-model")).toEqual({
      inputCreditsPerMillionTokens: 100,
      outputCreditsPerMillionTokens: 300,
    });
    expect(calculateInferenceCredits("testco/custom-model", { prompt_tokens: 10_000, completion_tokens: 1_000, total_tokens: 11_000 })).toBe(2);
  });

  it("lets an env override replace a built-in route price wholesale", () => {
    process.env.NOVA_CREDIT_RATES_JSON = JSON.stringify({
      "claude-opus-5-5": { inputCreditsPerMillionTokens: 100 },
    });
    // The omitted output field falls back to the standard default (300),
    // not to the built-in Anthropic list output price (2,000).
    expect(getTokenCreditRates("claude-opus-5-5")).toEqual({
      inputCreditsPerMillionTokens: 100,
      outputCreditsPerMillionTokens: 300,
    });
  });

  it("lets an env default entry override every built-in route price", () => {
    process.env.NOVA_CREDIT_RATES_JSON = JSON.stringify({
      default: { inputCreditsPerMillionTokens: 50, outputCreditsPerMillionTokens: 150 },
    });
    expect(getTokenCreditRates("claude-sonnet-5-6")).toEqual({
      inputCreditsPerMillionTokens: 50,
      outputCreditsPerMillionTokens: 150,
    });
    expect(calculateInferenceCredits("claude-sonnet-5-6", { prompt_tokens: 100_000, completion_tokens: 10_000 })).toBe(7);
  });
});
