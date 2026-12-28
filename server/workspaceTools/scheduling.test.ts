import { beforeEach, describe, expect, it, vi } from "vitest";

const planAutomation = vi.fn();
const planAutomationEdit = vi.fn();
const createUserAutomation = vi.fn();
const deleteUserAutomation = vi.fn();
const updateUserAutomation = vi.fn();
const getUserAutomation = vi.fn();
const listUserAutomations = vi.fn();
const withPreservedRuntime = vi.fn(
  (_existing: unknown, incoming: Record<string, unknown>) => incoming
);
const recordScheduleClarification = vi.fn();

vi.mock("../automationPlanner", () => ({ planAutomation, planAutomationEdit }));
vi.mock("../userAutomations", () => ({
  createUserAutomation,
  deleteUserAutomation,
  updateUserAutomation,
  getUserAutomation,
  listUserAutomations,
  withPreservedRuntime,
}));
vi.mock("../schedulingClarification", () => ({ recordScheduleClarification }));

const {
  toolScheduleAutomation,
  toolListAutomations,
  toolEditAutomation,
  toolDeleteAutomation,
} = await import("./scheduling");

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
    ...overrides,
  } as never;
}

describe("schedule_automation tool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    planAutomation.mockResolvedValue(basePlan);
    createUserAutomation.mockResolvedValue({ id: 42, name: "Daily report" });
    updateUserAutomation.mockResolvedValue({ id: 42, enabled: true });
    deleteUserAutomation.mockResolvedValue(true);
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

  it("fails closed when the browser timezone is missing or invalid", async () => {
    const noTimezone = await toolScheduleAutomation(
      context({ scheduleTimezone: undefined })
    );
    const badTimezone = await toolScheduleAutomation(
      context({ scheduleTimezone: "Not/A_Timezone" })
    );
    expect(noTimezone.ok).toBe(false);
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

  it("rejects an out-of-range cron instead of enabling a row that never runs", async () => {
    // Minute 60 parses as a field but the evaluator can never match it, so
    // enabling this row would create an automation that silently never fires.
    planAutomation.mockResolvedValue({
      ...basePlan,
      scheduleCron: "0 60 9 * * *",
    });
    const result = await toolScheduleAutomation(context());
    expect(result.ok).toBe(false);
    expect(result.result).toContain("generated schedule is invalid");
    expect(recordScheduleClarification).toHaveBeenCalledWith(7, "chat-1", {
      request,
      clarifications: [],
      question: "What schedule timing should I use?",
    });
    expect(createUserAutomation).not.toHaveBeenCalled();
    expect(updateUserAutomation).not.toHaveBeenCalled();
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

  it("creates the row and enables it with no external scheduling service", async () => {
    const result = await toolScheduleAutomation(context());
    expect(planAutomation).toHaveBeenCalledWith(7, request, "Asia/Tokyo");
    expect(createUserAutomation).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ instructions: request, scheduleTimezone: "Asia/Tokyo" })
    );
    expect(updateUserAutomation).toHaveBeenCalledWith(7, 42, { enabled: true });
    expect(result.ok).toBe(true);
    expect(result.action?.operation).toBe("created");
  });

  it("removes the database row when enabling the schedule fails", async () => {
    updateUserAutomation.mockResolvedValueOnce(undefined);
    const result = await toolScheduleAutomation(context());
    expect(result.ok).toBe(false);
    expect(result.result).toContain("enabling it failed");
    expect(deleteUserAutomation).toHaveBeenCalledWith(7, 42);
  });
});

const existingAutomation = {
  id: 42,
  name: "Daily report",
  instructions: "Summarize the workspace every day at 9am.",
  frequency: "daily",
  scheduleCron: "0 0 9 * * *",
  scheduleTimezone: "Asia/Tokyo",
  executionPrompt: "Summarize the workspace.",
  args: {},
  definition: { runtime: { chatId: "mission-1" } },
  enabled: true,
  lastRunAt: null,
  lastError: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-02T00:00:00Z"),
};
const editRequest = "Move the daily report to weekday evenings";

