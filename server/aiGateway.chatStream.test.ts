import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests exercise the raw gateway stream handling in chatWithAiGateway
// with a stubbed global fetch - the paths that turn a long tool-calling reply
// into "the gateway returned an invalid response" or a hung webhook.

vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  getModelAccessForUser: vi.fn(async () => "pro"),
  claimDailyCreditForUser: vi.fn(async () => ({ usedCredits: 1, allocatedCredits: 500 })),
  settleDailyCreditUsageForUser: vi.fn(async () => undefined),
  getActiveCustomModelForUser: vi.fn(async () => null),
  getInferenceAllowanceForUser: vi.fn(async () => ({ usedRequests: 0 })),
  claimInferenceRequestForUser: vi.fn(async () => ({ usedRequests: 1 })),
}));

import { settleDailyCreditUsageForUser } from "./db";
import { calculateInferenceCredits } from "./credits";
import { chatWithAiGateway, completeWithAiGateway, reasoningParamsForModel, resetAiGatewayHealthCache } from "./aiGateway";

const ORIGINAL_FETCH = global.fetch;

function sseResponse(chunks: string[]) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function modelsResponse() {
  return new Response(
    JSON.stringify({ data: [{ id: "testco/test-model" }] }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

beforeEach(() => {
  // Credentials shorter than 32 chars are ignored by pollinationsToken().
  process.env.POLLINATIONS_API_KEY = "sk-pollinations_test-gateway-key-0123456789abcdef012345";
  process.env.POLLINATIONS_GATEWAY_URL = "https://gateway.example.com/v1";
  // Same for the reasoning-effort lever: the default "max" is asserted below.
  delete process.env.POLLINATIONS_REASONING_EFFORT;
  resetAiGatewayHealthCache();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  global.fetch = ORIGINAL_FETCH;
  delete process.env.POLLINATIONS_API_KEY;
  delete process.env.POLLINATIONS_GATEWAY_URL;
  delete process.env.POLLINATIONS_REASONING_EFFORT;
});

function gatewayFetchStub(respond: (path: string) => Promise<Response> | Response) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const path = url
      .replace(/^https:\/\/gateway\.example\.com\/v1/, "")
      .replace(/^https:\/\/text\.pollinations\.ai\/openai/, "");
    if (path === "/models") return modelsResponse();
    return respond(path);
  });
}

