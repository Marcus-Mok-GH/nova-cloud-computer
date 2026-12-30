import { beforeEach, describe, expect, it, vi } from "vitest";

const createWorkspaceFileForUser = vi.fn();
const createChatForUser = vi.fn();
const getChatForUser = vi.fn();
const getOrCreateWorkspace = vi.fn();
const getOrCreateWorkspaceRecord = vi.fn();
const requireDb = vi.fn();
const executeWebAgentRun = vi.fn();
const buildAutonomousMissionPrompt = vi.fn(() => "mission prompt");

vi.mock("./db", () => ({
  createWorkspaceFileForUser,
  createChatForUser,
  getChatForUser,
  getOrCreateWorkspace,
  getOrCreateWorkspaceRecord,
}));
vi.mock("./db/core", () => ({ requireDb }));
vi.mock("./agentRuns", () => ({ executeWebAgentRun }));
vi.mock("./autonomousMission", () => ({ buildAutonomousMissionPrompt }));

const { listUserAutomations, runUserAutomationById, updateUserAutomation, withPreservedRuntime, withPreservedScheduleSemantics } = await import("./userAutomations");

/** Flatten a drizzle SQL condition's chunks into its text/param values. */
function flattenSqlValues(condition: unknown): unknown[] {
  const out: unknown[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
    if (Array.isArray(chunks)) {
      for (const chunk of chunks) walk(chunk);
      return;
    }
    if ("value" in node) out.push((node as { value: unknown }).value);
  };
  walk(condition);
  return out;
}

const now = new Date("2026-08-18T09:00:00.000Z");
const previousRunAt = new Date("2026-08-17T09:00:00.000Z");

type UpdateRecord = { set: Record<string, unknown>; claimed: boolean };

/** Fake drizzle db: select returns the scripted row; update records each set()
 *  payload, and only a .returning() chain (the occurrence claim) reports the
 *  scripted claim result. */
function fakeDb(
  row: Record<string, unknown> | undefined,
  claimResult: Array<{ id: number }>
) {
  const updates: UpdateRecord[] = [];
  const wheres: unknown[] = [];
  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => (row ? [row] : [])),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((set: Record<string, unknown>) => ({
        where: vi.fn((condition: unknown) => {
          wheres.push(condition);
          const record: UpdateRecord = { set, claimed: false };
          updates.push(record);
          const pending: Promise<unknown> = Promise.resolve(undefined);
          (pending as { returning?: unknown }).returning = vi.fn(async () => {
            record.claimed = true;
            return claimResult;
          });
          return pending;
        }),
      })),
    })),
  };
  requireDb.mockResolvedValue(db);
  return { db, updates, wheres };
}

const baseRow = {
  id: 7,
  ownerId: 3,
  enabled: true,
  name: "Daily report",
  instructions: "Summarize the workspace",
  frequency: "daily",
  scheduleCron: "0 0 9 * * *",
  scheduleTimezone: "UTC",
  executionPrompt: "Write the report",
  args: {},
  definition: {},
  lastRunAt: previousRunAt,
  lastError: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  getOrCreateWorkspace.mockResolvedValue({ id: 31, ownerId: 3 });
  getOrCreateWorkspaceRecord.mockResolvedValue({ id: 31, ownerId: 3 });
  getChatForUser.mockResolvedValue(true);
  createChatForUser.mockResolvedValue({ id: 99 });
  createWorkspaceFileForUser.mockResolvedValue({ id: 55 });
  executeWebAgentRun.mockResolvedValue({
    message: { content: "Report body" },
    outOfBudget: false,
    runId: 111,
  });
});

describe("listUserAutomations", () => {
  it("resolves the workspace row without invoking sandbox provisioning", async () => {
    const automation = {
      id: 7,
      ownerId: 3,
      workspaceId: 31,
      name: "Daily report",
      instructions: "Summarize the workspace",
      frequency: "daily",
      scheduleCron: "0 0 9 * * *",
      scheduleTimezone: "UTC",
      executionPrompt: "Write the report",
      args: {},
      definition: {},
      enabled: true,
      lastRunAt: previousRunAt,
      lastError: null,
      createdAt: previousRunAt,
      updatedAt: previousRunAt,
    };
    requireDb.mockResolvedValue({
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(async () => [automation]),
          })),
        })),
      })),
    });

    const rows = await listUserAutomations(3);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 7, name: "Daily report" });
    expect(getOrCreateWorkspaceRecord).toHaveBeenCalledWith(3);
    expect(getOrCreateWorkspace).not.toHaveBeenCalled();
  });
});

