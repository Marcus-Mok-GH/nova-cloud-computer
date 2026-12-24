import { beforeEach, describe, expect, it, vi } from "vitest";

const complete = vi.fn();

class MockAiGatewayClientError extends Error {
  kind: "configuration" | "unavailable" | "rate_limit" | "invalid_response";
  constructor(
    message: string,
    kind: "configuration" | "unavailable" | "rate_limit" | "invalid_response"
  ) {
    super(message);
    this.kind = kind;
  }
}

vi.mock("./aiGateway", () => ({
  completeWithAiGateway: complete,
  AiGatewayClientError: MockAiGatewayClientError,
  LONG_COMPLETION_TIMEOUT_MS: 120_000,
}));

vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  getActiveCustomModelForUser: vi.fn(async () => null),
}));

const { planAutomation } = await import("./automationPlanner");

const validPlan = {
  name: "Daily report",
  frequency: "daily",
  scheduleCron: "0 0 9 * * *",
  scheduleTimezone: "Asia/Singapore",
  scheduleHuman: "Every day at 9am",
  executionPrompt: "Summarize the workspace.",
  args: {},
  definition: {},
  confidence: 0.9,
  needsClarification: false,
  clarificationQuestion: null,
};

describe("planAutomation", () => {
  beforeEach(() => vi.clearAllMocks());

  it("propagates gateway failures immediately without retrying", async () => {
    complete.mockRejectedValue(
      new MockAiGatewayClientError("gateway down", "unavailable")
    );

    await expect(
      planAutomation(7, "Run a daily report at 9am", "Asia/Singapore")
    ).rejects.toThrow("gateway down");

    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("retries only when the returned plan fails to parse", async () => {
    complete
      .mockResolvedValueOnce({ text: "not json at all" })
      .mockResolvedValueOnce({
        text: "still not valid plan structure",
      })
      .mockResolvedValueOnce({ text: JSON.stringify(validPlan) });

    await expect(
      planAutomation(7, "Run a daily report at 9am", "Asia/Singapore")
    ).resolves.toMatchObject({ name: "Daily report" });

    expect(complete).toHaveBeenCalledTimes(3);
  });

  it("does not retry a successful parse", async () => {
    complete.mockResolvedValue({ text: JSON.stringify(validPlan) });

    await expect(
      planAutomation(7, "Run a daily report at 9am", "Asia/Singapore")
    ).resolves.toMatchObject({ name: "Daily report" });

    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("rejects a syntactically valid but out-of-range cron", async () => {
    // The regex-shaped check used to accept minute 60; the scheduler's
    // evaluator would then never match it and the row would never run.
    complete.mockResolvedValue({
      text: JSON.stringify({ ...validPlan, scheduleCron: "0 60 9 * * *" }),
    });

    await expect(
      planAutomation(7, "Run a daily report at 9am", "Asia/Singapore")
    ).rejects.toThrow("Nova generated an invalid schedule");
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it("includes the exact strict output contract in the planner prompt", async () => {
    complete.mockResolvedValue({ text: JSON.stringify(validPlan) });

    await planAutomation(7, "Run a daily report at 9am", "Asia/Singapore");

    const prompt = complete.mock.calls[0][1] as string;
    expect(prompt).toContain(
      "The output MUST conform to this JSON Schema exactly"
    );
    expect(prompt).toContain('"additionalProperties": false');
    for (const field of [
      "name",
      "frequency",
      "scheduleCron",
      "scheduleTimezone",
      "scheduleHuman",
      "executionPrompt",
      "args",
      "definition",
      "confidence",
      "needsClarification",
      "clarificationQuestion",
    ]) {
      expect(prompt).toContain(`"${field}"`);
    }
  });

  it("logs sanitized validation locations without logging model-generated values", async () => {
    const privateMarker = "must-not-be-logged-automation-output";
    complete.mockResolvedValue({
      text: JSON.stringify({
        ...validPlan,
        confidence: "high",
        privateNote: privateMarker,
      }),
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(
        planAutomation(7, "Run a daily report at 9am", "Asia/Singapore")
      ).rejects.toThrow("Nova returned an invalid automation plan.");

      const logged = warning.mock.calls.map(call => call.join(" ")).join("\n");
      expect(logged).toContain("confidence:invalid_type expected=number");
      expect(logged).toContain("$:unrecognized_keys");
      expect(logged).not.toContain(privateMarker);
    } finally {
      warning.mockRestore();
    }
  });
});
