import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Pollinations gateway validates keys via the `x-api-key` header (or a
 * `key` query param) and 401s requests that present the key only as
 * `Authorization: Bearer So `gatewayFetch` must send the token in BOTH
 * schemes: Bearer for the routes that read it, x-api-key for the ones that
 * don't. This test pins the wire format through the real request builder,
 * driven by the lightest exported entry point (`chatWithPublicAiGateway` -
 * no DB, no allowance claim, no streaming).
 */
const DUMMY_KEY = "t" + "x".repeat(31); // 32 chars - just past the placeholder threshold

const captured: Array<{ url: string; init?: RequestInit }> = [];

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

vi.stubGlobal(
  "fetch",
  vi.fn(async (url: string, init?: RequestInit) => {
    captured.push({ url, init });
    if (String(url).endsWith("/models")) return jsonResponse(200, { data: [] });
    return jsonResponse(200, {
      choices: [{ message: { content: "OK" } }],
      model: "openai/gpt-6-luna",
    });
  }),
);

import {
  chatWithPublicAiGateway,
  resetAiGatewayHealthCache,
} from "./aiGateway";

describe("gatewayFetch auth wire format", () => {
  beforeEach(() => {
    captured.length = 0;
    process.env.POLLINATIONS_API_KEY = DUMMY_KEY;
    delete process.env.POLLINATIONS_GATEWAY_URL;
    delete process.env.POLLINATIONS_FALLBACK_MODEL;
    resetAiGatewayHealthCache();
  });

  it("sends the key as BOTH Authorization: Bearer and x-api-key on the completions request", async () => {
    const result = await chatWithPublicAiGateway([
      { role: "user", content: "hello" },
    ]);
    expect(result.text).toBe("OK");

    const chatCall = captured.find((c) =>
      c.url.includes("/chat/completions"),
    );
    expect(chatCall).toBeDefined();
    const headers = chatCall!.init?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer " + DUMMY_KEY);
    expect(headers["x-api-key"]).toBe(DUMMY_KEY);
  });

  it("keeps the same dual-scheme headers on the /models health probe", async () => {
    await chatWithPublicAiGateway([{ role: "user", content: "hello" }]);
    const modelsCall = captured.find((c) => c.url.endsWith("/models"));
    expect(modelsCall).toBeDefined();
    const headers = modelsCall!.init?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer " + DUMMY_KEY);
    expect(headers["x-api-key"]).toBe(DUMMY_KEY);
  });
});