describe("runUserAutomationById", () => {
  it("claims the occurrence before starting the mission", async () => {
    const { updates, wheres } = fakeDb(baseRow, [{ id: 7 }]);

    const result = await runUserAutomationById(7, now);

    expect(result).toMatchObject({ skipped: false, success: true });
    // The claim is the first write and consumes the occurrence up front.
    // Then: runtime merge at start, runtime merge + clear error at finish,
    // and the guarded anchor re-assert.
    expect(updates).toHaveLength(4);
    // The finish-time anchor write matches only while the anchor still
    // holds this run's claim, so a mid-run edit's re-anchor survives.
    expect(updates[3].set).toMatchObject({ lastRunAt: now });
    const anchorValues = flattenSqlValues(wheres[3]);
    expect(
      anchorValues.some(value => value instanceof Date && value.getTime() === now.getTime())
    ).toBe(true);
    expect(anchorValues.map(String).join(" ")).toContain(" and ");
    expect(updates[0].claimed).toBe(true);
    expect(updates[0].set).toMatchObject({ lastRunAt: now });
    expect(executeWebAgentRun).toHaveBeenCalledTimes(1);
    expect(executeWebAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 3, chatId: 99, content: "mission prompt" })
    );
  });

  it("skips when another dispatcher already claimed the occurrence", async () => {
    const { updates } = fakeDb(baseRow, []); // claim matched zero rows

    const result = await runUserAutomationById(7, now);

    expect(result).toEqual({ skipped: true });
    expect(updates).toHaveLength(1); // only the failed claim attempt
    expect(createChatForUser).not.toHaveBeenCalled();
    expect(executeWebAgentRun).not.toHaveBeenCalled();
    expect(createWorkspaceFileForUser).not.toHaveBeenCalled();
  });

  it("keeps the occurrence consumed when the run fails", async () => {
    const { updates } = fakeDb(baseRow, [{ id: 7 }]);
    executeWebAgentRun.mockRejectedValueOnce(new Error("boom"));

    const result = await runUserAutomationById(7, now);

    expect(result).toMatchObject({ skipped: false, success: false });
    // Claim + definition write + failure write. Nothing rolls lastRunAt back,
    // so the failed occurrence cannot be re-dispatched on the next tick.
    expect(updates).toHaveLength(3);
    expect(updates[0].claimed).toBe(true);
    expect(updates[0].set).toMatchObject({ lastRunAt: now });
    const writesWithLastRunAt = updates.filter(
      update => "lastRunAt" in update.set
    );
    expect(writesWithLastRunAt).toHaveLength(1);
    expect(writesWithLastRunAt[0].set.lastRunAt).toEqual(now);
    // A non-"Nova ..." failure is stored as the fixed user-facing line.
    expect(updates[2].set).toMatchObject({
      lastError: "Nova could not complete this automation. Please try again later.",
    });
  });

  it("skips a missing or disabled row without writing anything", async () => {
    const missing = fakeDb(undefined, [{ id: 7 }]);
    await expect(runUserAutomationById(7, now)).resolves.toEqual({ skipped: true });
    expect(missing.updates).toHaveLength(0);

    const disabled = fakeDb({ ...baseRow, enabled: false }, [{ id: 7 }]);
    await expect(runUserAutomationById(7, now)).resolves.toEqual({ skipped: true });
    expect(disabled.updates).toHaveLength(0);
    expect(executeWebAgentRun).not.toHaveBeenCalled();
  });

  it("passes the pre-claim last run to the prompt as history", async () => {
    fakeDb(baseRow, [{ id: 7 }]);
    await runUserAutomationById(7, now);
    expect(buildAutonomousMissionPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ previousRunAt })
    );
  });

  it("runs when the row still owes the occurrence the tick proved due", async () => {
    // baseRow is daily 09:00 UTC anchored at 2026-08-17T09:00Z, so the
    // occurrence due at `now` is 2026-08-18T09:00Z.
    const { updates } = fakeDb(baseRow, [{ id: 7 }]);
    const result = await runUserAutomationById(7, now, {
      expectedNextFireAt: new Date("2026-08-18T09:00:00.000Z"),
    });
    expect(result).toMatchObject({ skipped: false, success: true });
    expect(updates[0].claimed).toBe(true);
  });

  it("skips when the schedule moved after the tick proved the row due", async () => {
    // The scan handed off an 18:00 occurrence, but the row as read now
    // (edited/rescheduled in between) next fires at 09:00 - running would
    // execute the new schedule at the old schedule's moment.
    const { updates } = fakeDb(baseRow, [{ id: 7 }]);
    const result = await runUserAutomationById(7, now, {
      expectedNextFireAt: new Date("2026-08-18T18:00:00.000Z"),
    });
    expect(result).toEqual({ skipped: true });
    expect(updates).toHaveLength(0);
    expect(executeWebAgentRun).not.toHaveBeenCalled();
  });

  it("writes runtime back as an atomic JSON merge, not a whole-definition snapshot", async () => {
    // A snapshot write would clobber a concurrent edit's definition (its
    // schedule-semantics stamp, its prompt edits) when this run finishes.
    const { updates } = fakeDb(
      { ...baseRow, definition: { scheduleSemantics: "wall-clock" } },
      [{ id: 7 }]
    );
    await runUserAutomationById(7, now);
    const definitionWrites = updates.filter(update => "definition" in update.set);
    expect(definitionWrites.length).toBeGreaterThan(0);
    for (const write of definitionWrites) {
      const chunks = (write.set.definition as { queryChunks?: unknown }).queryChunks;
      expect(Array.isArray(chunks)).toBe(true);
    }
  });
});

