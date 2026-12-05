import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which ledger a request is charged to.
 *
 * Nova has exactly one: today's usage limit. There are no bought bundles and
 * no savings balances left to fall back to, so a request either draws from the
 * daily allowance or is refused with `usage_exhausted`.
 */
const claimDailyCreditForUser = vi.fn();
const settleDailyCreditUsageForUser = vi.fn(async () => ({}));
const claimInferenceRequestForUser = vi.fn(async () => ({ usedRequests: 1 }));
const getInferenceAllowanceForUser = vi.fn(async () => ({ usedRequests: 0 }));

vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  getModelAccessForUser: vi.fn(async () => "pro"),
  claimDailyCreditForUser,
  settleDailyCreditUsageForUser,
  claimInferenceRequestForUser,
  getInferenceAllowanceForUser,
  getChatModelForUser: vi.fn(async () => null),
  setChatModelForUser: vi.fn(),
  getUserRole: vi.fn(async () => "user"),
}));

vi.mock("./credits", async () => {
  const actual = await vi.importActual<typeof import("./credits")>("./credits");
  return {
    ...actual,
    calculateInferenceCredits: vi.fn(() => 5),
  };
});

const { completeWithAiGateway } = await import("./aiGateway");

/** A `/models` health probe, then the completion itself. */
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
  // The gateway's readiness probe is a successful /models round-trip, so the
  // fake fetch must answer that as well as the completion.
  process.env.POLLINATIONS_API_KEY = "sk_" + "k".repeat(40);
  process.env.POLLINATIONS_GATEWAY_URL = "";
  global.fetch = vi.fn(async (url: string | URL) =>
    String(url).includes("/models") ? ({ ok: true, json: async () => ({ data: [] }), text: async () => "" } as unknown as Response) : gatewayResponse()
  ) as unknown as typeof fetch;
});

describe("usage funding source", () => {
  it("charges today's usage limit and settles there", async () => {
    claimDailyCreditForUser.mockResolvedValue({ usedCredits: 1, allocatedCredits: 5_000 });
    await completeWithAiGateway(1, "hello", undefined, undefined, 1_000);
    expect(settleDailyCreditUsageForUser).toHaveBeenCalled();
  });

  it("refuses the request when the daily usage limit is spent", async () => {
    claimDailyCreditForUser.mockResolvedValue(undefined);
    await expect(completeWithAiGateway(1, "hello", undefined, undefined, 1_000)).rejects.toMatchObject({
      kind: "usage_exhausted",
    });
    // Nothing was served, so nothing may be settled.
    expect(settleDailyCreditUsageForUser).not.toHaveBeenCalled();
  });

  it("does not charge a request that fails before the model answers", async () => {
    claimDailyCreditForUser.mockResolvedValue({ usedCredits: 1, allocatedCredits: 5_000 });
    global.fetch = vi.fn(async (url: string | URL) =>
      String(url).includes("/models")
        ? ({ ok: true, json: async () => ({ data: [] }), text: async () => "" } as unknown as Response)
        : ({ ok: false, status: 500, text: async () => "upstream exploded" } as unknown as Response)
    ) as unknown as typeof fetch;
    await expect(completeWithAiGateway(1, "hello", undefined, undefined, 1_000)).rejects.toBeTruthy();
    expect(settleDailyCreditUsageForUser).not.toHaveBeenCalled();
  });
});
