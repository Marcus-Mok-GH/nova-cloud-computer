import { describe, expect, it } from "vitest";
import {
  buildOpenAiChatCompletion,
  buildOpenAiSseChunk,
  checkInferenceApiRateLimit,
  INFERENCE_API_RPM_LIMIT,
  InferenceApiError,
  inferenceApiModels,
  mapGatewayClientError,
  MAX_INFERENCE_MESSAGES,
  NOVA_PRO_MODEL_ID,
  parseInferenceApiMessages,
  readApiKeyFromRequest,
  resetInferenceApiRateLimits,
  trackedInferenceApiOwnerCount,
  resolveInferenceModel,
} from "./inferenceApi";
import { AiGatewayClientError } from "./aiGateway";
import type { CustomModel } from "../drizzle/schema";

function customModelFixture(overrides: Partial<CustomModel> = {}): CustomModel {
  return {
    id: 1,
    workspaceId: 1,
    name: "My provider",
    modelId: "gpt-4o",
    baseUrl: "https://api.example.com/v1",
    compatibility: "openai",
    encryptedApiKey: "encrypted",
    supportsImageInput: false,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as CustomModel;
}

describe("readApiKeyFromRequest", () => {
  it("accepts bearer keys and x-api-key headers", () => {
    expect(readApiKeyFromRequest({ authorization: "Bearer nova_sk_abc" })).toBe("nova_sk_abc");
    expect(readApiKeyFromRequest({ "x-api-key": "nova_sk_def" })).toBe("nova_sk_def");
  });

  it("rejects missing or foreign tokens", () => {
    expect(readApiKeyFromRequest({})).toBeNull();
    expect(readApiKeyFromRequest({ authorization: "Bearer sk-other" })).toBeNull();
    expect(readApiKeyFromRequest({ authorization: "nova_sk_abc" })).toBeNull();
  });
});

describe("parseInferenceApiMessages", () => {
  it("normalizes a standard OpenAI request", () => {
    const parsed = parseInferenceApiMessages({
      messages: [
        { role: "system", content: "You are terse." },
        { role: "user", content: "Hi" },
      ],
      model: "chat-small-latest",
    });
    expect(parsed.messages).toEqual([
      { role: "system", content: "You are terse." },
      { role: "user", content: "Hi" },
    ]);
    expect(parsed.model).toBe("chat-small-latest");
    expect(parsed.stream).toBe(false);
  });

  it("flattens text content parts and honors stream", () => {
    const parsed = parseInferenceApiMessages({
      messages: [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }],
      stream: true,
    });
    expect(parsed.messages[0].content).toBe("a\nb");
    expect(parsed.stream).toBe(true);
  });

  it("rejects tools, bad roles, and malformed messages", () => {
    expect(() => parseInferenceApiMessages({ messages: [{ role: "user", content: "hi" }], tools: [{}] })).toThrow(InferenceApiError);
    expect(() => parseInferenceApiMessages({ messages: [] })).toThrow(InferenceApiError);
    expect(() => parseInferenceApiMessages({ messages: [{ role: "wizard", content: "hi" }] })).toThrow(InferenceApiError);
    expect(() => parseInferenceApiMessages({ messages: [{ role: "user", content: 5 }] })).toThrow(InferenceApiError);
    expect(() => parseInferenceApiMessages({ messages: "hello" })).toThrow(InferenceApiError);
  });

  it("caps the message count and prompt size", () => {
    const many = Array.from({ length: MAX_INFERENCE_MESSAGES + 1 }, () => ({ role: "user" as const, content: "x" }));
    expect(() => parseInferenceApiMessages({ messages: many })).toThrow(InferenceApiError);
    expect(() => parseInferenceApiMessages({ messages: [{ role: "user", content: "a".repeat(100_001) }] })).toThrow(InferenceApiError);
  });
});

describe("inferenceApiModels", () => {
  it("offers only nova-pro without a BYOK model", () => {
    expect(inferenceApiModels(null)).toEqual([{ id: NOVA_PRO_MODEL_ID, ownedBy: "nova", customModel: null }]);
  });

  it("adds the BYOK model id as a second choice", () => {
    const byok = customModelFixture();
    const models = inferenceApiModels(byok);
    expect(models.map(model => model.id)).toEqual([NOVA_PRO_MODEL_ID, "gpt-4o"]);
    expect(models[1]).toMatchObject({ ownedBy: "byok", customModel: byok });
  });

  it("keeps a single entry when the BYOK model id collides with nova-pro", () => {
    expect(inferenceApiModels(customModelFixture({ modelId: NOVA_PRO_MODEL_ID })).map(model => model.id)).toEqual([NOVA_PRO_MODEL_ID]);
  });
});

