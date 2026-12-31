import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  isNimConfigured,
  NimContextLengthError,
  NimToolsUnsupportedError,
  resolveNimAttemptTimeoutMs,
  runNimChat,
  runNimAgentChat,
} from "./nim";

const state = vi.hoisted(() => ({
  nimKey: "test-nim-key",
  nimUrl: "https://integrate.api.nvidia.com/v1",
  nimModel: "moonshotai/kimi-k3",
}));
vi.mock("./_core/env", () => ({
  ENV: {
    get nimApiKey() {
      return state.nimKey;
    },
    get nimApiUrl() {
      return state.nimUrl;
    },
    get nimCoderModel() {
      return state.nimModel;
    },
  },
}));

function jsonResponse(
  payload: unknown,
  init?: { status?: number } & Record<string, unknown>
) {
  return new Response(JSON.stringify(payload), {
    status: init?.status ?? 200,
    headers: { "content-type": "application/json" },
  });
}

const fetchStub = vi.fn();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchStub);
  fetchStub.mockReset();
  state.nimKey = "test-nim-key";
  state.nimUrl = "https://integrate.api.nvidia.com/v1";
  state.nimModel = "moonshotai/kimi-k3";
});

describe("isNimConfigured", () => {
  it("tracks whether the NIM API key is present", () => {
    expect(isNimConfigured()).toBe(true);
    state.nimKey = " ";
    expect(isNimConfigured()).toBe(false);
  });
});

