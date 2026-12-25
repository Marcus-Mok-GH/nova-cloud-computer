import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  postSignedSelfCall: vi.fn(async () => true),
  runUserAutomationById: vi.fn(async () => ({ skipped: false })),
  runAutomationById: vi.fn(async () => ({
    processed: 1,
    succeeded: 1,
    failed: 0,
    skipped: 0,
  })),
  env: { agentContinueSecret: "", publicBaseUrl: "" },
  dbRows: {
    user: [] as Array<{
      id: number;
      scheduleCron: string;
      lastRunAt: Date | null;
      createdAt: Date;
    }>,
    workspace: [] as Array<{
      id: number;
      lastRunAt: Date | null;
      createdAt: Date;
    }>,
  },
  selectCount: 0,
}));

vi.mock("./selfCall", () => ({
  postSignedSelfCall: hoisted.postSignedSelfCall,
}));
vi.mock("./db/core", () => ({
  requireDb: vi.fn(async () => ({
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(async () => {
          hoisted.selectCount += 1;
          // collectDueAutomations queries the user table first, the workspace
          // table second; every dispatch issues exactly these two queries.
          return hoisted.selectCount % 2 === 1
            ? hoisted.dbRows.user
            : hoisted.dbRows.workspace;
        }),
      })),
    })),
  })),
}));
vi.mock("./_core/env", () => ({ ENV: hoisted.env }));
vi.mock("./automations", () => ({
  WORKSPACE_DIGEST_CRON: "0 0 9 * * *",
  runAutomationById: hoisted.runAutomationById,
}));
vi.mock("./userAutomations", () => ({
  runUserAutomationById: hoisted.runUserAutomationById,
}));

const {
  dispatchDueAutomations,
  isAutomationDue,
  kickSchedulerTick,
  collectDueAutomations,
  nextUserAutomationFireAfter,
  SCHEDULER_TICK_THROTTLE_MS,
} = await import("./scheduler");

const DAILY = "0 0 9 * * *";

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.env.agentContinueSecret = "";
  hoisted.env.publicBaseUrl = "";
  hoisted.dbRows.user = [];
  hoisted.dbRows.workspace = [];
  hoisted.selectCount = 0;
  hoisted.postSignedSelfCall.mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isAutomationDue", () => {
  it("fires a daily schedule at its first minute boundary at or after the cron time", () => {
    const created = new Date("2026-08-18T07:00:00.000Z");
    expect(
      isAutomationDue(DAILY, null, created, new Date("2026-08-18T08:59:59.000Z"))
    ).toBe(false);
    expect(
      isAutomationDue(DAILY, null, created, new Date("2026-08-18T09:00:00.000Z"))
    ).toBe(true);
  });

  it("counts from the last run, so a row that ran today waits until tomorrow", () => {
    const lastRunAt = new Date("2026-08-18T09:00:05.000Z");
    expect(
      isAutomationDue(DAILY, lastRunAt, new Date("2026-08-01T00:00:00.000Z"), new Date("2026-08-18T12:00:00.000Z"))
    ).toBe(false);
    expect(
      isAutomationDue(DAILY, lastRunAt, new Date("2026-08-01T00:00:00.000Z"), new Date("2026-08-19T09:00:00.000Z"))
    ).toBe(true);
  });

  it("skips weekend fires for a weekdays-only schedule", () => {
    const fridayRun = new Date("2026-08-21T09:00:05.000Z");
    const weekdays = "0 0 9 * * 1-5";
    expect(
      isAutomationDue(weekdays, fridayRun, new Date("2026-08-01T00:00:00.000Z"), new Date("2026-08-22T12:00:00.000Z"))
    ).toBe(false);
    expect(
      isAutomationDue(weekdays, fridayRun, new Date("2026-08-01T00:00:00.000Z"), new Date("2026-08-24T09:00:00.000Z"))
    ).toBe(true);
  });

  it("never fires an expression the evaluator cannot parse", () => {
    expect(
      isAutomationDue("not a cron", null, new Date("2026-08-01T00:00:00.000Z"), new Date("2026-09-01T00:00:00.000Z"))
    ).toBe(false);
  });
});

