import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getAllowance = vi.fn(async () => ({ usedRequests: 0, updatedAt: null }));
const claim = vi.fn(async () => ({ usedRequests: 1 }));
const getModelAccess = vi.fn(async (): Promise<"free" | "plus" | "pro"> => "pro");

vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  hasProAccessForUser: vi.fn(async () => true),
  getModelAccessForUser: getModelAccess,
  claimDailyCreditForUser: vi.fn(async () => ({ usedCredits: 1, allocatedCredits: 500 })),
  settleDailyCreditUsageForUser: vi.fn(async () => undefined),
  getActiveCustomModelForUser: vi.fn(async () => null),
  getInferenceAllowanceForUser: getAllowance,
  claimInferenceRequestForUser: claim,
}));

const {
  chatWithAiGateway,
  chatWithPublicAiGateway,
  completeWithAiGateway,
  getAiGatewayStatus,
  listGatewayModels,
  resetAiGatewayHealthCache,
  POLLINATIONS_CHAT_MODEL,
  POLLINATIONS_FALLBACK_MODEL,
  NOVA_ULTRA_CANDIDATE_MODELS,
  NOVA_ULTRA_ROUTER_MODEL,
  novaUltraModelChain,
  AiGatewayClientError,
} = await import("./aiGateway");

const POLLINATIONS_BASE_URL = "https://gen.pollinations.ai/v1";
const MIRROR_URL = "https://token-harbor-mirror.example.com/v1";
const API_KEY = "sk-pollinations_" + "k".repeat(40);
const COARENA_BASE_URL = "https://coarena.ai/api/v1";
const COARENA_KEY = "ca-" + "c".repeat(40);
const NARAROUTER_BASE_URL = "https://router.bynara.id/v1";
const NARAROUTER_KEY = "sk-nry-" + "n".repeat(40);
const LLMFLUX_BASE_URL = "https://api.llmflux.dev/v1";
const LLMFLUX_KEY = "sk-flux-" + "f".repeat(40);

/** The chat-completion model ids sent across every fetch call, in order. */
function postedModels() {
  return (globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit?]> } }).mock.calls
    .filter(call => String(call[0]).includes("/chat/completions"))
    .map(call => (JSON.parse(String(call[1]?.body)) as { model: string }).model);
}