function editContext(overrides: Record<string, unknown> = {}) {
  return {
    ownerId: 7,
    chatId: "chat-1",
    args: { id: 42, request: editRequest },
    channel: "web",
    scheduleUserMessage: editRequest,
    scheduleTimezone: "Asia/Tokyo",
    ...overrides,
  } as never;
}

describe("list_automations tool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listUserAutomations.mockResolvedValue([existingAutomation]);
  });

  it("lists automations with ids, state and schedule", async () => {
    const result = await toolListAutomations(context());
    expect(result.ok).toBe(true);
    expect(result.result).toContain("Automation 42");
    expect(result.result).toContain("Daily report");
    expect(result.result).toContain("enabled");
    expect(listUserAutomations).toHaveBeenCalledWith(7);
  });

  it("says so when the workspace has none yet", async () => {
    listUserAutomations.mockResolvedValue([]);
    const result = await toolListAutomations(context());
    expect(result.ok).toBe(true);
    expect(result.result).toContain("no automations yet");
  });

  it("works over Telegram but refuses without a channel", async () => {
    const telegram = await toolListAutomations(
      context({ channel: "telegram", scheduleTimezone: undefined })
    );
    expect(telegram.ok).toBe(true);
    expect(telegram.result).toContain("Automation 42");
    const noChannel = await toolListAutomations(
      context({ channel: undefined, scheduleTimezone: undefined })
    );
    expect(noChannel.ok).toBe(false);
  });
});