describe("resolveInferenceModel", () => {
  it("defaults an omitted model to nova-pro", () => {
    expect(resolveInferenceModel(null, undefined).id).toBe(NOVA_PRO_MODEL_ID);
    expect(resolveInferenceModel(customModelFixture(), "  ").id).toBe(NOVA_PRO_MODEL_ID);
  });

  it("selects the BYOK model by its model id", () => {
    const byok = customModelFixture({ modelId: "deepseek-chat" });
    const resolved = resolveInferenceModel(byok, "deepseek-chat");
    expect(resolved.ownedBy).toBe("byok");
    expect(resolved.customModel).toBe(byok);
  });

  it("rejects a model outside the workspace's choices", () => {
    expect(() => resolveInferenceModel(null, "chat-large-latest")).toThrow(InferenceApiError);
    expect(() => resolveInferenceModel(customModelFixture(), "some-other-model")).toThrow(InferenceApiError);
  });
});

describe("mapGatewayClientError", () => {
  it("maps exhausted usage and allowances to 429s", () => {
    expect(mapGatewayClientError(new AiGatewayClientError("out", "usage_exhausted"))).toEqual({ status: 429, type: "rate_limit_error", code: "insufficient_quota" });
    expect(mapGatewayClientError(new AiGatewayClientError("capped", "allowance_reached"))).toEqual({ status: 429, type: "rate_limit_error", code: "allowance_reached" });
  });

  it("maps configuration and client errors", () => {
    expect(mapGatewayClientError(new AiGatewayClientError("no gateway", "configuration"))).toMatchObject({ status: 503 });
    expect(mapGatewayClientError(new AiGatewayClientError("bad", "client_error"))).toMatchObject({ status: 400 });
    expect(mapGatewayClientError(new AiGatewayClientError("boom", "invalid_response"))).toMatchObject({ status: 500 });
  });
});

describe("OpenAI response shapes", () => {
  it("builds a chat.completion payload", () => {
    const payload = buildOpenAiChatCompletion({
      text: "Hello!",
      toolCalls: [],
      model: "chat-small-latest",
      usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
      allowance: { usedRequests: 1, maxRequests: 500, remainingRequests: 499, exhausted: false },
    });
    expect(payload.object).toBe("chat.completion");
    expect(payload.model).toBe("chat-small-latest");
    expect(payload.choices[0].message).toEqual({ role: "assistant", content: "Hello!" });
    expect(payload.choices[0].finish_reason).toBe("stop");
    expect(payload.usage).toEqual({ prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 });
    expect(payload["x-nova-allowance"].remainingRequests).toBe(499);
  });

  it("reports the public model id when one is supplied", () => {
    const payload = buildOpenAiChatCompletion(
      {
        text: "Hello!",
        toolCalls: [],
        model: "ministral-14b-latest",
        usage: null,
        allowance: { usedRequests: 1, maxRequests: 500, remainingRequests: 499, exhausted: false },
      },
      NOVA_PRO_MODEL_ID
    );
    expect(payload.model).toBe("nova-pro");
  });

  it("builds SSE chunks in the chat.completion.chunk format", () => {
    const chunk = buildOpenAiSseChunk("chatcmpl-1", "chat-small-latest", { content: "Hi" }, null);
    expect(chunk.startsWith("data: {")).toBe(true);
    expect(chunk.endsWith("\n\n")).toBe(true);
    const payload = JSON.parse(chunk.slice("data: ".length).trim());
    expect(payload.object).toBe("chat.completion.chunk");
    expect(payload.choices[0].delta).toEqual({ content: "Hi" });
    const finalChunk = buildOpenAiSseChunk("chatcmpl-1", "chat-small-latest", {}, "stop");
    expect(JSON.parse(finalChunk.slice("data: ".length).trim()).choices[0].finish_reason).toBe("stop");
  });

  it("surfaces the priority activation on a direct completion", () => {
    const payload = buildOpenAiChatCompletion(
      {
        text: "Hello!",
        toolCalls: [],
        model: "chat-small-latest",
        usage: null,
        allowance: { usedRequests: 1, maxRequests: 500, remainingRequests: 499, exhausted: false },
      },
      NOVA_PRO_MODEL_ID,
      "Priority active for 1 hour."
    );
    expect(payload["x-nova-priority"]).toBe("Priority active for 1 hour.");
  });

  it("omits the priority field when no window started", () => {
    const payload = buildOpenAiChatCompletion({
      text: "Hello!",
      toolCalls: [],
      model: "chat-small-latest",
      usage: null,
      allowance: { usedRequests: 1, maxRequests: 500, remainingRequests: 499, exhausted: false },
    });
    expect("x-nova-priority" in payload).toBe(false);
  });

  it("attaches the priority field to an SSE chunk only when given", () => {
    const withExtra = buildOpenAiSseChunk("chatcmpl-1", "chat-small-latest", { role: "assistant" }, null, {
      "x-nova-priority": "Priority active for 1 hour.",
    });
    const withPayload = JSON.parse(withExtra.slice("data: ".length).trim());
    expect(withPayload["x-nova-priority"]).toBe("Priority active for 1 hour.");
    // Extra fields sit beside `choices`, so the OpenAI chunk shape is intact.
    expect(withPayload.choices[0].delta).toEqual({ role: "assistant" });

    const without = buildOpenAiSseChunk("chatcmpl-1", "chat-small-latest", { role: "assistant" }, null);
    expect("x-nova-priority" in JSON.parse(without.slice("data: ".length).trim())).toBe(false);
  });
});