describe("AI gateway client", () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.POLLINATIONS_API_KEY;
  const originalUrl = process.env.POLLINATIONS_GATEWAY_URL;
  const originalFallback = process.env.POLLINATIONS_FALLBACK_MODEL;
  const originalCoarenaKey = process.env.COARENA_API_KEY;
  const originalNararouterKey = process.env.BYNARA_API_KEY_1;
  const originalLlmfluxKey = process.env.LLMFLUX_API_KEY;

  beforeEach(() => {
    delete process.env.POLLINATIONS_API_KEY;
    delete process.env.POLLINATIONS_GATEWAY_URL;
    delete process.env.POLLINATIONS_FALLBACK_MODEL;
    process.env.POLLINATIONS_API_KEY = API_KEY;
    process.env.POLLINATIONS_GATEWAY_URL = MIRROR_URL;
    process.env.COARENA_API_KEY = COARENA_KEY;
    process.env.BYNARA_API_KEY_1 = NARAROUTER_KEY;
    process.env.LLMFLUX_API_KEY = LLMFLUX_KEY;
    getModelAccess.mockResolvedValue("pro");
    getAllowance.mockResolvedValue({ usedRequests: 0, updatedAt: null });
    claim.mockResolvedValue({ usedRequests: 1 });
    resetAiGatewayHealthCache();
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.POLLINATIONS_API_KEY; else process.env.POLLINATIONS_API_KEY = originalKey;
    if (originalUrl === undefined) delete process.env.POLLINATIONS_GATEWAY_URL; else process.env.POLLINATIONS_GATEWAY_URL = originalUrl;
    if (originalFallback === undefined) delete process.env.POLLINATIONS_FALLBACK_MODEL; else process.env.POLLINATIONS_FALLBACK_MODEL = originalFallback;
    if (originalCoarenaKey === undefined) delete process.env.COARENA_API_KEY; else process.env.COARENA_API_KEY = originalCoarenaKey;
    if (originalNararouterKey === undefined) delete process.env.BYNARA_API_KEY_1; else process.env.BYNARA_API_KEY_1 = originalNararouterKey;
    if (originalLlmfluxKey === undefined) delete process.env.LLMFLUX_API_KEY; else process.env.LLMFLUX_API_KEY = originalLlmfluxKey;
  });

  it("targets Pollinations' base URL by default", async () => {
    delete process.env.POLLINATIONS_GATEWAY_URL;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await getAiGatewayStatus(7);
    expect(globalThis.fetch).toHaveBeenCalledWith(`${POLLINATIONS_BASE_URL}/models`, expect.anything());
  });

  it("honors POLLINATIONS_GATEWAY_URL as the base URL override", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await getAiGatewayStatus(7);
    expect(globalThis.fetch).toHaveBeenCalledWith(`${MIRROR_URL}/models`, expect.anything());
  });

  it("reports the single built-in model in status", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await expect(getAiGatewayStatus(7)).resolves.toMatchObject({
      configured: true,
      reachable: true,
      providerConfigured: true,
      providerConfigurationKnown: true,
      model: POLLINATIONS_CHAT_MODEL,
    });
  });

  it("reports an unconfigured gateway safely when no credential is present", async () => {
    delete process.env.POLLINATIONS_API_KEY;
    const status = await getAiGatewayStatus(7);
    expect(status).toMatchObject({ configured: false, reachable: false, providerConfigured: false });
    await expect(completeWithAiGateway(7, "Draft a summary")).rejects.toBeInstanceOf(AiGatewayClientError);
  });

  it("reports an unlimited allowance when no request cap is configured", async () => {
    delete process.env.POLLINATIONS_MAX_REQUESTS_PER_WORKSPACE;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await expect(getAiGatewayStatus(7)).resolves.toMatchObject({
      allowance: { maxRequests: null, remainingRequests: null, exhausted: false },
    });
  });

  it("probes gateway health once and reuses the cached status within the TTL", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await getAiGatewayStatus(7);
    await getAiGatewayStatus(7);
    await getAiGatewayStatus(7);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenCalledWith(`${MIRROR_URL}/models`, expect.anything());
  });

  it("keeps the allowance ledger read off the inference hot path", async () => {
    // Chat and completion calls claim their allowance atomically, so reading
    // the ledger first would be a wasted database round-trip per model call;
    // the status endpoint remains the ledger's only reader.
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }] }), { status: 200 }));

    await chatWithAiGateway(7, [{ role: "user", content: "hi" }]);
    expect(getAllowance).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledTimes(1);

    await getAiGatewayStatus(7);
    expect(getAllowance).toHaveBeenCalledTimes(1);
  });

  it("posts the single model with the bearer key on complete", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "Private response" } }], model: POLLINATIONS_CHAT_MODEL }), { status: 200 }));

    await expect(completeWithAiGateway(7, "Summarize the release notes")).resolves.toMatchObject({ text: "Private response", allowance: { usedRequests: 1 } });
    expect(globalThis.fetch).toHaveBeenNthCalledWith(1, `${MIRROR_URL}/models`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${API_KEY}` }) }));
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${MIRROR_URL}/chat/completions`, expect.objectContaining({ method: "POST", body: JSON.stringify({ model: POLLINATIONS_CHAT_MODEL, messages: [{ role: "user", content: "Summarize the release notes" }] }) }));
    expect(claim).toHaveBeenCalledWith(7, null);
  });

  it("falls back to the fallback model when the primary model is overloaded", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "fallback reply" } }], model: POLLINATIONS_FALLBACK_MODEL }), { status: 200 }));

    await expect(completeWithAiGateway(7, "hello")).resolves.toMatchObject({ text: "fallback reply" });
    // Primary first, then the fallback model; one allowance claim for both.
    expect(postedModels()).toEqual([POLLINATIONS_CHAT_MODEL, POLLINATIONS_FALLBACK_MODEL]);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("stops after the Pollinations fallback when every model fails transiently", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 429 }));

    await expect(completeWithAiGateway(7, "hello")).rejects.toMatchObject({ kind: "rate_limit" });
    // Two attempts, both against Pollinations.
    expect(postedModels()).toEqual([POLLINATIONS_CHAT_MODEL, POLLINATIONS_FALLBACK_MODEL]);
  });

  it("does not fall back on permanent client errors", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 }));

    await expect(completeWithAiGateway(7, "hello")).rejects.toMatchObject({ kind: "client_error" });
    expect(postedModels()).toEqual([POLLINATIONS_CHAT_MODEL]);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("streams SSE deltas through onChunk and accumulates the full reply", async () => {
    const sseBody = [
      'data: {"choices":[{"delta":{"content":"Hello"}}]}',
      "",
      'data: {"choices":[{"delta":{"content":" from"}}]}',
      "",
      'data: {"choices":[{"delta":{"content":" Nova"}}]}',
      "",
      "data: [DONE]",
      "",
      "",
    ].join("\n");
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } }));

    const chunks: string[] = [];
    const result = await completeWithAiGateway(7, "Summarize the release notes", undefined, chunk => chunks.push(chunk));
    expect(chunks).toEqual(["Hello", " from", " Nova"]);
    expect(result).toMatchObject({ text: "Hello from Nova", usage: null, allowance: { usedRequests: 1 } });
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${MIRROR_URL}/chat/completions`, expect.objectContaining({ method: "POST", body: JSON.stringify({ model: POLLINATIONS_CHAT_MODEL, messages: [{ role: "user", content: "Summarize the release notes" }], stream: true }) }));
  });

  it("emits the buffered JSON completion once when the provider does not stream", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "Buffered reply" } }], model: POLLINATIONS_CHAT_MODEL }), { status: 200 }));

    const chunks: string[] = [];
    const result = await completeWithAiGateway(7, "Draft a summary", undefined, chunk => chunks.push(chunk));
    expect(chunks).toEqual(["Buffered reply"]);
    expect(result).toMatchObject({ text: "Buffered reply" });
  });

  it("posts the single model from chatWithAiGateway", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "chat reply" } }], model: POLLINATIONS_CHAT_MODEL }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hello" }], {});
    expect(result).toMatchObject({ text: "chat reply", model: POLLINATIONS_CHAT_MODEL });
    expect(postedModels()).toEqual([POLLINATIONS_CHAT_MODEL]);
  });

  it("uses Pollinations decisions to route Nova Pro within its four-model pool", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ answers: { model: { choice: "deepseek" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "DeepSeek reply" } }], model: "deepseek/deepseek-v4.1-flash-1017" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "Fix this TypeScript bug" }], { model: "nova-ultra" });
    expect(result).toMatchObject({ text: "DeepSeek reply", model: "deepseek/deepseek-v4.1-flash-1017" });
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${MIRROR_URL.replace(/\/v1$/, "")}/alpha/decisions`, expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ Authorization: `Bearer ${API_KEY}` }),
    }));
    expect(postedModels()).toEqual(["deepseek/deepseek-v4.1-flash-1017"]);
  });

  it("honors Nova Pro's configured fallback override and disable switch", () => {
    process.env.POLLINATIONS_FALLBACK_MODEL = "custom/recovery-model";
    expect(novaUltraModelChain(NOVA_ULTRA_CANDIDATE_MODELS[0]).map(entry => entry.model)).toEqual([
      NOVA_ULTRA_CANDIDATE_MODELS[0],
      "custom/recovery-model",
      NOVA_ULTRA_CANDIDATE_MODELS[1],
      NOVA_ULTRA_CANDIDATE_MODELS[2],
      NOVA_ULTRA_CANDIDATE_MODELS[3],
    ]);

    process.env.POLLINATIONS_FALLBACK_MODEL = "disabled";
    expect(novaUltraModelChain(NOVA_ULTRA_CANDIDATE_MODELS[0])).toEqual([
      { model: NOVA_ULTRA_CANDIDATE_MODELS[0] },
    ]);
  });

  it("treats inherited decision labels as unknown and falls back to GPT-6 Luna", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ answers: { model: { choice: "toString" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "GPT fallback" } }], model: NOVA_ULTRA_CANDIDATE_MODELS[2] }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hello" }], { model: "nova-ultra" });
    expect(result.model).toBe(NOVA_ULTRA_CANDIDATE_MODELS[2]);
    expect(postedModels()).toEqual([NOVA_ULTRA_CANDIDATE_MODELS[2]]);
  });

  it("cancels the decision request and returns a stopped error when the caller aborts", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockImplementationOnce((_url: string | URL | Request, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      }));
    globalThis.fetch = fetchMock as typeof fetch;

    const result = chatWithAiGateway(7, [{ role: "user", content: "hello" }], { model: "nova-ultra", signal: controller.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(result).rejects.toMatchObject({ kind: "stopped" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(true);
  });

  it("dispatches the router sentinel through decision selection", async () => {
    const previousCatalogue = process.env.NOVA_CHAT_MODELS_JSON;
    process.env.NOVA_CHAT_MODELS_JSON = JSON.stringify([
      { id: "nova-pro", label: "Nova Lite", description: "free", tier: "free" },
      { id: "ultra-alias", label: "Ultra", description: "test router alias", tier: "pro", upstreamModel: NOVA_ULTRA_ROUTER_MODEL },
    ]);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ answers: { model: { choice: "glm" } } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "routed" } }], model: NOVA_ULTRA_CANDIDATE_MODELS[1] }), { status: 200 }));
    globalThis.fetch = fetchMock;

    try {
      const result = await chatWithAiGateway(7, [{ role: "user", content: "hello" }], { model: "ultra-alias" });
      expect(result.model).toBe(NOVA_ULTRA_CANDIDATE_MODELS[1]);
      expect(String(fetchMock.mock.calls[1][0])).toContain("/alpha/decisions");
    } finally {
      if (previousCatalogue === undefined) delete process.env.NOVA_CHAT_MODELS_JSON;
      else process.env.NOVA_CHAT_MODELS_JSON = previousCatalogue;
    }
  });

  it("routes GPT-6.2 Sol to Coarena with its own credential", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "GPT-6.2 Sol reply" } }], model: "gpt-6-2-sol" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "gpt-6-2-sol" });
    expect(result).toMatchObject({ text: "GPT-6.2 Sol reply" });
    // The health probe stays on Pollinations; the chat hop goes to Coarena.
    expect(globalThis.fetch).toHaveBeenNthCalledWith(1, `${MIRROR_URL}/models`, expect.anything());
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${COARENA_BASE_URL}/chat/completions`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${COARENA_KEY}` }) }));
    expect(postedModels()).toEqual(["gpt-6-2-sol"]);
  });

  it("routes a stale Gemini 3.8 Flash selection to GPT-6.2 Sol on Coarena", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "GPT-6.2 Sol reply" } }], model: "gpt-6-2-sol" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "gemini-3-8-flash" });
    expect(result).toMatchObject({ text: "GPT-6.2 Sol reply" });
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${COARENA_BASE_URL}/chat/completions`, expect.anything());
    expect(postedModels()).toEqual(["gpt-6-2-sol"]);
  });

  it("routes GPT-6.1 Terra to Coarena with its own credential", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "GPT-6.1 Terra reply" } }], model: "gpt-6-1-terra" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "gpt-6-1-terra" });
    expect(result).toMatchObject({ text: "GPT-6.1 Terra reply" });
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${COARENA_BASE_URL}/chat/completions`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${COARENA_KEY}` }) }));
    expect(postedModels()).toEqual(["gpt-6-1-terra"]);
  });

  it("refuses GPT-6.1 Terra on a Plus plan now that it is Pro-tier", async () => {
    getModelAccess.mockResolvedValue("plus");
    globalThis.fetch = vi.fn()
      .mockResolvedValue(new Response(null, { status: 200 }));

    await expect(
      chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "gpt-6-1-terra" })
    ).rejects.toMatchObject({ kind: "client_error" });
    // The refusal happens before any chat hop leaves the process.
    expect(postedModels()).toEqual([]);
  });

  it("routes Nova Plus to Pollinations' Kimi K3.1 Pro on a Plus plan", async () => {
    getModelAccess.mockResolvedValueOnce("plus");
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "kimi reply" } }], model: "moonshotai/kimi-k3.1-pro" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "nova-plus" });
    expect(result).toMatchObject({ text: "kimi reply" });
    // The health probe stays on Pollinations; the chat hop goes out on the
    // same Pollinations credential under Kimi K3.1 Pro's upstream id.
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${MIRROR_URL}/chat/completions`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${API_KEY}` }) }));
    expect(postedModels()).toEqual(["moonshotai/kimi-k3.1-pro"]);
  });

  it("sends Nova Plus effort levels in Kimi K3.1 Pro's native vocabulary", async () => {
    getModelAccess.mockResolvedValueOnce("plus");
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "kimi reply" } }] }), { status: 200 }));

    await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "nova-plus", effort: "max" });
    const body = JSON.parse(String((globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[1][1].body));
    // Kimi's route documents low/high/max only: Nova's max is sent as
    // "max", never the xhigh the generic Pollinations ladder uses.
    expect(body).toEqual({
      model: "moonshotai/kimi-k3.1-pro",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "max",
    });
  });

  it("strips reasoning_content before a non-Kimi fallback hop", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 })) // health probe
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "busy" } }), { status: 429 })) // Kimi hop
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "fallback reply" } }], model: POLLINATIONS_CHAT_MODEL }), { status: 200 })); // fallback hop

    const result = await chatWithAiGateway(
      7,
      [
        { role: "user", content: "create a landing page" },
        {
          role: "assistant",
          content: null,
          reasoning_content: "k3 reasoning payload",
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "start_planning", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: "planning started" },
      ],
      { model: "nova-plus", effort: "max" }
    );
    expect(result).toMatchObject({ text: "fallback reply" });
    const calls = (globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls;
    const kimiBody = JSON.parse(String(calls[1][1].body));
    const fallbackBody = JSON.parse(String(calls[2][1].body));
    // The Kimi hop receives the replay field verbatim...
    expect(kimiBody.model).toBe("moonshotai/kimi-k3.1-pro");
    expect(kimiBody.messages[1]).toMatchObject({
      reasoning_content: "k3 reasoning payload",
    });
    // ...but the fallback hop to a different provider never sees it.
    expect(fallbackBody.model).toBe(POLLINATIONS_CHAT_MODEL);
    expect(fallbackBody.messages[1]).not.toHaveProperty("reasoning_content");
    expect(fallbackBody.messages[1]).toMatchObject({
      role: "assistant",
      tool_calls: [{ id: "call-1" }],
    });
  });

  it("replays reasoning_content on assistant messages to the Kimi route verbatim", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "continued reply" } }] }), { status: 200 }));

    await chatWithAiGateway(
      7,
      [
        { role: "user", content: "create a landing page" },
        {
          role: "assistant",
          content: null,
          reasoning_content: "k3 reasoning payload",
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "start_planning", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: "planning started" },
      ],
      { model: "nova-plus", effort: "max" }
    );
    const body = JSON.parse(String((globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[1][1].body));
    expect(body.model).toBe("moonshotai/kimi-k3.1-pro");
    expect(body.messages[1]).toMatchObject({
      role: "assistant",
      reasoning_content: "k3 reasoning payload",
      tool_calls: [{ id: "call-1" }],
    });
    expect(body.messages[2]).toMatchObject({ role: "tool", tool_call_id: "call-1" });
  });

  it("routes the GPT-6 Luna slot to Coarena under its upstream id", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "Luna route verified." } }], model: "gpt-6-luna" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "gpt-6-luna" });
    expect(result).toMatchObject({ text: "Luna route verified." });
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${COARENA_BASE_URL}/chat/completions`, expect.anything());
    // The catalogue id is sent on the wire as the provider's own id.
    expect(postedModels()).toEqual(["gpt-6-luna"]);
  });

  it("falls back to Pollinations behind a failed Coarena hop", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "busy" } }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "fallback reply" } }], model: POLLINATIONS_CHAT_MODEL }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "gpt-6-2-sol" });
    expect(result).toMatchObject({ text: "fallback reply" });
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${COARENA_BASE_URL}/chat/completions`, expect.anything());
    expect(globalThis.fetch).toHaveBeenNthCalledWith(3, `${MIRROR_URL}/chat/completions`, expect.anything());
    // One allowance claim covers both provider hops.
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("refuses a Coarena model when no Coarena credential is configured", async () => {
    delete process.env.COARENA_API_KEY;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await expect(
      chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "gpt-6-luna" })
    ).rejects.toMatchObject({ kind: "configuration" });
    // The credential preflight runs before readiness and before any usage
    // claim: nothing left the process and no usage was claimed.
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it("routes GLM 5.3 Flash to NaraRouter under its free alias on a Plus plan", async () => {
    // mockResolvedValue (not Once): a hop may resolve access more than
    // once, and a leftover Once would leak into the next test.
    getModelAccess.mockResolvedValue("plus");
    globalThis.fetch = vi.fn()
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "glm reply" } }], model: "glm-5.3-flash-free" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "glm-5.3-flash" });
    expect(result).toMatchObject({ text: "glm reply" });
    // Provider-aware readiness: an entitled NaraRouter selection issues no
    // Pollinations probe — the chat hop goes straight to NaraRouter.
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenNthCalledWith(1, `${NARAROUTER_BASE_URL}/chat/completions`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${NARAROUTER_KEY}` }) }));
    // The public id "glm-5.3-flash" crosses the wire as the provider alias.
    expect(postedModels()).toEqual(["glm-5.3-flash-free"]);
  });

  it("routes Subq Savant 1.5 to NaraRouter on a Pro plan", async () => {
    getModelAccess.mockResolvedValue("pro");
    globalThis.fetch = vi.fn()
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "savant reply" } }], model: "subq-savant-1.5" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "subq-savant-1.5" });
    expect(result).toMatchObject({ text: "savant reply" });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenNthCalledWith(1, `${NARAROUTER_BASE_URL}/chat/completions`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${NARAROUTER_KEY}` }) }));
    expect(postedModels()).toEqual(["subq-savant-1.5"]);
  });

  it("refuses a NaraRouter model when no NaraRouter credential is configured", async () => {
    getModelAccess.mockResolvedValue("pro");
    delete process.env.BYNARA_API_KEY_1;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await expect(
      chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "glm-5.3-flash" })
    ).rejects.toMatchObject({ kind: "configuration" });
    // The credential preflight runs before readiness and before any usage
    // claim: nothing left the process and no usage was claimed.
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it("routes Claude Opus 5.5 to LLMFlux on a Pro plan, with no reasoning field", async () => {
    getModelAccess.mockResolvedValue("pro");
    // LLMFlux selections skip the Pollinations readiness probe entirely:
    // the single fetch call is the LLMFlux hop itself.
    globalThis.fetch = vi.fn()
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "opus reply" } }], model: "claude-opus-5-5" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "claude-opus-5-5" });
    expect(result).toMatchObject({ text: "opus reply" });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenNthCalledWith(1, `${LLMFLUX_BASE_URL}/chat/completions`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${LLMFLUX_KEY}` }) }));
    expect(postedModels()).toEqual(["claude-opus-5-5"]);
    // LLMFlux forwards the body to its Anthropic upstream untranslated, so
    // the wire body must carry no reasoning_effort the route would reject.
    const body = JSON.parse(String((globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit?]> } }).mock.calls[0][1]?.body));
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  it("routes Claude Sonnet 5.6 to LLMFlux on a Pro plan", async () => {
    getModelAccess.mockResolvedValue("pro");
    // Same probe-free readiness as Opus: one call, straight to LLMFlux.
    globalThis.fetch = vi.fn()
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "sonnet reply" } }], model: "claude-sonnet-5-6" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "claude-sonnet-5-6" });
    expect(result).toMatchObject({ text: "sonnet reply" });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenNthCalledWith(1, `${LLMFLUX_BASE_URL}/chat/completions`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${LLMFLUX_KEY}` }) }));
    expect(postedModels()).toEqual(["claude-sonnet-5-6"]);
  });

  it("refuses an LLMFlux model when no LLMFlux credential is configured", async () => {
    getModelAccess.mockResolvedValue("pro");
    delete process.env.LLMFLUX_API_KEY;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await expect(
      chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "claude-opus-5-5" })
    ).rejects.toMatchObject({ kind: "configuration" });
    // The credential preflight runs before any usage claim: nothing left
    // the process and no usage was claimed.
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it("serves an entitled LLMFlux chat while Pollinations is unconfigured", async () => {
    // Pollinations health must not gate an independent provider: with no
    // Pollinations key at all, an entitled Claude chat still routes to
    // LLMFlux (no /models probe is issued for it).
    getModelAccess.mockResolvedValue("pro");
    delete process.env.POLLINATIONS_API_KEY;
    resetAiGatewayHealthCache();
    globalThis.fetch = vi.fn()
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "claude reply" } }], model: "claude-sonnet-5-6" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "claude-sonnet-5-6" });
    expect(result).toMatchObject({ text: "claude reply" });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenNthCalledWith(1, `${LLMFLUX_BASE_URL}/chat/completions`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${LLMFLUX_KEY}` }) }));
  });

  it("serves an entitled NaraRouter chat while Pollinations is unconfigured", async () => {
    // Pollinations health must not gate an independent provider: with no
    // Pollinations key at all, an entitled GLM chat still routes to
    // NaraRouter (no /models probe is issued for it).
    getModelAccess.mockResolvedValue("plus");
    delete process.env.POLLINATIONS_API_KEY;
    resetAiGatewayHealthCache();
    globalThis.fetch = vi.fn()
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "glm reply" } }], model: "glm-5.3-flash-free" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "glm-5.3-flash" });
    expect(result).toMatchObject({ text: "glm reply" });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenNthCalledWith(1, `${NARAROUTER_BASE_URL}/chat/completions`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${NARAROUTER_KEY}` }) }));
  });

  it("keeps a NaraRouter alias in the built-in fallback chain on Pollinations", async () => {
    // Even if an operator configures POLLINATIONS_FALLBACK_MODEL with a
    // NaraRouter alias, unentitled hops (public/support, single-shot) must
    // never cross to NaraRouter: they stay on Pollinations with its
    // credential. The alias string alone does not authorize the hop.
    process.env.POLLINATIONS_FALLBACK_MODEL = "subq-savant-1.5";
    globalThis.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/models")) return new Response(null, { status: 200 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "public reply" } }] }), { status: 200 });
    });

    const result = await chatWithPublicAiGateway([{ role: "user", content: "hi" }]);
    expect(result.text).toBe("public reply");
    const chatCalls = (globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls
      .filter(call => String(call[0]).includes("/chat/completions"));
    expect(chatCalls).toHaveLength(1);
    expect(String(chatCalls[0][0])).toBe(`${MIRROR_URL}/chat/completions`);
    expect(chatCalls[0][1].headers).toMatchObject({ Authorization: `Bearer ${API_KEY}` });
  });

  it("keeps a Claude id in the built-in fallback chain on Pollinations", async () => {
    // Mirror of the NaraRouter case above: even if an operator configures
    // POLLINATIONS_FALLBACK_MODEL with a Claude id, unentitled hops
    // (public/support, single-shot) must never cross to LLMFlux with the
    // operator's key: they stay on Pollinations. The model string alone
    // does not authorize the hop — only the entitled chat selection does.
    process.env.POLLINATIONS_FALLBACK_MODEL = "claude-opus-5-5";
    globalThis.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/models")) return new Response(null, { status: 200 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "public reply" } }] }), { status: 200 });
    });

    const result = await chatWithPublicAiGateway([{ role: "user", content: "hi" }]);
    expect(result.text).toBe("public reply");
    const chatCalls = (globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls
      .filter(call => String(call[0]).includes("/chat/completions"));
    expect(chatCalls).toHaveLength(1);
    expect(String(chatCalls[0][0])).toBe(`${MIRROR_URL}/chat/completions`);
    expect(chatCalls[0][1].headers).toMatchObject({ Authorization: `Bearer ${API_KEY}` });
    expect(postedModels()).toEqual([POLLINATIONS_CHAT_MODEL]);
  });

  it("sends Savant its selected reasoning effort on the wire", async () => {
    getModelAccess.mockResolvedValue("pro");
    globalThis.fetch = vi.fn()
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "savant reply" } }] }), { status: 200 }));

    await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "subq-savant-1.5", effort: "low" });
    const body = JSON.parse(String((globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0][1].body));
    expect(body).toEqual({ model: "subq-savant-1.5", messages: [{ role: "user", content: "hi" }], reasoning_effort: "low" });
  });

  it("falls back to the Pollinations chain behind a transiently failed NaraRouter hop", async () => {
    // The entitled hop crosses to NaraRouter first; a retryable failure
    // there still degrades to the built-in Pollinations chain behind it,
    // served with the Pollinations credential (never the NaraRouter key).
    getModelAccess.mockResolvedValue("plus");
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 429, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "luna reply" } }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "fallback reply" } }] }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "glm-5.3-flash" });
    expect(result).toMatchObject({ text: "luna reply" });
    const calls = (globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls;
    expect(String(calls[0][0])).toBe(`${NARAROUTER_BASE_URL}/chat/completions`);
    expect(calls[0][1].headers).toMatchObject({ Authorization: `Bearer ${NARAROUTER_KEY}` });
    expect(String(calls[1][0])).toBe(`${MIRROR_URL}/chat/completions`);
    expect(calls[1][1].headers).toMatchObject({ Authorization: `Bearer ${API_KEY}` });
    expect(postedModels()).toEqual(["glm-5.3-flash-free", POLLINATIONS_CHAT_MODEL]);
  });

  it("routes the Grok 4.7 slot to Pollinations AI", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "grok reply" } }], model: "x-ai/grok-4.7" }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "grok-4.7" });
    expect(result).toMatchObject({ text: "grok reply" });
    expect(globalThis.fetch).toHaveBeenNthCalledWith(1, `${MIRROR_URL}/models`, expect.anything());
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${MIRROR_URL}/chat/completions`, expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${API_KEY}` }) }));
    expect(postedModels()).toEqual(["x-ai/grok-4.7"]);
  });

  it("routes Mistral Large 4 to Pollinations with its reasoning effort", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "Mistral reply" } }] }), { status: 200 }));

    const result = await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "mistral-large-4", effort: "max" });
    expect(result).toMatchObject({ text: "Mistral reply" });
    expect(globalThis.fetch).toHaveBeenNthCalledWith(2, `${MIRROR_URL}/chat/completions`, expect.anything());
    const body = JSON.parse(String((globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[1][1].body));
    expect(body).toEqual({ model: "mistralai/mistral-large-4", messages: [{ role: "user", content: "hi" }], reasoning_effort: "xhigh" });
  });

  it("sends Pollinations the selected reasoning effort for Grok 4.7", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 }));

    await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "grok-4.7", effort: "max" });
    const body = JSON.parse(String((globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[1][1].body));
    expect(body).toEqual({ model: "x-ai/grok-4.7", messages: [{ role: "user", content: "hi" }], reasoning_effort: "xhigh" });
  });

  it("routes Nemotron 3.5 Lightning to Pollinations with the selected reasoning effort", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "Nemotron reply" } }] }), { status: 200 }));

    await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "nemotron-3.5-lightning", effort: "max" });
    const body = JSON.parse(String((globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[1][1].body));
    expect(body).toEqual({ model: "nvidia/nemotron-3.5-lightning", messages: [{ role: "user", content: "hi" }], reasoning_effort: "xhigh" });
  });

  it("keeps the Plus model (Nova Plus) open on a Plus plan", async () => {
    getModelAccess.mockResolvedValue("plus");
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "plus reply" } }] }), { status: 200 }));

    await expect(
      chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "nova-plus" })
    ).resolves.toMatchObject({ text: "plus reply" });
    expect(getModelAccess).toHaveBeenCalledWith(7);
  });

  it("refuses the Plus model on free and Pro models on Plus before any provider call", async () => {
    globalThis.fetch = vi.fn();
    getModelAccess.mockResolvedValueOnce("free");
    await expect(
      chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "grok-4.7" })
    ).rejects.toMatchObject({
      kind: "client_error",
      // Grok 4.7 is Pro-tier now: it asks for Pro only, never Plus.
      message: expect.stringContaining("Upgrade to Nova Pro to use this model."),
    });

    getModelAccess.mockResolvedValueOnce("free");
    await expect(
      chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "nova-plus" })
    ).rejects.toMatchObject({
      kind: "client_error",
      message: expect.stringContaining("Upgrade to Nova Plus or Pro"),
    });

    getModelAccess.mockResolvedValueOnce("plus");
    await expect(
      chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "nova-ultra" })
    ).rejects.toMatchObject({
      kind: "client_error",
      // A Pro model (Nova Pro, formerly Nova Ultra) must not suggest Plus,
      // which would leave it locked.
      message: expect.stringContaining("Upgrade to Nova Pro to use this model."),
    });
    // Grok 4.7 on Plus is refused the same way.
    getModelAccess.mockResolvedValueOnce("plus");
    await expect(
      chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "grok-4.7" })
    ).rejects.toMatchObject({
      kind: "client_error",
      message: expect.stringContaining("Upgrade to Nova Pro to use this model."),
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("answers public questions without claiming a workspace allowance", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "public reply" } }], model: POLLINATIONS_CHAT_MODEL }), { status: 200 }));

    const result = await chatWithPublicAiGateway([{ role: "user", content: "What is Nova?" }], { maxTokens: 99_999 });
    expect(result).toEqual({ text: "public reply", model: POLLINATIONS_CHAT_MODEL });
    expect(claim).not.toHaveBeenCalled();
    expect(getAllowance).not.toHaveBeenCalled();
    const body = JSON.parse(String((globalThis.fetch as unknown as { mock: { calls: Array<[string, RequestInit?]> } }).mock.calls[1]?.[1]?.body));
    // The public path clamps caller-supplied output and is always deterministic.
    expect(body).toMatchObject({ max_tokens: 1200, temperature: 0.2 });
  });

  it("falls back for a public question without claiming an allowance", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "fallback reply" } }], model: POLLINATIONS_FALLBACK_MODEL }), { status: 200 }));

    await expect(chatWithPublicAiGateway([{ role: "user", content: "hi" }])).resolves.toMatchObject({ text: "fallback reply" });
    expect(postedModels()).toEqual([POLLINATIONS_CHAT_MODEL, POLLINATIONS_FALLBACK_MODEL]);
    expect(claim).not.toHaveBeenCalled();
  });

  it("ignores any caller-supplied model override", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "one" } }], model: POLLINATIONS_CHAT_MODEL }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "two" } }], model: POLLINATIONS_CHAT_MODEL }), { status: 200 }));

    await completeWithAiGateway(7, "hi", "claude-opus-5-5");
    await chatWithAiGateway(7, [{ role: "user", content: "hi" }], { model: "gpt-6-astra" });
    expect(postedModels()).toEqual([POLLINATIONS_CHAT_MODEL, POLLINATIONS_CHAT_MODEL]);
  });

  it("maps permanent 4xx completion failures to a non-retryable client error", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Model not found" } }), { status: 400 }));

    await expect(completeWithAiGateway(7, "hello")).rejects.toMatchObject({
      kind: "client_error",
      message: "Model not found",
    });
  });

  it("maps oversized-prompt failures (413) to a non-retryable client error", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Payload too large" } }), { status: 413 }));

    await expect(completeWithAiGateway(7, "hello")).rejects.toMatchObject({
      kind: "client_error",
      message: "Payload too large",
    });
  });

  it("keeps 5xx completion failures retryable as unavailable", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "upstream exploded" } }), { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "upstream exploded" } }), { status: 502 }));

    await expect(completeWithAiGateway(7, "hello")).rejects.toMatchObject({
      kind: "unavailable",
      message: "upstream exploded",
    });
    // Primary and the fallback failed; the fallback's error surfaces.
    expect(postedModels()).toEqual([POLLINATIONS_CHAT_MODEL, POLLINATIONS_FALLBACK_MODEL]);
  });

  it("reports a 401 from the health probe as a provider configuration problem", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: "Unauthorized" } }), { status: 401 }));

    // The status call must not reject: it reports the broken credential as
    // flags so the UI can say the gateway needs an administrator fix.
    const status = await getAiGatewayStatus(7);
    expect(status).toMatchObject({
      reachable: false,
      providerConfigurationKnown: true,
      providerConfigured: false,
    });
  });

  it("exposes the primary model and the fallback", async () => {
    await expect(listGatewayModels(true)).resolves.toEqual([
      { id: POLLINATIONS_CHAT_MODEL, kind: "vision" },
      { id: POLLINATIONS_FALLBACK_MODEL, kind: "text" },
    ]);
  });
});