describe("runNimChat", () => {
  it("sends the system prompt, task prompt, model and key to the chat completions endpoint", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "print('hi')" } }] })
    );

    const text = await runNimChat({
      prompt: "Write a hello world",
      systemPrompt: "You are a coder.",
      model: "deepseek-ai/deepseek-v4-flash",
      maxTokens: 1234,
    });

    expect(text).toBe("print('hi')");
    const [url, init] = fetchStub.mock.calls[0];
    expect(url).toBeInstanceOf(URL);
    expect(url.href).toBe(
      "https://integrate.api.nvidia.com/v1/chat/completions"
    );
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe("Bearer test-nim-key");
    const body = JSON.parse(init.body);
    expect(body.model).toBe("deepseek-ai/deepseek-v4-flash");
    expect(body.max_tokens).toBe(1234);
    expect(body.messages).toEqual([
      { role: "system", content: "You are a coder." },
      { role: "user", content: "Write a hello world" },
    ]);
  });

  it("sends an explicitly requested reasoning effort", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "analysis" } }] })
    );
    await runNimChat({
      prompt: "p",
      systemPrompt: "s",
      reasoningEffort: "max",
    });
    expect(JSON.parse(fetchStub.mock.calls[0][1].body).reasoning_effort).toBe(
      "max"
    );
  });

  it("defaults to the configured NIM coder model", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "ok" } }] })
    );
    await runNimChat({ prompt: "p", systemPrompt: "s" });
    expect(JSON.parse(fetchStub.mock.calls[0][1].body).model).toBe(
      "moonshotai/kimi-k3"
    );
  });

  it("runs against an explicit endpoint and key when the caller passes them", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "ok" } }] })
    );
    await runNimChat({
      prompt: "p",
      systemPrompt: "s",
      model: "z-ai/glm-5.3-flash",
      apiUrl: "https://gen.pollinations.ai/v1",
      apiKey: "sk-poll",
    });
    const [url, init] = fetchStub.mock.calls[0];
    expect(url.href).toBe("https://gen.pollinations.ai/v1/chat/completions");
    expect(init.headers.authorization).toBe("Bearer sk-poll");
    expect(JSON.parse(init.body).model).toBe("z-ai/glm-5.3-flash");
  });

  it("counts a request with its own key as configured even without the shared NIM key", async () => {
    state.nimKey = "";
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "ok" } }] })
    );
    await expect(
      runNimChat({
        prompt: "p",
        systemPrompt: "s",
        apiUrl: "https://gen.pollinations.ai/v1",
        apiKey: "sk-poll",
      })
    ).resolves.toBe("ok");
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("works against a self-hosted NIM base URL with or without a trailing slash", async () => {
    state.nimUrl = "http://localhost:8000/v1/";
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "ok" } }] })
    );
    await runNimChat({ prompt: "p", systemPrompt: "s" });
    expect(fetchStub.mock.calls[0][0].href).toBe(
      "http://localhost:8000/v1/chat/completions"
    );
  });

  it("allows a custom HTTPS endpoint", async () => {
    state.nimUrl = "https://nim.internal.example.com/v1";
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "ok" } }] })
    );
    await runNimChat({ prompt: "p", systemPrompt: "s" });
    expect(fetchStub.mock.calls[0][0].href).toBe(
      "https://nim.internal.example.com/v1/chat/completions"
    );
  });

  it("joins OpenAI-style content part arrays into one text", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse({
        choices: [
          {
            message: {
              content: [
                { type: "text", text: "a" },
                { type: "text", text: "b" },
              ],
            },
          },
        ],
      })
    );
    expect(await runNimChat({ prompt: "p", systemPrompt: "s" })).toBe("ab");
  });

  it("rejects an empty resolved model with the self-hosted operator hint", async () => {
    state.nimUrl = "http://gpu-box.internal:8000/v1";
    state.nimModel = ""; // custom endpoint without NVIDIA_NIM_CODER_MODEL set
    await expect(
      runNimChat({ prompt: "p", systemPrompt: "s" })
    ).rejects.toThrow(
      "A model ID is required when this workspace uses a custom model endpoint"
    );
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("refuses to send the API key over plain HTTP to a non-loopback host", async () => {
    state.nimUrl = "http://gpu-box.internal:8000/v1";
    await expect(
      runNimChat({ prompt: "p", systemPrompt: "s" })
    ).rejects.toThrow(
      "Refusing to send the model API key over http://gpu-box.internal"
    );
    // The key never left the process: no request was made at all.
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("rejects when the key is missing, before any request is sent", async () => {
    state.nimKey = "";
    await expect(
      runNimChat({ prompt: "p", systemPrompt: "s" })
    ).rejects.toThrow(
      "The coding specialist is not configured on this workspace - the workspace owner must finish setting it up."
    );
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("surfaces the HTTP status and a trimmed error detail", async () => {
    // 429 is retried; stub both attempts so the final error carries the status.
    fetchStub.mockResolvedValue(
      new Response(JSON.stringify({ error: { detail: "rate limited" } }), {
        status: 429,
        headers: { "retry-after": "0" },
      })
    );
    await expect(
      runNimChat({ prompt: "p", systemPrompt: "s" })
    ).rejects.toThrow("The coding service responded with status 429");
    expect(fetchStub).toHaveBeenCalledTimes(4);
  });

  it("rejects when the model returns no text", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "" } }] })
    );
    await expect(
      runNimChat({ prompt: "p", systemPrompt: "s" })
    ).rejects.toThrow("The coding specialist finished without a reply.");
  });

  it("streams reasoning and content deltas live when callbacks are given", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning_content":"Think "}}]}',
      'data: {"choices":[{"delta":{"reasoning_content":"hard."}}]}',
      'data: {"choices":[{"delta":{"content":"Answer: "}}]}',
      'data: {"choices":[{"delta":{"content":"42"}}]}',
      "data: [DONE]",
      "",
    ].join("\n");
    fetchStub.mockResolvedValueOnce(
      new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    );
    const reasoningChunks: string[] = [];
    const contentChunks: string[] = [];
    const text = await runNimChat({
      prompt: "p",
      systemPrompt: "s",
      onReasoning: chunk => reasoningChunks.push(chunk),
      onChunk: chunk => contentChunks.push(chunk),
    });
    expect(text).toBe("Answer: 42");
    expect(reasoningChunks).toEqual(["Think ", "hard."]);
    expect(contentChunks).toEqual(["Answer: ", "42"]);
    expect(JSON.parse(fetchStub.mock.calls[0][1].body).stream).toBe(true);
  });

  it("delivers a buffered reply once when the endpoint ignores streaming", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse({
        choices: [
          {
            message: {
              content: "Buffered answer.",
              reasoning_content: "Buffered reasoning.",
            },
          },
        ],
      })
    );
    const reasoningChunks: string[] = [];
    const contentChunks: string[] = [];
    const text = await runNimChat({
      prompt: "p",
      systemPrompt: "s",
      onReasoning: chunk => reasoningChunks.push(chunk),
      onChunk: chunk => contentChunks.push(chunk),
    });
    expect(text).toBe("Buffered answer.");
    expect(reasoningChunks).toEqual(["Buffered reasoning."]);
    expect(contentChunks).toEqual(["Buffered answer."]);
  });

  it("keeps the partial answer when the stream breaks mid-answer", async () => {
    // The connection drops after part of the analysis has streamed. The
    // partial text is the reply: retrying would re-deliver the same deltas
    // and duplicate them in the live panel.
    // Chunks arrive via pull() so each is handed to the reader before the
    // drop: erroring synchronously in start() would discard the queue.
    const chunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"Weighing it. "}}]}\n',
      'data: {"choices":[{"delta":{"content":"Partial answer"}}]}\n',
    ];
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(new TextEncoder().encode(chunks[index++]));
          return Promise.resolve();
        }
        controller.error(new Error("connection dropped"));
      },
    });
    fetchStub.mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    );
    const contentChunks: string[] = [];
    const text = await runNimChat({
      prompt: "p",
      systemPrompt: "s",
      onChunk: chunk => contentChunks.push(chunk),
    });
    expect(text).toBe("Partial answer");
    expect(contentChunks).toEqual(["Partial answer"]);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("stops reading as soon as [DONE] arrives, without waiting for the body to close", async () => {
    // A provider may send the completion marker and then leave the body
    // open on keep-alive. The read must finish at [DONE] - here the
    // stream never closes and would error 5s later if it were read on.
    const chunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"Thinking. "}}]}\n',
      'data: {"choices":[{"delta":{"content":"Done answer"}}]}\n',
      "data: [DONE]\n",
      // Anything after the marker must be ignored.
      'data: {"choices":[{"delta":{"content":"LATE"}}]}\n',
    ];
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(new TextEncoder().encode(chunks[index++]));
          return Promise.resolve();
        }
        // Never close: park until cancelled, then error well after the
        // test's own deadline would have failed it.
        return new Promise<void>(resolve => {
          setTimeout(() => {
            controller.error(
              new Error("stream should have been cancelled at [DONE]")
            );
            resolve();
          }, 5_000);
        });
      },
      cancel() {
        index = chunks.length;
      },
    });
    fetchStub.mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    );
    const contentChunks: string[] = [];
    const text = await runNimChat({
      prompt: "p",
      systemPrompt: "s",
      onChunk: chunk => contentChunks.push(chunk),
    });
    expect(text).toBe("Done answer");
    expect(contentChunks).toEqual(["Done answer"]);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });
});

