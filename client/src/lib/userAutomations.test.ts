import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AutomationRequestError,
  automationRuntime,
  createUserAutomationManual,
  deleteUserAutomation,
  fetchUserAutomations,
  frequencyLabelKey,
  orderAutomations,
  planUserAutomationEdit,
  setUserAutomationEnabled,
  updateUserAutomation,
  runFreshness,
  summarizeAutomations,
  type UserAutomation,
} from "./userAutomations";

function automation(overrides: Partial<UserAutomation> = {}): UserAutomation {
  return {
    id: 1,
    name: "Automation",
    instructions: "Do the thing.",
    frequency: "daily",
    scheduleCron: "0 0 9 * * *",
    scheduleTimezone: "UTC",
    enabled: true,
    scheduleActive: true,
    lastRunAt: null,
    lastError: null,
    definition: null,
    ...overrides,
  };
}

const at = (iso: string) => new Date(iso).getTime();

describe("runFreshness", () => {
  const now = at("2026-12-25T12:00:00.000Z");

  it("reports never for a row that has not run", () => {
    expect(runFreshness(null, now).key).toBe("settings.automations.time.never");
    expect(runFreshness("not a date", now).key).toBe(
      "settings.automations.time.never"
    );
  });

  it("collapses anything under a minute into just now", () => {
    expect(runFreshness("2026-12-25T11:59:40.000Z", now).key).toBe(
      "settings.automations.time.justNow"
    );
  });

  it("counts minutes, then hours, then days", () => {
    expect(runFreshness("2026-12-25T11:45:00.000Z", now)).toEqual({
      key: "settings.automations.time.minutesAgo",
      vars: { count: 15 },
    });
    expect(runFreshness("2026-12-25T09:00:00.000Z", now)).toEqual({
      key: "settings.automations.time.hoursAgo",
      vars: { count: 3 },
    });
    expect(runFreshness("2026-12-22T12:00:00.000Z", now)).toEqual({
      key: "settings.automations.time.daysAgo",
      vars: { count: 3 },
    });
  });
});

describe("automationRuntime", () => {
  it("reads the runtime block out of the row's definition", () => {
    expect(
      automationRuntime(
        automation({ definition: { runtime: { chatId: "c1" } } })
      )
    ).toEqual({
      chatId: "c1",
    });
  });

  it("treats a missing or malformed runtime as empty", () => {
    expect(automationRuntime(automation())).toEqual({});
    expect(
      automationRuntime(automation({ definition: { runtime: ["nope"] } }))
    ).toEqual({});
    expect(
      automationRuntime(automation({ definition: { runtime: "nope" } }))
    ).toEqual({});
  });
});

describe("orderAutomations", () => {
  it("puts scheduled automations first, then the most recent activity", () => {
    const paused = automation({
      id: 1,
      enabled: false,
      lastRunAt: "2026-12-25T11:00:00.000Z",
    });
    const older = automation({ id: 2, lastRunAt: "2026-12-25T09:00:00.000Z" });
    const newest = automation({ id: 3, lastRunAt: "2026-12-25T10:00:00.000Z" });
    expect(
      orderAutomations([paused, older, newest]).map(row => row.id)
    ).toEqual([3, 2, 1]);
  });

  it("falls back to updatedAt/createdAt for a row that has never run", () => {
    const neverRun = automation({
      id: 1,
      updatedAt: "2026-12-25T11:30:00.000Z",
    });
    const stale = automation({ id: 2, lastRunAt: "2026-12-25T09:00:00.000Z" });
    expect(orderAutomations([stale, neverRun]).map(row => row.id)).toEqual([
      1, 2,
    ]);
  });

  it("does not mutate the array it is given", () => {
    const rows = [automation({ id: 1, enabled: false }), automation({ id: 2 })];
    const before = rows.map(row => row.id);
    orderAutomations(rows);
    expect(rows.map(row => row.id)).toEqual(before);
  });
});

describe("summarizeAutomations", () => {
  it("counts scheduled, paused, and failing rows", () => {
    expect(
      summarizeAutomations([
        automation({ id: 1 }),
        automation({ id: 2 }),
        automation({ id: 3, enabled: false }),
        automation({
          id: 4,
          lastError: "Nova could not complete this automation.",
        }),
      ])
    ).toEqual({ total: 4, scheduled: 3, paused: 1, failing: 1 });
  });

  it("is all zeroes for an empty workspace", () => {
    expect(summarizeAutomations([])).toEqual({
      total: 0,
      scheduled: 0,
      paused: 0,
      failing: 0,
    });
  });
});

