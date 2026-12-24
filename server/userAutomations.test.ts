import { beforeEach, describe, expect, it, vi } from "vitest";

const createWorkspaceFileForUser = vi.fn();
const createChatForUser = vi.fn();
const getChatForUser = vi.fn();
const getOrCreateWorkspace = vi.fn();
const requireDb = vi.fn();
const executeWebAgentRun = vi.fn();
const buildAutonomousMissionPrompt = vi.fn(() => "mission prompt");

vi.mock("./db", () => ({
  createWorkspaceFileForUser,
  createChatForUser,
  getChatForUser,
  getOrCreateWorkspace,
}));
vi.mock("./db/core", () => ({ requireDb }));
vi.mock("./agentRuns", () => ({ executeWebAgentRun }));
vi.mock("./autonomousMission", () => ({ buildAutonomousMissionPrompt }));

const { runUserAutomationById } = await import("./userAutomations");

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
        where: vi.fn(() => {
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
  return { db, updates };
}

const baseRow = {
  id: 7,
  ownerId: 3,
  enabled: true,
  name: "Daily report",
  instructions: "Summarize the workspace",
  executionPrompt: "Write the report",
  args: {},
  definition: {},
  lastRunAt: previousRunAt,
  lastError: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  getChatForUser.mockResolvedValue(true);
  createChatForUser.mockResolvedValue({ id: 99 });
  createWorkspaceFileForUser.mockResolvedValue({ id: 55 });
  executeWebAgentRun.mockResolvedValue({
    message: { content: "Report body" },
    outOfBudget: false,
    runId: 111,
  });
});

describe("runUserAutomationById", () => {
  it("claims the occurrence before starting the mission", async () => {
    const { updates } = fakeDb(baseRow, [{ id: 7 }]);

    const result = await runUserAutomationById(7, now);

    expect(result).toMatchObject({ skipped: false, success: true });
    // The claim is the first write and consumes the occurrence up front.
    expect(updates).toHaveLength(3);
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
});
