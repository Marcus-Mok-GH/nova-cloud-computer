/**
 * Central policy for Nova usage.
 *
 * Users are sold USAGE, not a credit balance: a plan grants a daily usage
 * limit and a higher tier grants a multiple of that limit (1x, 1.5x, 2x). The
 * ledger below still stores integer units and the per-token rates below are
 * unchanged - only the vocabulary and the allowance ladder changed.
 */
export const CREDIT_VALUE_CENTS = 1;

/**
 * The daily usage limit the 1x tier grants, in internal ledger units. Every
 * paid tier is this number multiplied by its plan multiplier, so the usage
 * ladder stays a single arithmetic rule.
 */
export const BASE_DAILY_USAGE_UNITS = 5_000;

/** The usage multiplier each plan tier grants. */
export const USAGE_PLAN_MULTIPLIERS: Record<PlanTier, number> = {
  free: 1,
  plus: 1.5,
  paid: 2,
};

/** Legacy internal aliases for the 1x allowance (used as ledger fallbacks). */
export const DEFAULT_DAILY_CREDITS = BASE_DAILY_USAGE_UNITS;
/** Plus (1.5x) allowance, replenished every UTC day. */
export const PLUS_DAILY_CREDITS = Math.round(BASE_DAILY_USAGE_UNITS * USAGE_PLAN_MULTIPLIERS.plus);
/** Pro (2x) allowance, replenished every UTC day. */
export const PRO_DAILY_CREDITS = Math.round(BASE_DAILY_USAGE_UNITS * USAGE_PLAN_MULTIPLIERS.paid);
/** Admins get elevated usage: the 1.5x allowance even on the free tier. */
export const ADMIN_DAILY_CREDITS = PLUS_DAILY_CREDITS;
export const DEFAULT_CREDIT_REGION = "global";
export const MINIMUM_INFERENCE_CREDITS = 1;
/**
 * The free plan is a trial, not a forever tier: a standard account (no paid
 * plan, no console-operator role) can use Nova for this many days from the
 * moment the account was created, after which it must upgrade.
 */
export const FREE_TRIAL_DAYS = 14;

/** Role names as stored in the `user_role` enum, ordered from lowest to highest privilege. */
export type CreditRole = "user" | "admin" | "developer";

/**
 * A developer has unlimited Nova usage. The stored allocation for a
 * developer's ledger row only needs a value to satisfy the not-null column; it
 * is never compared against usage because unlimited claims skip the cap.
 */
export const UNLIMITED_CREDITS_ALLOCATION = 1_000_000_000;

export type InferenceTokenUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
} | null | undefined;

export type TokenCreditRates = {
  inputCreditsPerMillionTokens: number;
  outputCreditsPerMillionTokens: number;
};

const DAILY_CREDITS_BY_REGION: Record<string, number> = {
  global: BASE_DAILY_USAGE_UNITS,
};

// One internal unit equals one cent. Override these defaults with
// NOVA_CREDIT_RATES_JSON when the provider's current per-model prices are
// known. Internal pricing: a user's usage is costed at exactly these rates no
// matter which usage multiplier their plan holds.
const DEFAULT_TOKEN_CREDIT_RATES: TokenCreditRates = {
  inputCreditsPerMillionTokens: 100,
  outputCreditsPerMillionTokens: 300,
};