describe("updateUserAutomation re-anchoring", () => {
  it("keeps the anchor for a name-only edit of a live schedule", async () => {
    // The settings PATCH forwards enabled:true and the unchanged cron even
    // for a rename; resetting lastRunAt here would swallow the occurrence
    // that is still pending today.
    const { updates } = fakeDb(baseRow, [baseRow]);
    await expect(
      updateUserAutomation(3, 7, { name: "Renamed" })
    ).resolves.toBeDefined();
    expect(updates).toHaveLength(1);
    expect(updates[0].set).not.toHaveProperty("lastRunAt");
  });

  it("re-anchors when a live schedule's cron changes without an enabled flag", async () => {
    // The workspace-key API edits only the cron; with yesterday's anchor an
    // hourly result would look overdue and fire at the edit moment.
    const { updates } = fakeDb(baseRow, [baseRow]);
    await updateUserAutomation(3, 7, { scheduleCron: "0 0 * * * *" });
    expect(updates[0].set).toMatchObject({ scheduleCron: "0 0 * * * *" });
    expect(updates[0].set).toHaveProperty("lastRunAt");
  });

  it("re-anchors when a disabled schedule is enabled", async () => {
    const { updates } = fakeDb(
      { ...baseRow, enabled: false },
      [{ ...baseRow, enabled: true }]
    );
    await updateUserAutomation(3, 7, { enabled: true });
    expect(updates[0].set).toHaveProperty("lastRunAt");
  });

  it("does not re-anchor when a schedule is disabled", async () => {
    const { updates } = fakeDb(baseRow, [{ ...baseRow, enabled: false }]);
    await updateUserAutomation(3, 7, { enabled: false });
    expect(updates[0].set).not.toHaveProperty("lastRunAt");
  });

  it("re-anchors when only the timezone changes", async () => {
    // Under wall-clock semantics the same cron text in a new zone is a
    // different schedule; keeping yesterday's anchor would make it look
    // overdue and fire at the edit moment.
    const { updates } = fakeDb(baseRow, [{ ...baseRow, scheduleTimezone: "Asia/Tokyo" }]);
    await updateUserAutomation(3, 7, { scheduleTimezone: "Asia/Tokyo" });
    expect(updates[0].set).toHaveProperty("lastRunAt");
  });

  it("does not re-anchor when the timezone is resent unchanged", async () => {
    // The editor sends the whole form on every save; an unchanged zone must
    // not swallow a pending occurrence any more than an unchanged cron does.
    const { updates } = fakeDb(baseRow, [baseRow]);
    await updateUserAutomation(3, 7, { scheduleTimezone: "UTC", name: "Renamed" });
    expect(updates[0].set).not.toHaveProperty("lastRunAt");
  });

  it("re-anchors when the wall-clock marker is cleared under an identical cron", async () => {
    // The workspace frequency update strips the marker while installing a
    // preset cron that can equal the stored text. The interpretation
    // flipped, so yesterday's anchor would read today's 09:00 occurrence
    // as overdue and dispatch immediately.
    const wallClockRow = { ...baseRow, definition: { scheduleSemantics: "wall-clock" } };
    const { updates } = fakeDb(wallClockRow, [wallClockRow]);
    await updateUserAutomation(
      3,
      7,
      { frequency: "daily", scheduleCron: "0 0 9 * * *" },
      { clearScheduleSemantics: true }
    );
    expect(updates[0].set).toHaveProperty("lastRunAt");
    // The clear is an atomic JSONB key removal, not a definition snapshot.
    const chunks = (updates[0].set.definition as { queryChunks?: unknown }).queryChunks;
    expect(Array.isArray(chunks)).toBe(true);
  });

  it("re-anchors when a legacy row is stamped wall-clock with the same cron text", async () => {
    // Stamping flips the reading from UTC to the stored zone; the instant
    // changes even though neither cron nor zone text moved.
    const { updates } = fakeDb(baseRow, [baseRow]);
    await updateUserAutomation(3, 7, {
      definition: { scheduleSemantics: "wall-clock" },
    });
    expect(updates[0].set).toHaveProperty("lastRunAt");
  });

  it("keeps the anchor when the schedule semantics are unchanged", async () => {
    const wallClockRow = { ...baseRow, definition: { scheduleSemantics: "wall-clock" } };
    const { updates } = fakeDb(wallClockRow, [wallClockRow]);
    await updateUserAutomation(3, 7, {
      definition: { scheduleSemantics: "wall-clock", note: "x" },
    });
    expect(updates[0].set).not.toHaveProperty("lastRunAt");
  });

  it("includes expectedUpdatedAt in the UPDATE predicate", async () => {
    // Two saves anchored to the same version must not both land: the guard
    // lives in the WHERE clause, not in a read-then-compare.
    const expected = new Date("2026-08-18T08:00:00.000Z");
    const { updates, wheres } = fakeDb(baseRow, [baseRow]);
    await updateUserAutomation(
      3,
      7,
      { name: "Renamed" },
      { expectedUpdatedAt: expected }
    );
    expect(wheres).toHaveLength(1);
    const values = flattenSqlValues(wheres[0]);
    expect(
      values.some(value => value instanceof Date && value.getTime() === expected.getTime())
    ).toBe(true);
    // The guard is conjoined with the id predicate, not a standalone check.
    expect(values.map(String).join(" ")).toContain(" and ");
    expect(updates[0].set).not.toHaveProperty("expectedUpdatedAt");
  });

  it("preserves the stored runtime atomically when preserveStoredRuntime is set", async () => {
    // The runner writes its runtime under the claim timestamp, so the
    // version guard can still match after a fresh runtime landed. The
    // UPDATE itself must overlay the stored runtime (read inside the
    // statement) rather than trusting the caller's definition snapshot.
    const { updates } = fakeDb(baseRow, [baseRow]);
    await updateUserAutomation(
      3,
      7,
      {
        definition: {
          intent: "revised",
          runtime: { chatId: "stale-chat" },
        },
      },
      { preserveStoredRuntime: true }
    );
    const values = flattenSqlValues(updates[0].set.definition);
    const sqlText = values.map(String).join(" ");
    // The stored runtime is extracted from the column and overlaid with
    // jsonb_build_object, after (outside) the incoming-definition merge.
    expect(sqlText).toContain("jsonb_build_object");
    expect(sqlText).toContain("runtime");
    expect(sqlText.indexOf("||")).toBeLessThan(
      sqlText.indexOf("jsonb_build_object")
    );
    // A runtime-less stored row must not gain a bogus `runtime: null` key:
    // the statement strips the key when the stored block is absent.
    expect(sqlText).toContain("case when");
  });

  it("keeps a runner runtime written under an unchanged updatedAt", async () => {
    // Regression for the edit race: the runner finishes a run while the
    // edit planner works, writing its final runtime with the SAME
    // timestamp the row already carries (its claim time). The version
    // guard therefore still matches, so only the atomic overlay can save
    // the fresh runtime - and the revised definition must not resurrect
    // keys the revision dropped (here: the old `steps`).
    const claimAt = new Date("2026-08-18T09:00:00.000Z");
    const row = {
      ...baseRow,
      updatedAt: claimAt,
      definition: {
        intent: "old",
        steps: ["stale step"],
        runtime: { chatId: "mission-1", lastRunSummary: "fresh summary" },
      },
    };
    const { updates } = fakeDb(row, [row]);
    await updateUserAutomation(
      3,
      7,
      {
        name: "Renamed",
        definition: {
          intent: "revised",
          runtime: { chatId: "mission-1", lastRunSummary: "stale summary" },
        },
      },
      { expectedUpdatedAt: claimAt, preserveStoredRuntime: true }
    );
    const sqlText = flattenSqlValues(updates[0].set.definition)
      .map(String)
      .join(" ");
    // Revised definition is the merge base (no stored-definition merge
    // first), the stored runtime overlays last, and the version guard
    // still pins the write to the claim timestamp.
    expect(sqlText.indexOf("coalesce")).toBeGreaterThan(sqlText.indexOf("||"));
    expect(sqlText.indexOf("jsonb_build_object")).toBeGreaterThan(0);
    expect(sqlText).toContain("case when");
  });

  it("returns undefined when the version guard matches no row", async () => {
    const { } = fakeDb(baseRow, []);
    await expect(
      updateUserAutomation(
        3,
        7,
        { name: "Renamed" },
        { expectedUpdatedAt: new Date("2026-08-18T08:00:00.000Z") }
      )
    ).resolves.toBeUndefined();
  });
});

