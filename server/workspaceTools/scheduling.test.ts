import { beforeEach, describe, expect, it, vi } from "vitest";

const planAutomation = vi.fn();
const createHeartbeatJob = vi.fn();
const updateHeartbeatJob = vi.fn();
const createUserAutomation = vi.fn();
const deleteUserAutomation = vi.fn();
const setUserAutomationScheduleTask = vi.fn();
const updateUserAutomation = vi.fn();
const recordScheduleClarification = vi.fn();

vi.mock("../automationPlanner", () => ({ planAutomation }));
vi.mock("../_core/heartbeat", () => ({ createHeartbeatJob, updateHeartbeatJob }));
vi.mock("../userAutomations", () => ({
  createUserAutomation,
  deleteUserAutomation,
  setUserAutomationScheduleTask,
  updateUserAutomation,
}));
vi.mock("../schedulingClarification", () => ({ recordScheduleClarification }));

const { toolScheduleAutomation } = await import("./scheduling");

const basePlan = {
  name: "Daily report",
  frequency: "daily",
  scheduleCron: "0 0 9 * * *",
  scheduleTimezone: "Asia/Tokyo",
  scheduleHuman: "Every day at 9am",
  executionPrompt: "Summarize the workspace.",
  args: {},
  definition: {},
  confidence: 0.9,
  needsClarification: false,
  clarificationQuestion: null,
};
const request = "Create a daily report at 9am";

function context(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: 7,
    chatId: "chat-1",
    args: { request },
    channel: "web",
    scheduleUserMessage: request,
    scheduleTimezone: "Asia/Tokyo",
    scheduleSessionToken: "session-cookie",
    ...overrides,
  } as never;
}

describe("schedule_automation tool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    planAutomation.mockResolvedValue(basePlan);
    createUserAutomation.mockResolvedValue({ id: 42, name: "Daily report" });
    createHeartbeatJob.mockResolvedValue({ taskUid: "task-1" });
    setUserAutomationScheduleTask.mockResolvedValue({ id: 42 });
    updateUserAutomation.mockResolvedValue({ id: 42, enabled: true });
    deleteUserAutomation.mockResolvedValue(true);
    updateHeartbeatJob.mockResolvedValue({});
  });

  it("rejects any request string that is not exactly the latest user message", async () => {
    const result = await toolScheduleAutomation(
      context({ args: { request: `${request} ` } })
    );
    expect(result.ok).toBe(false);
    expect(result.result).toContain("exactly match");
    expect(planAutomation).not.toHaveBeenCalled();
    expect(createUserAutomation).not.toHaveBeenCalled();
  });

  it("fails closed when session or browser timezone is missing or invalid", async () => {
    const noSession = await toolScheduleAutomation(
      context({ scheduleSessionToken: undefined })
    );
    const badTimezone = await toolScheduleAutomation(
      context({ scheduleTimezone: "Not/A_Timezone" })
    );
    expect(noSession.ok).toBe(false);
    expect(badTimezone.ok).toBe(false);
    expect(planAutomation).not.toHaveBeenCalled();
    expect(createUserAutomation).not.toHaveBeenCalled();
  });

  it("asks for one clarification, stores its request, and does not create anything", async () => {
    planAutomation.mockResolvedValue({
      ...basePlan,
      needsClarification: true,
      clarificationQuestion: "What time should it run?",
    });
    const result = await toolScheduleAutomation(context());
    expect(result.ok).toBe(true);
    expect(result.result).toContain("What time should it run?");
    expect(result.result).toContain("Do not ask them to restate the full request");
    expect(planAutomation).toHaveBeenCalledWith(7, request, "Asia/Tokyo");
    expect(recordScheduleClarification).toHaveBeenCalledWith(7, "chat-1", {
      request,
      clarifications: [],
      question: "What time should it run?",
    });
    expect(createUserAutomation).not.toHaveBeenCalled();
  });

  it("appends the exact clarification to the original request and creates once clear", async () => {
    const originalRequest = "Create a daily report";
    const clarification = "At 9am on weekdays";
    const planningRequest = `${originalRequest}\n\nClarification: ${clarification}`;

    const result = await toolScheduleAutomation(
      context({
        args: { request: clarification },
        scheduleUserMessage: clarification,
        scheduleClarification: {
          request: originalRequest,
          clarifications: [],
          question: "What time should it run?",
        },
      })
    );

    expect(planAutomation).toHaveBeenCalledWith(7, planningRequest, "Asia/Tokyo");
    expect(createUserAutomation).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        instructions: planningRequest,
        scheduleTimezone: "Asia/Tokyo",
      })
    );
    expect(result.ok).toBe(true);
    expect(recordScheduleClarification).not.toHaveBeenCalled();
  });

  it("does not let pending clarification context bypass the exact latest-message guard", async () => {
    const result = await toolScheduleAutomation(
      context({
        args: { request: "9am" },
        scheduleClarification: {
          request,
          clarifications: [],
          question: "What time should it run?",
        },
      })
    );
    expect(result.ok).toBe(false);
    expect(planAutomation).not.toHaveBeenCalled();
    expect(createUserAutomation).not.toHaveBeenCalled();
  });

  it("retains the original request when asking the user to resolve invalid timing", async () => {
    planAutomation.mockResolvedValue({
      ...basePlan,
      scheduleCron: "not a cron",
    });
    const result = await toolScheduleAutomation(context());
    expect(result.result).toContain("Do not ask them to restate the full request");
    expect(recordScheduleClarification).toHaveBeenCalledWith(7, "chat-1", {
      request,
      clarifications: [],
      question: "What schedule timing should I use?",
    });
    expect(createUserAutomation).not.toHaveBeenCalled();
  });

  it("does not create approval-sensitive plans", async () => {
    planAutomation.mockResolvedValue({
      ...basePlan,
      definition: { requiresApproval: true },
    });
    const result = await toolScheduleAutomation(context());
    expect(result.ok).toBe(false);
    expect(result.result).toContain("requiring approval");
    expect(createUserAutomation).not.toHaveBeenCalled();
  });

  it("creates and enables a clear automation without a second confirmation", async () => {
    const result = await toolScheduleAutomation(context());
    expect(planAutomation).toHaveBeenCalledWith(7, request, "Asia/Tokyo");
    expect(createUserAutomation).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ instructions: request, scheduleTimezone: "Asia/Tokyo" })
    );
    expect(createHeartbeatJob).toHaveBeenCalledWith(
      expect.objectContaining({ cron: basePlan.scheduleCron }),
      "session-cookie"
    );
    expect(setUserAutomationScheduleTask).toHaveBeenCalledWith(7, 42, "task-1");
    expect(updateUserAutomation).toHaveBeenCalledWith(7, 42, { enabled: true });
    expect(result.ok).toBe(true);
    expect(result.action?.operation).toBe("created");
  });

  it("disables a provisioned Heartbeat job and removes the database row on failure", async () => {
    updateUserAutomation.mockResolvedValueOnce(undefined);
    const result = await toolScheduleAutomation(context());
    expect(result.ok).toBe(false);
    expect(updateHeartbeatJob).toHaveBeenCalledWith(
      "task-1",
      { enable: false },
      "session-cookie"
    );
    expect(deleteUserAutomation).toHaveBeenCalledWith(7, 42);
  });
});