describe("frequencyLabelKey", () => {
  it("maps every known frequency to its label", () => {
    expect(frequencyLabelKey("weekdays")).toBe(
      "settings.automations.frequency.weekdays"
    );
    expect(frequencyLabelKey("custom")).toBe(
      "settings.automations.frequency.custom"
    );
  });

  it("returns null for a frequency it does not know", () => {
    expect(frequencyLabelKey("fortnightly")).toBeNull();
  });
});

/** A JSON-less fetch double: the shape the page sees on a refused request. */
function respond(status: number, body: unknown) {
  const fetchMock = vi.fn(
    async () =>
      new Response(body === undefined ? "" : JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      })
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the /api/user-automations client", () => {
  it("lists what the server sends, and an empty array for anything else", async () => {
    respond(200, [automation()]);
    await expect(fetchUserAutomations()).resolves.toHaveLength(1);
    respond(200, { nope: true });
    await expect(fetchUserAutomations()).resolves.toEqual([]);
  });

  it("pauses a row with a PATCH to its own URL", async () => {
    const fetchMock = respond(200, automation({ enabled: false }));
    await setUserAutomationEnabled(42, false);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/user-automations/42");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ enabled: false });
  });

  it("deletes a row with a DELETE to its own URL", async () => {
    const fetchMock = respond(200, { success: true });
    await deleteUserAutomation(7);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/user-automations/7");
    expect(init.method).toBe("DELETE");
  });

  it("keeps the server's refusal so the caller can show it verbatim", async () => {
    respond(400, { error: "This automation has an invalid schedule." });
    await expect(setUserAutomationEnabled(3, true)).rejects.toBeInstanceOf(
      AutomationRequestError
    );
    await expect(setUserAutomationEnabled(3, true)).rejects.toThrow(
      "This automation has an invalid schedule."
    );
  });

  it("falls back to its own line when a refusal carries no message", async () => {
    respond(500, {});
    await expect(deleteUserAutomation(3)).rejects.toThrow(
      "Could not delete that automation."
    );
  });

  it("posts a manual creation to the collection URL", async () => {
    const fetchMock = respond(201, automation());
    await createUserAutomationManual({
      name: "Morning brief",
      instructions: "List today's work.",
      frequency: "weekdays",
      time: "08:00",
      scheduleTimezone: "Asia/Tokyo",
      enabled: true,
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/user-automations");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toMatchObject({
      name: "Morning brief",
      time: "08:00",
      scheduleTimezone: "Asia/Tokyo",
      enabled: true,
    });
  });

  it("patches structured schedule fields to the row's own URL", async () => {
    const fetchMock = respond(200, automation());
    await updateUserAutomation(42, {
      frequency: "weekly",
      time: "17:00",
      weekdays: [5],
      scheduleTimezone: "Asia/Tokyo",
      expectedUpdatedAt: "2026-12-25T00:00:00.000Z",
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/user-automations/42");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({
      frequency: "weekly",
      time: "17:00",
      weekdays: [5],
      scheduleTimezone: "Asia/Tokyo",
      expectedUpdatedAt: "2026-12-25T00:00:00.000Z",
    });
  });

  it("asks the edit planner without writing anything", async () => {
    const fetchMock = respond(200, {
      edited: true,
      plan: { name: "Evening report", scheduleCron: "0 0 18 * * 1-5" },
      currentUpdatedAt: "2026-12-25T00:00:00.000Z",
    });
    const result = await planUserAutomationEdit(
      7,
      "Move to 6 PM",
      "Asia/Tokyo"
    );
    expect(result.edited).toBe(true);
    expect(result.plan?.scheduleCron).toBe("0 0 18 * * 1-5");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/user-automations/7/edit-plan");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      prompt: "Move to 6 PM",
      timezone: "Asia/Tokyo",
    });
  });

  it("reads a clarification result as not-edited, not as an error", async () => {
    respond(200, { edited: false, clarification: "Which timezone?" });
    await expect(
      planUserAutomationEdit(7, "Move it later", "UTC")
    ).resolves.toMatchObject({
      edited: false,
      clarification: "Which timezone?",
    });
  });
});