describe("NIM transient-failure retries", () => {
  it("retries a 429 with Retry-After: 0 and succeeds on the next attempt", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse(
        { error: "rate limited" },
        { status: 429, headers: { "retry-after": "0" } }
      )
    );
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "ok" } }] })
    );
    await expect(runNimChat({ systemPrompt: "s", prompt: "p" })).resolves.toBe(
      "ok"
    );
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("retries transient 5xx responses and succeeds once the pool recovers", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse(
        { error: "overloaded" },
        { status: 503, headers: { "retry-after": "0" } }
      )
    );
    fetchStub.mockResolvedValueOnce(
      jsonResponse(
        { error: "overloaded" },
        { status: 503, headers: { "retry-after": "0" } }
      )
    );
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "done" } }] })
    );
    await expect(runNimChat({ systemPrompt: "s", prompt: "p" })).resolves.toBe(
      "done"
    );
    expect(fetchStub).toHaveBeenCalledTimes(3);
  });

  it("gives up after four failed attempts instead of exiting on the first rate limit", async () => {
    for (let i = 0; i < 4; i += 1) {
      fetchStub.mockResolvedValueOnce(
        jsonResponse(
          { error: "rate limited" },
          { status: 429, headers: { "retry-after": "0" } }
        )
      );
    }
    await expect(
      runNimChat({ systemPrompt: "s", prompt: "p" })
    ).rejects.toThrow(/status 429/);
    expect(fetchStub).toHaveBeenCalledTimes(4);
  });

  it("gives a timed-out request exactly one second chance", async () => {
    fetchStub.mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(new Error("aborted"), { name: "TimeoutError" })
      )
    );
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "recovered" } }] })
    );
    await expect(runNimChat({ systemPrompt: "s", prompt: "p" })).resolves.toBe(
      "recovered"
    );
    expect(fetchStub).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 4; i += 1) {
      fetchStub.mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error("aborted"), { name: "TimeoutError" })
        )
      );
    }
    await expect(
      runNimAgentChat({ messages: [{ role: "user", content: "p" }], tools: [] })
    ).rejects.toThrow("aborted");
    expect(fetchStub).toHaveBeenCalledTimes(6);
  }, 15_000);

  it("does not retry tools-rejection statuses so the single-shot fallback still triggers", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ error: "no tools" }, { status: 400 })
    );
    await expect(
      runNimAgentChat({ messages: [{ role: "user", content: "p" }], tools: [] })
    ).rejects.toBeInstanceOf(NimToolsUnsupportedError);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("classifies an over-long context as a context error, not a tools rejection", async () => {
    // Same 400 status as a tools rejection, so it must be told apart by the
    // provider's wording - otherwise a long autonomous task would be misread
    // as "model cannot call tools" and lose its progress to a single-shot.
    fetchStub.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            message: "This model's maximum context length is 262144 tokens",
          },
        },
        { status: 400 }
      )
    );
    await expect(
      runNimAgentChat({ messages: [{ role: "user", content: "p" }], tools: [] })
    ).rejects.toBeInstanceOf(NimContextLengthError);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("treats a 413 payload-too-large response as a context error", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ error: "Payload too large" }, { status: 413 })
    );
    await expect(
      runNimChat({ prompt: "p", systemPrompt: "s" })
    ).rejects.toBeInstanceOf(NimContextLengthError);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("does not misclassify an output-cap rejection as context overflow", async () => {
    // Same 400 status, but this is about the requested output length, not the
    // input - compacting the conversation would not help, so it must stay a
    // non-retryable tools rejection instead of being read as context overflow.
    fetchStub.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            message: "Requested 16384 tokens exceeds the maximum output tokens",
          },
        },
        { status: 400 }
      )
    );
    await expect(
      runNimAgentChat({ messages: [{ role: "user", content: "p" }], tools: [] })
    ).rejects.toBeInstanceOf(NimToolsUnsupportedError);
  });
});