describe("nextUserAutomationFireAfter", () => {
  const wallClockRow = {
    scheduleCron: "0 0 9 * * *",
    scheduleTimezone: "America/New_York",
    definition: { scheduleSemantics: "wall-clock" },
  };

  it("reads a wall-clock row's cron in its timezone, across DST", () => {
    // 09:00 EST on 2026-03-07 -> next fire is 09:00 EDT on 2026-03-08.
    expect(
      nextUserAutomationFireAfter(wallClockRow, new Date("2026-03-07T14:00:00.000Z"))
    ).toEqual(new Date("2026-03-08T13:00:00.000Z"));
  });

  it("keeps a legacy row on the UTC reading its cron was stored under", () => {
    const legacyRow = { ...wallClockRow, definition: {} };
    expect(
      nextUserAutomationFireAfter(legacyRow, new Date("2026-03-07T14:00:00.000Z"))
    ).toEqual(new Date("2026-03-08T09:00:00.000Z"));
  });

  it("falls back to UTC for a wall-clock row with an unusable timezone label", () => {
    const damaged = { ...wallClockRow, scheduleTimezone: "Not/A_Zone" };
    expect(
      nextUserAutomationFireAfter(damaged, new Date("2026-03-07T14:00:00.000Z"))
    ).toEqual(new Date("2026-03-08T09:00:00.000Z"));
  });
});

describe("collectDueAutomations", () => {
  it("returns only the enabled rows whose next fire has passed", async () => {
    const now = new Date("2026-08-18T09:30:00.000Z");
    hoisted.dbRows.user = [
      // Due: last ran yesterday, today's 09:00 fire has passed.
      { id: 1, scheduleCron: DAILY, lastRunAt: new Date("2026-08-17T10:00:00.000Z"), createdAt: new Date("2026-08-01T00:00:00.000Z") },
      // Not due: already ran today at 09:00.
      { id: 2, scheduleCron: DAILY, lastRunAt: new Date("2026-08-18T09:00:00.000Z"), createdAt: new Date("2026-08-01T00:00:00.000Z") },
    ];
    hoisted.dbRows.workspace = [
      // Due: the workspace digest last ran yesterday.
      { id: 9, lastRunAt: new Date("2026-08-17T09:00:01.000Z"), createdAt: new Date("2026-08-01T00:00:00.000Z") },
    ];

    await expect(collectDueAutomations(now)).resolves.toEqual([
      { kind: "user", id: 1, nextFireAt: new Date("2026-08-18T09:00:00.000Z") },
      { kind: "workspace", id: 9 },
    ]);
  });

  it("returns nothing when every fire is still in the future", async () => {
    const now = new Date("2026-08-18T08:00:00.000Z");
    hoisted.dbRows.user = [
      { id: 1, scheduleCron: DAILY, lastRunAt: null, createdAt: new Date("2026-08-18T07:00:00.000Z") },
    ];
    hoisted.dbRows.workspace = [
      { id: 9, lastRunAt: new Date("2026-08-18T09:00:00.000Z"), createdAt: new Date("2026-08-01T00:00:00.000Z") },
    ];

    await expect(collectDueAutomations(now)).resolves.toEqual([]);
  });
});