describe("AI gateway chat stream handling", () => {
  it("stitches streamed text and tool-call fragments into a result", async () => {
    const fetchImpl = gatewayFetchStub(() =>
      sseResponse([
        `data: ${JSON.stringify({ model: "testco/test-model", choices: [{ delta: { content: "Let me check " } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "your files." } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "create_folder", arguments: '{"na' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'me":"A"}' } }] } }] })}\n\n`,
        "data: [DONE]\n\n",
      ])
    );
    global.fetch = fetchImpl as unknown as typeof fetch;
    const chunks: string[] = [];
    const result = await chatWithAiGateway(1, [{ role: "user", content: "hi" }], {
      onChunk: chunk => chunks.push(chunk),
    });
    expect(result.text).toBe("Let me check your files.");
    expect(result.toolCalls).toEqual([
      { id: "call_1", name: "create_folder", arguments: '{"name":"A"}' },
    ]);
    expect(chunks.join("")).toBe("Let me check your files.");
  });

  it("settles a streamed reply at its model rate from the final usage chunk", async () => {
    // OpenAI-compatible streams report usage on a trailing usage-only event
    // (no delta) when stream_options.include_usage is sent. The parser must
    // capture it so settlement prices the reply by tokens instead of the
    // one-unit floor.
    const usage = { prompt_tokens: 100_000, completion_tokens: 10_000, total_tokens: 110_000 };
    const fetchImpl = gatewayFetchStub(() =>
      sseResponse([
        `data: ${JSON.stringify({ model: "openai/gpt-6-luna", choices: [{ delta: { content: "priced reply" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage })}\n\n`,
        "data: [DONE]\n\n",
      ])
    );
    global.fetch = fetchImpl as unknown as typeof fetch;
    const settle = vi.mocked(settleDailyCreditUsageForUser);
    settle.mockClear();
    const result = await chatWithAiGateway(1, [{ role: "user", content: "hi" }], {
      onChunk: () => {},
    });
    expect(result.text).toBe("priced reply");
    expect(result.usage).toEqual(usage);
    // The wire request asked for the usage chunk.
    const chatCall = fetchImpl.mock.calls.find(call => String(call[0]).includes("/chat/completions"));
    const body = JSON.parse(String((chatCall?.[1] as RequestInit | undefined)?.body));
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    // Settlement charged the route's per-token price for the reported usage
    // (GPT-6 Luna on Pollinations), never the one-unit floor.
    const expected = calculateInferenceCredits("openai/gpt-6-luna", usage);
    expect(expected).toBeGreaterThan(1);
    expect(settle).toHaveBeenCalledWith(1, expected, usage);
  });

  it("maps a clean stream with no content and no tool calls to invalid_response", async () => {
    // A gateway that closes the stream without ever sending a delta (seen on
    // long tool-calling runs) must surface as invalid_response, not a hang.
    const fetchImpl = gatewayFetchStub(() => sseResponse(["data: [DONE]\n\n"]));
    global.fetch = fetchImpl as unknown as typeof fetch;
    await expect(
      chatWithAiGateway(1, [{ role: "user", content: "hi" }], {
        onChunk: () => {},
      })
    ).rejects.toMatchObject({ kind: "invalid_response" });
  });

  it("retries once when a streamed completion comes back empty, then succeeds", async () => {
    // Long tool-calling runs occasionally get a 200 stream with no content
    // and no tool calls. One automatic retry absorbs the transient empty so
    // the user never sees the "invalid response" dead end.
    let calls = 0;
    const fetchImpl = gatewayFetchStub(() => {
      calls += 1;
      if (calls === 1) return sseResponse(["data: [DONE]\n\n"]);
      return sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Recovered." } }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    });
    global.fetch = fetchImpl as unknown as typeof fetch;
    const result = await chatWithAiGateway(
      1,
      [{ role: "user", content: "hi" }],
      { onChunk: () => {} }
    );
    expect(result.text).toBe("Recovered.");
    expect(calls).toBe(2);
  });

  it("surfaces the gateway error relayed inside an empty stream", async () => {
    const fetchImpl = gatewayFetchStub(() =>
      sseResponse([
        `data: ${JSON.stringify({ error: { message: "model overloaded" } })}\n\n`,
        "data: [DONE]\n\n",
      ])
    );
    global.fetch = fetchImpl as unknown as typeof fetch;
    await expect(
      chatWithAiGateway(1, [{ role: "user", content: "hi" }], {
        onChunk: () => {},
      })
    ).rejects.toMatchObject({
      kind: "invalid_response",
      message: expect.stringContaining("model overloaded"),
    });
  });

  it("retries an empty buffered completion once before failing", async () => {
    // The non-streaming path (no onChunk) hits the same transient empties.
    let calls = 0;
    const fetchImpl = gatewayFetchStub(() => {
      calls += 1;
      if (calls === 1)
        return new Response(JSON.stringify({ choices: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Back online." } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    global.fetch = fetchImpl as unknown as typeof fetch;
    const result = await chatWithAiGateway(1, [
      { role: "user", content: "hi" },
    ]);
    expect(result.text).toBe("Back online.");
    expect(calls).toBe(2);
  });

  it("fails a stalled stream as unavailable instead of hanging forever", async () => {
    // The stream opens, headers arrive, then the gateway goes silent forever.
    // The primary and both fallbacks stall, so the run surfaces the
    // last fallback's stall as unavailable.
    const cancel = vi.fn(() => {});
    const stalledBody = () =>
      new ReadableStream<Uint8Array>({
        start() {
          // Never enqueue, never close.
        },
        cancel: () => {
          cancel();
          return Promise.resolve();
        },
      });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/models")) return modelsResponse();
      return new Response(stalledBody(), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    global.fetch = fetchImpl as unknown as typeof fetch;

    let settled: unknown;
    const attempt = chatWithAiGateway(1, [{ role: "user", content: "hi" }], {
      onChunk: () => {},
    }).then(
      value => {
        settled = { ok: value };
      },
      error => {
        settled = { error };
      }
    );
    // Let microtasks and all three attempts' stall timers resolve without
    // blocking the test.
    await vi.advanceTimersByTimeAsync(370_000);
    await attempt;
    expect(settled).toMatchObject({
      error: expect.objectContaining({ kind: "unavailable" }),
    });
    expect((settled as { error: Error }).error.message).toContain(
      "stopped responding"
    );
    expect(cancel).toHaveBeenCalled();
  });

  it("streams the model's private reasoning (reasoning_content) before the answer", async () => {
    const fetchImpl = gatewayFetchStub(() =>
      sseResponse([
        `data: ${JSON.stringify({ model: "testco/test-model", choices: [{ delta: { reasoning_content: "The user wants " } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "a file listing first." } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Here are your files." } }] })}\n\n`,
        "data: [DONE]\n\n",
      ])
    );
    global.fetch = fetchImpl as unknown as typeof fetch;
    const reasoningChunks: string[] = [];
    const result = await chatWithAiGateway(1, [{ role: "user", content: "list files" }], {
      onChunk: () => {},
      onReasoning: chunk => reasoningChunks.push(chunk),
    });
    expect(result.text).toBe("Here are your files.");
    expect(result.reasoning).toBe("The user wants a file listing first.");
    expect(reasoningChunks.join("")).toBe("The user wants a file listing first.");
  });

  it("streams Kilo-style reasoning deltas (reasoning field) before the answer", async () => {
    const fetchImpl = gatewayFetchStub(() =>
      sseResponse([
        `data: ${JSON.stringify({ model: "cohere/north-mini-code:free", choices: [{ delta: { reasoning: "The user wants " } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning: "a file listing first." } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Here are your files." } }] })}\n\n`,
        "data: [DONE]\n\n",
      ])
    );
    global.fetch = fetchImpl as unknown as typeof fetch;
    const reasoningChunks: string[] = [];
    const result = await chatWithAiGateway(1, [{ role: "user", content: "list files" }], {
      onChunk: () => {},
      onReasoning: chunk => reasoningChunks.push(chunk),
    });
    expect(result.text).toBe("Here are your files.");
    expect(result.reasoning).toBe("The user wants a file listing first.");
    expect(reasoningChunks.join("")).toBe("The user wants a file listing first.");
  });

  it("captures buffered Kilo-style reasoning (reasoning field) from non-streaming completions", async () => {
    const fetchImpl = gatewayFetchStub(() =>
      new Response(
        JSON.stringify({
          choices: [
            { message: { content: "Done.", reasoning: "Planned it out." } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    global.fetch = fetchImpl as unknown as typeof fetch;
    const result = await chatWithAiGateway(1, [{ role: "user", content: "hi" }], {});
    expect(result.text).toBe("Done.");
    expect(result.reasoning).toBe("Planned it out.");
  });

  it("captures buffered reasoning wrapped as an OpenRouter-style { text } object", async () => {
    const fetchImpl = gatewayFetchStub(() =>
      new Response(
        JSON.stringify({
          choices: [
            { message: { content: "Done.", reasoning: { text: "Planned it out." } } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    global.fetch = fetchImpl as unknown as typeof fetch;
    const result = await chatWithAiGateway(1, [{ role: "user", content: "hi" }], {});
    expect(result.text).toBe("Done.");
    expect(result.reasoning).toBe("Planned it out.");
  });

  it("captures buffered reasoning_content from non-streaming completions", async () => {
    const fetchImpl = gatewayFetchStub(() =>
      new Response(
        JSON.stringify({
          choices: [
            { message: { content: "Done.", reasoning_content: "Planned it out." } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    global.fetch = fetchImpl as unknown as typeof fetch;
    const result = await chatWithAiGateway(1, [{ role: "user", content: "hi" }], {});
    expect(result.text).toBe("Done.");
    expect(result.reasoning).toBe("Planned it out.");
  });

  it("requests deep thinking for GLM-4.5+ models, with max effort on GLM-5.2+", () => {
    expect(reasoningParamsForModel("glm-4.5-flash")).toEqual({ thinking: { type: "enabled" } });
    expect(reasoningParamsForModel("glm-4.6v-flash")).toEqual({ thinking: { type: "enabled" } });
    expect(reasoningParamsForModel("glm-5.2")).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "max" });
    expect(reasoningParamsForModel("GLM-5.3-FLASH")).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "max" });
    // No unknown fields for models without a thinking mode - strict
    // endpoints must never see a parameter they do not implement.
    expect(reasoningParamsForModel("ministral-14b-latest")).toEqual({});
    expect(reasoningParamsForModel("open-nemo-12b")).toEqual({});
    // LLMFlux forwards the body to its Anthropic upstream untranslated, so
    // its Claude routes get no reasoning_effort at any selected level.
    expect(reasoningParamsForModel("claude-opus-5-5")).toEqual({});
    expect(reasoningParamsForModel("claude-opus-5-5", "max", "think hard")).toEqual({});
    expect(reasoningParamsForModel("claude-sonnet-5-6", "high")).toEqual({});
    // NaraRouter's GLM 5.3 Flash free alias keeps the GLM contract. Subq
    // Savant 1.5 on the same gateway always reasons upstream: with no text
    // and no explicit level it keeps Savant's own high default (no field),
    // while explicit/auto levels map onto its native low/high/max.
    expect(reasoningParamsForModel("glm-5.3-flash-free")).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "max" });
    expect(reasoningParamsForModel("subq-savant-1.5")).toEqual({});
    expect(reasoningParamsForModel("subq-savant-1.5", "high", "think hard")).toEqual({ reasoning_effort: "high" });
    expect(reasoningParamsForModel("subq-savant-1.5", "low")).toEqual({ reasoning_effort: "low" });
    expect(reasoningParamsForModel("subq-savant-1.5", "max")).toEqual({ reasoning_effort: "max" });
    // Medium folds to high; the off-family lands on low — never `none`,
    // which SubQ rejects with a permanent 400.
    expect(reasoningParamsForModel("subq-savant-1.5", "medium")).toEqual({ reasoning_effort: "high" });
    expect(reasoningParamsForModel("subq-savant-1.5", "none")).toEqual({ reasoning_effort: "low" });
    // Auto classifies the request text (medium folds to high upstream).
    expect(reasoningParamsForModel("subq-savant-1.5", "auto", "hi")).toEqual({ reasoning_effort: "low" });
    expect(
      reasoningParamsForModel("subq-savant-1.5", "auto", "Design a system with trade-offs, step by step.")
    ).toEqual({ reasoning_effort: "high" });
  });

  it("honors POLLINATIONS_REASONING_EFFORT as the GLM-5.2+ effort lever", () => {
    process.env.POLLINATIONS_REASONING_EFFORT = "low";
    expect(reasoningParamsForModel("glm-5.3-flash")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "low",
    });
    process.env.POLLINATIONS_REASONING_EFFORT = "HIGH";
    expect(reasoningParamsForModel("glm-5.2")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    // An unrecognized value keeps the default deepest effort.
    process.env.POLLINATIONS_REASONING_EFFORT = "extreme";
    expect(reasoningParamsForModel("glm-5.2")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
    // GLM-4.x models take no effort field at all, whatever the override says.
    process.env.POLLINATIONS_REASONING_EFFORT = "low";
    expect(reasoningParamsForModel("glm-4.5-flash")).toEqual({ thinking: { type: "enabled" } });
    delete process.env.POLLINATIONS_REASONING_EFFORT;
  });

  it("lets a run-level effort override the GLM-5.2+ reasoning_effort", () => {
    delete process.env.POLLINATIONS_REASONING_EFFORT;
    // A deeper effort chosen on the chat wins over the deployment default.
    expect(reasoningParamsForModel("glm-5.3-flash", "high")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    // "auto" (or undefined) keeps the deployment default of max.
    expect(reasoningParamsForModel("glm-5.2", "auto")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
    expect(reasoningParamsForModel("glm-5.2")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
    // The effort is case-insensitive and trimmed.
    expect(reasoningParamsForModel("glm-5.2", "  LOW ")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "low",
    });
    // The chosen level reaches any model: max maps to that route's top
    // value. GLM 4.5 has the thinking toggle but no per-level knob yet.
    expect(reasoningParamsForModel("ministral-14b-latest", "max")).toEqual({
      reasoning_effort: "xhigh",
    });
    expect(reasoningParamsForModel("glm-4.5-flash", "max")).toEqual({
      thinking: { type: "enabled" },
    });
  });

  it("resolves auto effort from the request text on effort-capable models", () => {
    delete process.env.POLLINATIONS_REASONING_EFFORT;
    // A shallow ask stays shallow, a reasoning-heavy ask goes deep.
    expect(reasoningParamsForModel("glm-5.3-flash", "auto", "hi")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "low",
    });
    expect(
      reasoningParamsForModel(
        "glm-5.3-flash",
        "auto",
        "Design a system with trade-offs, step by step."
      )
    ).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "high" });
    // Coarena models carry the classified level on the wire...
    expect(reasoningParamsForModel("gpt-6-luna", "auto", "hi")).toEqual({
      reasoning_effort: "low",
    });
    expect(
      reasoningParamsForModel(
        "gpt-6-2-sol",
        "auto",
        "```ts\nconst x = 1;\n```"
      )
    ).toEqual({ reasoning_effort: "high" });
    // ...but with no request text they keep the provider default.
    expect(reasoningParamsForModel("gpt-6-luna", "auto")).toEqual({});
    // Explicit effort wins, including luna's xhigh alias for max.
    expect(reasoningParamsForModel("gpt-6-luna", "max")).toEqual({
      reasoning_effort: "xhigh",
    });
    expect(reasoningParamsForModel("gpt-6-luna", "low")).toEqual({
      reasoning_effort: "low",
    });
    // A pinned deployment lever beats classification.
    process.env.POLLINATIONS_REASONING_EFFORT = "low";
    expect(
      reasoningParamsForModel(
        "glm-5.3-flash",
        "auto",
        "Design a system with trade-offs, step by step."
      )
    ).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "low" });
    delete process.env.POLLINATIONS_REASONING_EFFORT;
    // Provider-prefixed GLM ids (the built-in fallback) match too.
    expect(
      reasoningParamsForModel("z-ai/glm-5.3-flash", "auto", "hi")
    ).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "low" });
    // Even models without a thinking mode receive their classified level.
    expect(
      reasoningParamsForModel(
        "ministral-14b-latest",
        "auto",
        "Design a system with trade-offs, step by step."
      )
    ).toEqual({ reasoning_effort: "high" });
  });

  it("falls back to the fallback model when the primary chat model is rate-limited", async () => {
    let calls = 0;
    const fetchImpl = gatewayFetchStub(path => {
      if (path !== "/chat/completions") throw new Error(`unexpected path ${path}`);
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "overloaded" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      return sseResponse([
        `data: ${JSON.stringify({ model: "gpt-oss-20b", choices: [{ delta: { content: "Fallback reply." } }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    });
    global.fetch = fetchImpl as unknown as typeof fetch;
    const result = await chatWithAiGateway(1, [{ role: "user", content: "hi" }], {
      onChunk: () => {},
    });
    expect(result.text).toBe("Fallback reply.");
    expect(result.model).toBe("gpt-oss-20b");
    expect(calls).toBe(2);
  });

  it("does not retry an image turn on the text-only fallback model", async () => {
    let calls = 0;
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/models")) return modelsResponse();
      calls += 1;
      return new Response(JSON.stringify({ error: { message: "overloaded" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    await expect(
      chatWithAiGateway(1, [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this?" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          ],
        },
      ])
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("sends the anonymous fallback hop to the keyless lane without credentials", async () => {
    let fallbackHeaders: Record<string, string> | undefined;
    let fallbackUrl = "";
    let calls = 0;
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) return modelsResponse();
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "overloaded" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      fallbackUrl = url;
      fallbackHeaders = init?.headers as Record<string, string>;
      return new Response(
        JSON.stringify({ model: "gpt-oss-20b", choices: [{ message: { content: "Anon reply." } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;
    const result = await chatWithAiGateway(1, [{ role: "user", content: "hi" }]);
    expect(result.text).toBe("Anon reply.");
    expect(fallbackUrl).toBe("https://text.pollinations.ai/openai/chat/completions");
    expect(fallbackHeaders?.Authorization).toBeUndefined();
    expect(fallbackHeaders?.["x-api-key"]).toBeUndefined();
  });

  it("posts no GLM thinking fields on the primary, but the request-classified effort", async () => {
    let requestBody: Record<string, unknown> = {};
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/models")) return modelsResponse();
      requestBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "Thought it through." } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;
    const result = await chatWithAiGateway(1, [{ role: "user", content: "hi" }], {});
    expect(result.text).toBe("Thought it through.");
    expect(requestBody.model).toBe("openai/gpt-6-luna");
    // GPT-6 Luna is not in the GLM family, so there is no thinking field -
    // but it honours reasoning_effort (listed in its supported_parameters),
    // and the shallow request classifies low.
    expect(requestBody.thinking).toBeUndefined();
    expect(requestBody.reasoning_effort).toBe("low");
  });

  it("posts the request-classified effort for an auto-effort GLM chat", async () => {
    // This test is about the GLM fallback hop's thinking fields, so pin the
    // fallback to GLM for its duration.
    vi.stubEnv("POLLINATIONS_FALLBACK_MODEL", "z-ai/glm-5.3-flash");
    const bodies: Array<Record<string, unknown>> = [];
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/models")) return modelsResponse();
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "busy" } }),
          { status: 429, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "On it." } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;
    const result = await chatWithAiGateway(
      1,
      [{ role: "user", content: "hi" }],
      { effort: "auto" }
    );
    expect(result.text).toBe("On it.");
    // The primary GPT hop carries the classified effort but no GLM
    // thinking toggle; the fallback hop keeps both.
    expect(bodies[0].reasoning_effort).toBe("low");
    expect(bodies[0].thinking).toBeUndefined();
    // ...while the GLM fallback hop carries the request-classified effort:
    // a shallow ask resolves low instead of the old fixed deployment max.
    const fallbackBody = bodies[1];
    expect(fallbackBody.model).toBe("z-ai/glm-5.3-flash");
    expect(fallbackBody.reasoning_effort).toBe("low");
    expect(fallbackBody.thinking).toEqual({ type: "enabled" });
    vi.unstubAllEnvs();
  });

  it("maps the max level to each route's top value", () => {
    // Pollinations' request schema has no "max" - xhigh is its top.
    expect(reasoningParamsForModel("openai/gpt-6-luna", "max")).toEqual({
      reasoning_effort: "xhigh",
    });
    expect(reasoningParamsForModel("z-ai/glm-5.3-flash", "max")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "xhigh",
    });
    expect(reasoningParamsForModel("deepseek/deepseek-v4.1-flash-1017", "max")).toEqual({
      reasoning_effort: "xhigh",
    });
    // Bare GLM ids (BYOK against Zhipu) keep "max"; Coarena GPT models top
    // out at "xhigh".
    expect(reasoningParamsForModel("glm-5.3-flash", "max")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
    expect(reasoningParamsForModel("gpt-6-2-sol", "max")).toEqual({
      reasoning_effort: "xhigh",
    });
    expect(reasoningParamsForModel("gpt-6-luna", "max")).toEqual({
      reasoning_effort: "xhigh",
    });
    // Pollinations accepts xhigh as the deepest reasoning effort.
    expect(reasoningParamsForModel("x-ai/grok-4.7", "max")).toEqual({
      reasoning_effort: "xhigh",
    });
  });

  it("maps Nova effort levels onto the Kimi K3 family's native low/high/max", () => {
    // Moonshot documents only low/high/max for both kimi-k3 and
    // kimi-k3.1-pro: medium folds to high and max stays "max" (never
    // xhigh), on Pollinations ids and bare BYOK Moonshot ids alike.
    expect(reasoningParamsForModel("moonshotai/kimi-k3.1-pro", "max")).toEqual({
      reasoning_effort: "max",
    });
    expect(reasoningParamsForModel("moonshotai/kimi-k3.1-pro", "medium")).toEqual({
      reasoning_effort: "high",
    });
    expect(reasoningParamsForModel("moonshotai/kimi-k3.1-pro", "high")).toEqual({
      reasoning_effort: "high",
    });
    expect(reasoningParamsForModel("moonshotai/kimi-k3.1-pro", "low")).toEqual({
      reasoning_effort: "low",
    });
    expect(reasoningParamsForModel("kimi-k3.1-pro", "max")).toEqual({
      reasoning_effort: "max",
    });
    // The base Kimi K3 route (same Pollinations/Moonshot contract) adapts
    // the same way, without being a catalogue model of its own here.
    expect(reasoningParamsForModel("moonshotai/kimi-k3", "max")).toEqual({
      reasoning_effort: "max",
    });
    expect(reasoningParamsForModel("moonshotai/kimi-k3", "medium")).toEqual({
      reasoning_effort: "high",
    });
    expect(reasoningParamsForModel("kimi-k3", "low")).toEqual({
      reasoning_effort: "low",
    });
    expect(
      reasoningParamsForModel("moonshotai/kimi-k3.1-pro-highspeed", "medium")
    ).toEqual({ reasoning_effort: "high" });
    // Auto-classified levels are translated the same way: an ordinary
    // task ask classifies medium, which must reach Kimi as high.
    expect(
      reasoningParamsForModel(
        "moonshotai/kimi-k3.1-pro",
        "auto",
        "write a short summary of this document for the team meeting tomorrow"
      )
    ).toEqual({ reasoning_effort: "high" });
  });

  it("abandons a wedged streamed primary after the header timeout and falls back", async () => {
    // A streamed request gets its headers before generation starts, so a hop
    // that has sent nothing for 45s is wedged, not thinking: with a fallback
    // waiting behind it, the reply must not stall for the full 120s chat
    // timeout.
    let calls = 0;
    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) return Promise.resolve(modelsResponse());
      calls += 1;
      if (calls === 1) {
        // The primary never responds; reject when the hop's abort fires.
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("This operation was aborted", "AbortError"))
          );
        });
      }
      return Promise.resolve(
        sseResponse([
          `data: ${JSON.stringify({ model: "gpt-oss-20b", choices: [{ delta: { content: "Fallback reply." } }] })}\n\n`,
          "data: [DONE]\n\n",
        ])
      );
    });
    global.fetch = fetchImpl as unknown as typeof fetch;
    let settled: unknown;
    const attempt = chatWithAiGateway(1, [{ role: "user", content: "hi" }], {
      onChunk: () => {},
    }).then(
      value => {
        settled = { ok: value };
      },
      error => {
        settled = { error };
      }
    );
    await vi.advanceTimersByTimeAsync(45_000);
    await attempt;
    expect(settled).toMatchObject({
      ok: { text: "Fallback reply.", model: "gpt-oss-20b" },
    });
    expect(calls).toBe(2);
  });

  it("keeps the patient chat timeout on the final streamed hop", async () => {
    // The 45s header budget only applies while a fallback waits behind the
    // hop: the last model in the chain gets the full 120s, since a wedged
    // last resort has nowhere else to go.
    let calls = 0;
    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) return Promise.resolve(modelsResponse());
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "overloaded" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          })
        );
      }
      // The fallback never responds; reject when its hop's abort fires.
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("This operation was aborted", "AbortError"))
        );
      });
    });
    global.fetch = fetchImpl as unknown as typeof fetch;
    let settled: unknown;
    const attempt = chatWithAiGateway(1, [{ role: "user", content: "hi" }], {
      onChunk: () => {},
    }).then(
      value => {
        settled = { ok: value };
      },
      error => {
        settled = { error };
      }
    );
    // 45s: the rate-limited primary has failed and the final fallback hop is
    // inside its patient window.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(calls).toBe(2);
    // 119s into the final hop's patient window: still waiting.
    await vi.advanceTimersByTimeAsync(74_000);
    expect(settled).toBeUndefined();
    // Past 120s: the final hop gives up as unavailable.
    await vi.advanceTimersByTimeAsync(2_000);
    await attempt;
    expect(settled).toMatchObject({
      error: expect.objectContaining({ kind: "unavailable" }),
    });
  });

  it("abandons a wedged streamed completion hop quickly while a fallback waits", async () => {
    // completeWithAiGateway shares the chain: a streamed prompt completion
    // gets the same fast header budget on non-final hops.
    let calls = 0;
    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/models")) return Promise.resolve(modelsResponse());
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("This operation was aborted", "AbortError"))
          );
        });
      }
      return Promise.resolve(
        sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Recovered." } }] })}\n\n`,
          "data: [DONE]\n\n",
        ])
      );
    });
    global.fetch = fetchImpl as unknown as typeof fetch;
    let settled: unknown;
    const attempt = completeWithAiGateway(1, "Draft a summary", undefined, () => {}).then(
      value => {
        settled = { ok: value };
      },
      error => {
        settled = { error };
      }
    );
    await vi.advanceTimersByTimeAsync(45_000);
    await attempt;
    expect(settled).toMatchObject({ ok: { text: "Recovered." } });
    expect(calls).toBe(2);
  });
});