describe("withPreservedRuntime", () => {
  it("overlays the existing runtime onto a client-sent definition", async () => {
    const existing = { intent: "report", runtime: { chatId: "c1", lastRunSummary: "s" } };
    const incoming = { intent: "revised" };
    expect(withPreservedRuntime(existing, incoming)).toEqual({
      intent: "revised",
      runtime: { chatId: "c1", lastRunSummary: "s" },
    });
    // The caller's object is not mutated.
    expect(incoming).toEqual({ intent: "revised" });
  });

  it("passes the incoming definition through when there is no runtime to keep", () => {
    expect(withPreservedRuntime({ intent: "x" }, { intent: "y" })).toEqual({ intent: "y" });
    expect(withPreservedRuntime(undefined, { intent: "y" })).toEqual({ intent: "y" });
    expect(withPreservedRuntime({ runtime: "nope" }, { intent: "y" })).toEqual({ intent: "y" });
  });
});

describe("withPreservedScheduleSemantics", () => {
  it("restores the wall-clock marker onto a definition sent without it", () => {
    // A definition-only PATCH must not silently unstamp a wall-clock row
    // and flip its unchanged cron back to the UTC reading.
    const existing = { scheduleSemantics: "wall-clock", runtime: { chatId: "c1" } };
    expect(withPreservedScheduleSemantics(existing, { intent: "x" })).toEqual({
      intent: "x",
      scheduleSemantics: "wall-clock",
    });
  });

  it("leaves legacy rows untouched", () => {
    expect(withPreservedScheduleSemantics({ intent: "x" }, { intent: "y" })).toEqual({ intent: "y" });
    expect(withPreservedScheduleSemantics(undefined, { intent: "y" })).toEqual({ intent: "y" });
    expect(
      withPreservedScheduleSemantics({ scheduleSemantics: "utc" }, { intent: "y" })
    ).toEqual({ intent: "y" });
  });
});