describe("NIM deadline awareness", () => {
  it("keeps the caller's timeout as a hard cap when the deadline has more room", () => {
    // A small caller timeout must never be raised to the attempt floor.
    expect(resolveNimAttemptTimeoutMs(100, 60_000)).toBe(100);
    // A tighter deadline still clamps the attempt.
    expect(resolveNimAttemptTimeoutMs(240_000, 1_500)).toBe(1_500);
  });
  it("never aborts an unbounded request: no timeout with no deadline and no cap", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "ok" } }] })
    );
    await expect(
      runNimChat({
        systemPrompt: "s",
        prompt: "p",
        timeoutMs: Number.POSITIVE_INFINITY,
      })
    ).resolves.toBe("ok");
    expect(fetchStub.mock.calls[0][0 + 1].signal).toBeUndefined();
  });

  it("never starts a request once the caller's deadline has passed", async () => {
    await expect(
      runNimChat({
        prompt: "p",
        systemPrompt: "s",
        deadlineAtMs: Date.now() - 1,
      })
    ).rejects.toThrow(
      "The coding specialist ran out of time before its model request could finish."
    );
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("still retries a transient failure when the deadline leaves room", async () => {
    fetchStub.mockResolvedValueOnce(
      jsonResponse(
        { error: "rate limited" },
        { status: 429, headers: { "retry-after": "0" } }
      )
    );
    fetchStub.mockResolvedValueOnce(
      jsonResponse({ choices: [{ message: { content: "ok" } }] })
    );
    await expect(
      runNimChat({
        systemPrompt: "s",
        prompt: "p",
        deadlineAtMs: Date.now() + 60_000,
      })
    ).resolves.toBe("ok");
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("skips a backoff retry that cannot fit before the deadline instead of overrunning it", async () => {
    // One attempt fits (remaining > the 1s floor), but the 5s Retry-After plus
    // another attempt does not - so the first failure is surfaced now rather
    // than after the run deadline has already passed.
    fetchStub.mockResolvedValue(
      new Response(JSON.stringify({ error: "overloaded" }), {
        status: 503,
        headers: { "content-type": "application/json", "retry-after": "5" },
      })
    );
    await expect(
      runNimChat({
        systemPrompt: "s",
        prompt: "p",
        deadlineAtMs: Date.now() + 1_500,
      })
    ).rejects.toThrow(/status 503/);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });
});
