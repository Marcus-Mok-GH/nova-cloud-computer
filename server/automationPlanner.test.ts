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

const { planAutomation, planAutomationEdit } = await import(
  "./automationPlanner"
);

const validPlan = {
  name: "Daily report",
  instructions: "Every day at 9 AM, summarize the workspace.",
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
    // Wall-clock semantics: the model stores local fields for the zone.
    // Instructing it to convert to UTC (the old contract) would double-
    // convert once the scheduler reads the cron in scheduleTimezone.
    expect(prompt).toContain("Do NOT convert the time to UTC");
    expect(prompt).not.toContain(
      "Convert explicit local times into a UTC cron"
    );
    expect(prompt).toContain('"additionalProperties": false');
    for (const field of [
      "name",
      "instructions",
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

  it("rejects a plan whose timezone is not a real zone instead of relabeling it", async () => {
    // The cron fields are wall-clock in scheduleTimezone: swapping an
    // invalid label for the user's zone without converting the fields
    // would move the fire time, so the plan must fail (and retry) instead.
    complete.mockResolvedValue({
      text: JSON.stringify({ ...validPlan, scheduleTimezone: "Not/AZone" }),
    });

    await expect(
      planAutomation(7, "Run a daily report at 9am", "Asia/Singapore")
    ).rejects.toThrow("Nova generated an invalid timezone");
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it("keeps the model's instructions, defaulting to empty when omitted", async () => {
    complete.mockResolvedValue({ text: JSON.stringify(validPlan) });
    await expect(
      planAutomation(7, "Run a daily report at 9am", "Asia/Singapore")
    ).resolves.toMatchObject({
      instructions: "Every day at 9 AM, summarize the workspace.",
    });

    const { instructions: _omitted, ...withoutInstructions } = validPlan;
    complete.mockResolvedValue({ text: JSON.stringify(withoutInstructions) });
    await expect(
      planAutomation(7, "Run a daily report at 9am", "Asia/Singapore")
    ).resolves.toMatchObject({ instructions: "" });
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

describe("planAutomationEdit", () => {
  beforeEach(() => vi.clearAllMocks());

  const existing = {
    name: "Daily report",
    instructions: "Every day at 9 AM, summarize the workspace.",
    frequency: "daily",
    scheduleCron: "0 0 9 * * *",
    scheduleTimezone: "Asia/Tokyo",
    executionPrompt: "Summarize the workspace.",
    args: { tone: "short" },
    definition: {
      intent: "report",
      runtime: { chatId: "chat-secret-id", lastRunSummary: "private summary" },
    },
  };

  it("shows the planner the current automation and the requested change", async () => {
    complete.mockResolvedValue({ text: JSON.stringify(validPlan) });

    await planAutomationEdit(7, existing, "Move it to 6 PM", "Asia/Tokyo");

    const prompt = complete.mock.calls[0][1] as string;
    expect(prompt).toContain("REVISING an existing automation");
    expect(prompt).toContain("Daily report");
    expect(prompt).toContain("Every day at 9 AM, summarize the workspace.");
    expect(prompt).toContain("Move it to 6 PM");
    expect(prompt).toContain("Change only what");
    // Runtime bookkeeping is the server's, never the planner's input.
    expect(prompt).not.toContain("chat-secret-id");
    expect(prompt).not.toContain("private summary");
    expect(prompt).not.toContain('"runtime"');
  });

  it("presents a legacy UTC schedule converted to wall-clock fields", async () => {
    complete.mockResolvedValue({ text: JSON.stringify(validPlan) });

    // Stored legacy reading: 00:00 UTC daily. In Tokyo that is 09:00 local,
    // and the planner must see 9 (the time to preserve), not 0.
    await planAutomationEdit(
      7,
      {
        ...existing,
        scheduleCron: "0 0 0 * * *",
        definition: { intent: "report" },
      },
      "Make the report shorter",
      "Asia/Tokyo"
    );

    const prompt = complete.mock.calls[0][1] as string;
    const currentBlock = prompt.slice(prompt.indexOf("Current automation"));
    expect(currentBlock).toContain('"scheduleCron": "0 0 9 * * *"');
  });

  it("rejects an empty edit request before calling the model", async () => {
    await expect(
      planAutomationEdit(7, existing, "  ", "Asia/Tokyo")
    ).rejects.toThrow("Tell Nova what change you want to make.");
    expect(complete).not.toHaveBeenCalled();
  });
});