describe("edit_automation tool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    planAutomationEdit.mockResolvedValue({
      ...basePlan,
      name: "Weekday evening report",
      frequency: "weekdays",
      scheduleCron: "0 0 18 * * 1-5",
      scheduleHuman: "Weekdays at 6pm",
    });
    getUserAutomation.mockResolvedValue(existingAutomation);
    updateUserAutomation.mockResolvedValue({
      ...existingAutomation,
      name: "Weekday evening report",
      enabled: true,
    });
  });

  it("applies the revised plan guarded by the version it read", async () => {
    const result = await toolEditAutomation(editContext());
    expect(result.ok).toBe(true);
    expect(result.action?.operation).toBe("updated");
    expect(planAutomationEdit).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ name: "Daily report" }),
      editRequest,
      "Asia/Tokyo"
    );
    expect(updateUserAutomation).toHaveBeenCalledWith(
      7,
      42,
      expect.objectContaining({
        name: "Weekday evening report",
        scheduleCron: "0 0 18 * * 1-5",
      }),
      {
        expectedUpdatedAt: existingAutomation.updatedAt,
        preserveStoredRuntime: true,
      }
    );
  });

  it("rejects any request that is not exactly the latest user message", async () => {
    const result = await toolEditAutomation(
      editContext({ args: { id: 42, request: "move it later" } })
    );
    expect(result.ok).toBe(false);
    expect(result.result).toContain("exactly match");
    expect(planAutomationEdit).not.toHaveBeenCalled();
    expect(updateUserAutomation).not.toHaveBeenCalled();
  });

  it("reuses the existing automation timezone when the browser timezone is invalid", async () => {
    const result = await toolEditAutomation(
      editContext({ scheduleTimezone: "Not/A_Timezone" })
    );
    expect(result.ok).toBe(true);
    expect(planAutomationEdit).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ name: "Daily report" }),
      editRequest,
      "Asia/Tokyo"
    );
  });

  it("requires exactly one automation id", async () => {
    const result = await toolEditAutomation(
      editContext({ args: { ids: [42, 43], request: editRequest } })
    );
    expect(result.ok).toBe(false);
    expect(result.result).toContain("exactly one");
    expect(getUserAutomation).not.toHaveBeenCalled();
  });

  it("points at list_automations for an unknown id", async () => {
    getUserAutomation.mockResolvedValue(undefined);
    const result = await toolEditAutomation(editContext());
    expect(result.ok).toBe(false);
    expect(result.result).toContain("list_automations");
    expect(updateUserAutomation).not.toHaveBeenCalled();
  });

  it("asks one clarification and stores it without writing", async () => {
    planAutomationEdit.mockResolvedValue({
      ...basePlan,
      needsClarification: true,
      clarificationQuestion: "Which evening time?",
    });
    const result = await toolEditAutomation(editContext());
    expect(result.ok).toBe(true);
    expect(result.result).toContain("Which evening time?");
    expect(recordScheduleClarification).toHaveBeenCalledWith(7, "chat-1", {
      request: editRequest,
      clarifications: [],
      question: "Which evening time?",
    });
    expect(updateUserAutomation).not.toHaveBeenCalled();
  });

  it("appends the exact clarification answer on the retry", async () => {
    const original = "Move the daily report later";
    const answer = "Weekday evenings at 6pm";
    const result = await toolEditAutomation(
      editContext({
        args: { id: 42, request: answer },
        scheduleUserMessage: answer,
        scheduleClarification: {
          request: original,
          clarifications: [],
          question: "Which time?",
        },
      })
    );
    expect(result.ok).toBe(true);
    expect(planAutomationEdit).toHaveBeenCalledWith(
      7,
      expect.anything(),
      `${original}\n\nClarification: ${answer}`,
      "Asia/Tokyo"
    );
  });

  it("does not apply approval-sensitive revised plans", async () => {
    planAutomationEdit.mockResolvedValue({
      ...basePlan,
      definition: { requiresApproval: true },
    });
    const result = await toolEditAutomation(editContext());
    expect(result.ok).toBe(false);
    expect(result.result).toContain("requiring approval");
    expect(updateUserAutomation).not.toHaveBeenCalled();
  });

  it("retries with the fresh runtime when only runner bookkeeping moved", async () => {
    const freshRuntime = {
      chatId: "mission-1",
      lastRunSummary: "fresh summary",
      lastArtifactId: 9,
    };
    getUserAutomation
      .mockResolvedValueOnce(existingAutomation)
      .mockResolvedValueOnce({
        ...existingAutomation,
        definition: { runtime: freshRuntime },
        updatedAt: new Date("2026-01-03T00:00:00Z"),
      });
    updateUserAutomation
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        ...existingAutomation,
        name: "Weekday evening report",
        enabled: true,
      });
    const result = await toolEditAutomation(editContext());
    expect(result.ok).toBe(true);
    expect(updateUserAutomation).toHaveBeenCalledTimes(2);
    // The retry re-read the row and re-applied the plan against the fresh
    // version; withPreservedRuntime (identity-stubbed here) is what overlays
    // freshRuntime onto the definition in production.
    expect(withPreservedRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ runtime: freshRuntime }),
      expect.anything()
    );
    expect(updateUserAutomation.mock.calls[1][3]).toEqual({
      expectedUpdatedAt: new Date("2026-01-03T00:00:00Z"),
      preserveStoredRuntime: true,
    });
  });

  it("keeps a runner runtime written under the same timestamp while planning", async () => {
    // The runner finishes a run while the edit planner works, writing its
    // fresh runtime with the claim timestamp the edit read - so the
    // version guard still matches. The edit write must preserve that fresh
    // runtime (via the atomic preserveStoredRuntime overlay, simulated
    // here the way the UPDATE applies it) instead of the stale snapshot
    // the tool read before planning.
    const freshRuntime = {
      chatId: "mission-1",
      lastRunSummary: "fresh summary",
      lastArtifactId: 9,
    };
    const store = {
      ...existingAutomation,
      definition: { runtime: { chatId: "mission-1" } },
    };
    getUserAutomation.mockImplementation(async () => ({ ...store }));
    planAutomationEdit.mockImplementation(async () => {
      // Runner bookkeeping lands mid-plan; updatedAt does not move.
      store.definition = { ...store.definition, runtime: freshRuntime };
      return {
        ...basePlan,
        name: "Weekday evening report",
        frequency: "weekdays",
        scheduleCron: "0 0 18 * * 1-5",
        scheduleHuman: "Weekdays at 6pm",
      };
    });
    updateUserAutomation.mockImplementation(
      async (_owner: number, _id: number, input: Record<string, unknown>, options?: { expectedUpdatedAt?: Date; preserveStoredRuntime?: boolean }) => {
        if (
          options?.expectedUpdatedAt &&
          options.expectedUpdatedAt.getTime() !== store.updatedAt.getTime()
        )
          return undefined;
        const storedRuntime = (store.definition as { runtime?: unknown })?.runtime;
        Object.assign(store, input);
        if (options?.preserveStoredRuntime && input.definition) {
          store.definition = storedRuntime
            ? { ...(input.definition as Record<string, unknown>), runtime: storedRuntime }
            : (input.definition as Record<string, unknown>);
        }
        return { ...store };
      }
    );
    const result = await toolEditAutomation(editContext());
    expect(result.ok).toBe(true);
    expect(updateUserAutomation).toHaveBeenCalledTimes(1);
    expect(updateUserAutomation.mock.calls[0][3]).toEqual({
      expectedUpdatedAt: existingAutomation.updatedAt,
      preserveStoredRuntime: true,
    });
    expect(store.name).toBe("Weekday evening report");
    expect(
      (store.definition as { runtime?: unknown }).runtime
    ).toEqual(freshRuntime);
  });

  it("reports a concurrent change instead of overwriting it", async () => {
    updateUserAutomation.mockResolvedValue(undefined);
    const result = await toolEditAutomation(editContext());
    expect(result.ok).toBe(false);
    expect(result.result).toContain("changed since it was read");
  });

  it.each([
    ["name", { name: "Renamed elsewhere" }],
    ["args", { args: { subject: "other" } }],
    [
      "non-runtime definition",
      {
        definition: {
          runtime: { chatId: "mission-1" },
          scheduleSemantics: "wall_clock",
          intent: "changed elsewhere",
        },
      },
    ],
  ])(
    "fails closed when a concurrent edit moved the %s",
    async (_label, moved) => {
      getUserAutomation
        .mockResolvedValueOnce(existingAutomation)
        .mockResolvedValueOnce({
          ...existingAutomation,
          ...moved,
          updatedAt: new Date("2026-01-03T00:00:00Z"),
        });
      updateUserAutomation.mockResolvedValue(undefined);
      const result = await toolEditAutomation(editContext());
      expect(result.ok).toBe(false);
      expect(result.result).toContain("changed since it was read");
      // Exactly one write attempt: the guarded one that was rejected. No
      // retry may overwrite the concurrent edit.
      expect(updateUserAutomation).toHaveBeenCalledTimes(1);
    }
  );
});