function positiveInteger(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function validRate(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Optional JSON keyed by model ID, with a default entry for unmatched models. */
export function getTokenCreditRates(modelId?: string): TokenCreditRates {
  const fallback = DEFAULT_TOKEN_CREDIT_RATES;
  const raw = process.env.NOVA_CREDIT_RATES_JSON?.trim();
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const candidate = (modelId && parsed[modelId]) ?? parsed.default;
    if (!candidate || typeof candidate !== "object") return fallback;
    const rates = candidate as Record<string, unknown>;
    return {
      inputCreditsPerMillionTokens: validRate(rates.inputCreditsPerMillionTokens, fallback.inputCreditsPerMillionTokens),
      outputCreditsPerMillionTokens: validRate(rates.outputCreditsPerMillionTokens, fallback.outputCreditsPerMillionTokens),
    };
  } catch {
    return fallback;
  }
}

export function getDailyCreditPolicy(region = DEFAULT_CREDIT_REGION) {
  const normalized = region.trim().toLowerCase() || DEFAULT_CREDIT_REGION;
  return { region: normalized, dailyCredits: DAILY_CREDITS_BY_REGION[normalized] ?? BASE_DAILY_USAGE_UNITS };
}

/** The daily usage limit a plan grants, regardless of role. */
export function getDailyUsageLimitForPlan(plan: PlanTier) {
  return Math.round(BASE_DAILY_USAGE_UNITS * USAGE_PLAN_MULTIPLIERS[plan]);
}

/** Backwards-compatible name for the plan allowance resolver. */
export function getDailyCreditPolicyForPlan(plan: PlanTier) {
  return getDailyUsageLimitForPlan(plan);
}

/**
 * Daily usage policy for an account: the plan sets the limit and the role
 * only elevates it (admins get at least the elevated allowance, developers are
 * unlimited).
 *
 * A temporary/disposable mailbox draws nothing: we cannot tell one day's
 * burner from the next, so a fresh allowance per address is a free inference
 * spigot. The check comes BEFORE the role elevation so a throwaway account
 * cannot inherit an admin allocation, and AFTER the developer branch because
 * that rank is pinned to one real address.
 */
export function getDailyCreditPolicyForAccount(
  role: CreditRole,
  plan: PlanTier,
  region = DEFAULT_CREDIT_REGION,
  account: { disposableEmail?: boolean } = {}
) {
  const base = getDailyCreditPolicy(region);
  if (role === "developer") return { region: base.region, dailyCredits: null, unlimited: true } as const;
  if (account.disposableEmail) return { region: base.region, dailyCredits: 0, unlimited: false } as const;
  const planDaily = getDailyUsageLimitForPlan(plan);
  if (role === "admin") return { region: base.region, dailyCredits: Math.max(ADMIN_DAILY_CREDITS, planDaily), unlimited: false } as const;
  return { region: base.region, dailyCredits: planDaily, unlimited: false } as const;
}

/** False when a first INSERT would mint usage against a zero allowance. */
export function dailyCreditClaimAllowed(policy: {
  unlimited: boolean;
  dailyCredits: number | null;
}): boolean {
  return policy.unlimited || (policy.dailyCredits ?? 0) > 0;
}

/** Usage resets at UTC midnight. */
export function getCreditDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

/** The instant the current usage day resets (next UTC midnight). */
export function getUsageResetAt(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

/** Converts provider-reported usage into whole internal units, with a one-unit floor. */
export function calculateInferenceCredits(modelId: string | undefined, usage: InferenceTokenUsage) {
  const promptTokens = positiveInteger(usage?.prompt_tokens);
  const completionTokens = positiveInteger(usage?.completion_tokens);
  const totalTokens = positiveInteger(usage?.total_tokens);
  const inputTokens = promptTokens || Math.max(0, totalTokens - completionTokens);
  const outputTokens = completionTokens || Math.max(0, totalTokens - inputTokens);
  if (inputTokens === 0 && outputTokens === 0) return MINIMUM_INFERENCE_CREDITS;
  const rates = getTokenCreditRates(modelId);
  const rawCredits = (inputTokens * rates.inputCreditsPerMillionTokens + outputTokens * rates.outputCreditsPerMillionTokens) / 1_000_000;
  return Math.max(MINIMUM_INFERENCE_CREDITS, Math.ceil(rawCredits));
}

/* ------------------------------------------------------------------------- *
 * Plans
 *
 * Every tier draws from the same daily usage ledger, replenished at UTC
 * midnight. A tier is a usage MULTIPLIER: 1x for the free trial, 1.5x for
 * Plus, 2x for Pro. Prices scale proportionally with the multiplier, so the
 * price per unit of usage is identical on every tier.
 * ------------------------------------------------------------------------- */

/** Price of one usage unit per month, in cents (SGD). */
export const USAGE_UNIT_PRICE_CENTS = 499;

/** Price of the Plus subscription (1.5x usage), in cents (SGD). */
export const PLUS_PLAN_PRICE_CENTS = Math.round(USAGE_UNIT_PRICE_CENTS * USAGE_PLAN_MULTIPLIERS.plus);

/** Price of the Pro subscription (2x usage), in cents (SGD). */
export const PAID_PLAN_PRICE_CENTS = Math.round(USAGE_UNIT_PRICE_CENTS * USAGE_PLAN_MULTIPLIERS.paid);

export const PAID_PLAN_CURRENCY = "sgd";

export type PlanTier = "free" | "plus" | "paid";

/** The usage tiers the billing page offers, resolved from the single ladder. */
export function usagePlanCatalogue() {
  return [
    {
      plan: "free" as const,
      multiplier: USAGE_PLAN_MULTIPLIERS.free,
      priceCents: 0,
      dailyLimitUnits: getDailyUsageLimitForPlan("free"),
    },
    {
      plan: "plus" as const,
      multiplier: USAGE_PLAN_MULTIPLIERS.plus,
      priceCents: PLUS_PLAN_PRICE_CENTS,
      dailyLimitUnits: getDailyUsageLimitForPlan("plus"),
    },
    {
      plan: "paid" as const,
      multiplier: USAGE_PLAN_MULTIPLIERS.paid,
      priceCents: PAID_PLAN_PRICE_CENTS,
      dailyLimitUnits: getDailyUsageLimitForPlan("paid"),
    },
  ];
}