describe("checkInferenceApiRateLimit", () => {
  it("allows 15 requests a minute per owner, then refuses", () => {
    resetInferenceApiRateLimits();
    expect(INFERENCE_API_RPM_LIMIT).toBe(15);
    const start = 1_000_000;
    for (let i = 0; i < 15; i += 1) {
      expect(checkInferenceApiRateLimit(1, start + i).allowed).toBe(true);
    }
    const refused = checkInferenceApiRateLimit(1, start + 15);
    // The oldest accepted request (at `start`) leaves the window 59.985s later.
    expect(refused).toEqual({ allowed: false, retryAfterSeconds: 60 });
  });

  it("frees a slot once the oldest request leaves the minute window", () => {
    resetInferenceApiRateLimits();
    const start = 2_000_000;
    for (let i = 0; i < 15; i += 1) checkInferenceApiRateLimit(7, start);
    expect(checkInferenceApiRateLimit(7, start + 59_999).allowed).toBe(false);
    expect(checkInferenceApiRateLimit(7, start + 60_000).allowed).toBe(true);
  });

  it("does not record refused requests", () => {
    resetInferenceApiRateLimits();
    const start = 3_000_000;
    for (let i = 0; i < 15; i += 1) checkInferenceApiRateLimit(9, start);
    // Refused at +30s: if these were recorded they would still hold slots at +60s.
    for (let i = 0; i < 50; i += 1) expect(checkInferenceApiRateLimit(9, start + 30_000).allowed).toBe(false);
    for (let i = 0; i < 15; i += 1) expect(checkInferenceApiRateLimit(9, start + 60_000).allowed).toBe(true);
    expect(checkInferenceApiRateLimit(9, start + 60_000).allowed).toBe(false);
  });

  it("drops owners whose requests have all left the window", () => {
    resetInferenceApiRateLimits();
    const start = 5_000_000;
    for (let owner = 100; owner < 110; owner += 1) checkInferenceApiRateLimit(owner, start);
    expect(trackedInferenceApiOwnerCount()).toBe(10);
    // A later call from a different owner sweeps the idle owners out.
    checkInferenceApiRateLimit(200, start + 61_000);
    expect(trackedInferenceApiOwnerCount()).toBe(1);
  });

  it("keeps each owner's window separate", () => {
    resetInferenceApiRateLimits();
    const start = 4_000_000;
    for (let i = 0; i < 15; i += 1) checkInferenceApiRateLimit(11, start);
    expect(checkInferenceApiRateLimit(11, start).allowed).toBe(false);
    expect(checkInferenceApiRateLimit(12, start).allowed).toBe(true);
  });
});