describe("delete_automation tool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUserAutomation.mockResolvedValue(existingAutomation);
    deleteUserAutomation.mockResolvedValue(true);
  });

  it("deletes one automation by id", async () => {
    const result = await toolDeleteAutomation(
      context({ args: { id: 42 } })
    );
    expect(result.ok).toBe(true);
    expect(result.action?.operation).toBe("deleted");
    expect(deleteUserAutomation).toHaveBeenCalledWith(7, 42);
  });

  it("deletes several automations by ids", async () => {
    getUserAutomation.mockImplementation(async (_owner: number, id: number) => ({
      ...existingAutomation,
      id,
      name: `Automation ${id}`,
    }));
    const result = await toolDeleteAutomation(
      context({ args: { ids: [42, 43] } })
    );
    expect(result.ok).toBe(true);
    expect(deleteUserAutomation).toHaveBeenCalledWith(7, 42);
    expect(deleteUserAutomation).toHaveBeenCalledWith(7, 43);
  });

  it("deletes nothing when any id does not exist", async () => {
    getUserAutomation.mockImplementation(async (_owner: number, id: number) =>
      id === 42 ? existingAutomation : undefined
    );
    const result = await toolDeleteAutomation(
      context({ args: { ids: [42, 99] } })
    );
    expect(result.ok).toBe(false);
    expect(result.result).toContain("99");
    expect(deleteUserAutomation).not.toHaveBeenCalled();
  });

  it("needs an id before deleting anything", async () => {
    const result = await toolDeleteAutomation(context({ args: {} }));
    expect(result.ok).toBe(false);
    expect(deleteUserAutomation).not.toHaveBeenCalled();
  });

  it("deduplicates repeated ids instead of failing part-way through", async () => {
    getUserAutomation.mockImplementation(async (_owner: number, id: number) => ({
      ...existingAutomation,
      id,
      name: `Automation ${id}`,
    }));
    const result = await toolDeleteAutomation(
      context({ args: { ids: [42, 42, 43], id: 42 } })
    );
    expect(result.ok).toBe(true);
    expect(deleteUserAutomation).toHaveBeenCalledTimes(2);
    expect(deleteUserAutomation).toHaveBeenCalledWith(7, 42);
    expect(deleteUserAutomation).toHaveBeenCalledWith(7, 43);
  });

  it.each([{ ids: [42, 0] }, { ids: [42, -1] }, { ids: [42, 1.5] }, { id: "42" }])(
    "deletes nothing when any supplied id is invalid: %o",
    async args => {
      const result = await toolDeleteAutomation(context({ args }));
      expect(result.ok).toBe(false);
      expect(deleteUserAutomation).not.toHaveBeenCalled();
    }
  );

  it("works over Telegram but refuses without a channel", async () => {
    const telegram = await toolDeleteAutomation(
      context({ args: { id: 42 }, channel: "telegram", scheduleTimezone: undefined })
    );
    expect(telegram.ok).toBe(true);
    expect(deleteUserAutomation).toHaveBeenCalledWith(7, 42);
    vi.clearAllMocks();
    const noChannel = await toolDeleteAutomation(
      context({ args: { id: 42 }, channel: undefined })
    );
    expect(noChannel.ok).toBe(false);
    expect(deleteUserAutomation).not.toHaveBeenCalled();
  });
});