describe("dispatchDueAutomations", () => {
  it("runs every due row inline when the process has no self-invocation target", async () => {
    hoisted.dbRows.user = [
      { id: 4, scheduleCron: DAILY, lastRunAt: new Date("2026-08-17T10:00:00.000Z"), createdAt: new Date("2026-08-01T00:00:00.000Z") },
    ];
    hoisted.dbRows.workspace = [
      { id: 9, lastRunAt: new Date("2026-08-17T09:00:01.000Z"), createdAt: new Date("2026-08-01T00:00:00.000Z") },
    ];

    await expect(dispatchDueAutomations(new Date("2026-08-18T09:30:00.000Z"))).resolves.toEqual({
      due: 2,
      dispatched: 2,
    });
    expect(hoisted.runUserAutomationById).toHaveBeenCalledWith(
      4,
      expect.any(Date),
      { expectedNextFireAt: new Date("2026-08-18T09:00:00.000Z") }
    );
    expect(hoisted.runAutomationById).toHaveBeenCalledWith(9);
    expect(hoisted.postSignedSelfCall).not.toHaveBeenCalled();
  });

  it("hands each due row to a signed self-call when a target is configured", async () => {
    hoisted.env.agentContinueSecret = "test-secret";
    hoisted.env.publicBaseUrl = "https://nova.example";
    hoisted.dbRows.user = [
      { id: 4, scheduleCron: DAILY, lastRunAt: new Date("2026-08-17T10:00:00.000Z"), createdAt: new Date("2026-08-01T00:00:00.000Z") },
    ];
    hoisted.dbRows.workspace = [
      { id: 9, lastRunAt: new Date("2026-08-17T09:00:01.000Z"), createdAt: new Date("2026-08-01T00:00:00.000Z") },
    ];

    await expect(dispatchDueAutomations(new Date("2026-08-18T09:30:00.000Z"))).resolves.toEqual({
      due: 2,
      dispatched: 2,
    });
    expect(hoisted.postSignedSelfCall).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://nova.example/api/agent/schedule/run",
        secret: "test-secret",
        // The run carries the occurrence the scan proved due, so the
        // runner can re-prove it against the row's schedule at run time.
        body: '{"userAutomationId":4,"nextFireAt":"2026-08-18T09:00:00.000Z"}',
      })
    );
    expect(hoisted.postSignedSelfCall).toHaveBeenCalledWith(
      expect.objectContaining({ body: '{"automationId":9}' })
    );
    expect(hoisted.runUserAutomationById).not.toHaveBeenCalled();
    expect(hoisted.runAutomationById).not.toHaveBeenCalled();
  });

  it("counts only the rows the run endpoint accepted", async () => {
    hoisted.env.agentContinueSecret = "test-secret";
    hoisted.env.publicBaseUrl = "https://nova.example";
    hoisted.postSignedSelfCall.mockResolvedValue(false);
    hoisted.dbRows.user = [
      { id: 4, scheduleCron: DAILY, lastRunAt: new Date("2026-08-17T10:00:00.000Z"), createdAt: new Date("2026-08-01T00:00:00.000Z") },
    ];

    await expect(dispatchDueAutomations(new Date("2026-08-18T09:30:00.000Z"))).resolves.toEqual({
      due: 1,
      dispatched: 0,
    });
  });
});

describe("kickSchedulerTick", () => {
  it("posts one throttled signed tick to the scheduler endpoint", async () => {
    hoisted.env.agentContinueSecret = "test-secret";
    hoisted.env.publicBaseUrl = "https://nova.example";
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const flush = () => new Promise(resolve => setImmediate(resolve));

    kickSchedulerTick();
    await flush();
    expect(hoisted.postSignedSelfCall).toHaveBeenCalledTimes(1);
    expect(hoisted.postSignedSelfCall).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://nova.example/api/agent/schedule/tick",
        secret: "test-secret",
        body: "{}",
      })
    );

    // Within the throttle window the tick is not repeated.
    kickSchedulerTick();
    await flush();
    expect(hoisted.postSignedSelfCall).toHaveBeenCalledTimes(1);

    // After the window the next request may kick again.
    nowSpy.mockReturnValue(1_000_000 + SCHEDULER_TICK_THROTTLE_MS + 1);
    kickSchedulerTick();
    await flush();
    expect(hoisted.postSignedSelfCall).toHaveBeenCalledTimes(2);
  });

  it("falls back to an inline scan when no self-invocation target exists", async () => {
    // A deployment without a public base URL must not silently do nothing:
    // the kick scans the due rows inline instead of posting a signed call.
    kickSchedulerTick();
    await vi.waitFor(() => expect(hoisted.selectCount).toBe(2));
    expect(hoisted.postSignedSelfCall).not.toHaveBeenCalled();
  });
});