describe("automation tools over Telegram", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    planAutomation.mockResolvedValue(basePlan);
    planAutomationEdit.mockResolvedValue({
      ...basePlan,
      name: "Weekday evening report",
      scheduleCron: "0 0 18 * * 1-5",
      scheduleHuman: "Weekdays at 6pm",
    });
    createUserAutomation.mockResolvedValue({ id: 42, name: "Daily report" });
    updateUserAutomation.mockResolvedValue({ id: 42, enabled: true });
    deleteUserAutomation.mockResolvedValue(true);
    getUserAutomation.mockResolvedValue(existingAutomation);
  });

  it("creates over Telegram when a timezone is resolved", async () => {
    const result = await toolScheduleAutomation(
      context({ channel: "telegram", scheduleTimezone: "Asia/Tokyo" })
    );
    expect(result.ok).toBe(true);
    expect(planAutomation).toHaveBeenCalledWith(7, request, "Asia/Tokyo");
  });

  it("asks which timezone to use over Telegram when none is known", async () => {
    const result = await toolScheduleAutomation(
      context({ channel: "telegram", scheduleTimezone: undefined })
    );
    expect(result.ok).toBe(true);
    expect(result.result).toContain("Which timezone should I use");
    expect(recordScheduleClarification).toHaveBeenCalledWith(7, "chat-1", {
      request,
      clarifications: [],
      question: expect.stringContaining("timezone"),
    });
    expect(planAutomation).not.toHaveBeenCalled();
    expect(createUserAutomation).not.toHaveBeenCalled();
  });

  it("infers the timezone from the Telegram clarification reply and creates", async () => {
    const answer = "Asia/Tokyo please";
    const result = await toolScheduleAutomation(
      context({
        channel: "telegram",
        scheduleTimezone: undefined,
        args: { request: answer },
        scheduleUserMessage: answer,
        scheduleClarification: {
          request,
          clarifications: [],
          question: "Which timezone should I use for this schedule?",
        },
      })
    );
    expect(result.ok).toBe(true);
    expect(planAutomation).toHaveBeenCalledWith(
      7,
      `${request}\n\nClarification: ${answer}`,
      "Asia/Tokyo"
    );
    expect(createUserAutomation).toHaveBeenCalled();
  });

  it("edits over Telegram using the existing automation timezone", async () => {
    const result = await toolEditAutomation(
      editContext({ channel: "telegram", scheduleTimezone: undefined })
    );
    expect(result.ok).toBe(true);
    expect(planAutomationEdit).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ name: "Daily report" }),
      editRequest,
      "Asia/Tokyo"
    );
    expect(updateUserAutomation).toHaveBeenCalled();
  });

  it.each(["UTC", "Etc/UTC", "Asia/Kolkata", "Asia/Tokyo.", "America/New_York."])(
    "accepts the explicit timezone reply %s without re-asking",
    async answer => {
      const result = await toolScheduleAutomation(
        context({
          channel: "telegram",
          scheduleTimezone: undefined,
          args: { request: answer },
          scheduleUserMessage: answer,
          scheduleClarification: {
            request,
            clarifications: [],
            question: "Which timezone should I use for this schedule?",
          },
        })
      );
      expect(result.ok).toBe(true);
      expect(planAutomation).toHaveBeenCalledWith(
        7,
        `${request}\n\nClarification: ${answer}`,
        answer.replace(/\.$/, "")
      );
    }
  );

  it("retains an earlier timezone answer across later clarification rounds", async () => {
    const answer = "A sales report";
    const result = await toolScheduleAutomation(
      context({
        channel: "telegram",
        scheduleTimezone: undefined,
        args: { request: answer },
        scheduleUserMessage: answer,
        scheduleClarification: {
          request,
          clarifications: ["Asia/Tokyo", "At 9am"],
          question: "What should the report contain?",
        },
      })
    );
    expect(result.ok).toBe(true);
    expect(planAutomation).toHaveBeenCalledWith(
      7,
      expect.stringContaining("Asia/Tokyo"),
      "Asia/Tokyo"
    );
  });

  it("keeps retained clarification order intact while resolving the newest timezone", async () => {
    // Two rounds named timezones; the newest answer wins, and resolving it
    // must not reorder the retained list the planner and later retries read.
    const clarifications = ["Asia/Tokyo", "America/New_York", "At 9am"];
    const answer = "Sales totals";
    const result = await toolScheduleAutomation(
      context({
        channel: "telegram",
        scheduleTimezone: undefined,
        args: { request: answer },
        scheduleUserMessage: answer,
        scheduleClarification: {
          request,
          clarifications,
          question: "What should the report contain?",
        },
      })
    );
    expect(result.ok).toBe(true);
    expect(planAutomation).toHaveBeenCalledWith(
      7,
      [
        request,
        "Clarification: Asia/Tokyo",
        "Clarification: America/New_York",
        "Clarification: At 9am",
        `Clarification: ${answer}`,
      ].join("\n\n"),
      "America/New_York"
    );
    expect(clarifications).toEqual([
      "Asia/Tokyo",
      "America/New_York",
      "At 9am",
    ]);
  });

  it("asks for a timezone over Telegram when an edit has none to reuse", async () => {
    getUserAutomation.mockResolvedValue({
      ...existingAutomation,
      scheduleTimezone: "Not/A_Timezone",
    });
    const result = await toolEditAutomation(
      editContext({ channel: "telegram", scheduleTimezone: undefined })
    );
    expect(result.ok).toBe(true);
    expect(result.result).toContain("Which timezone should I use");
    expect(planAutomationEdit).not.toHaveBeenCalled();
    expect(updateUserAutomation).not.toHaveBeenCalled();
  });
});
