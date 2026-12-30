import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireDb: vi.fn(),
  initWorkspacePersistentVm: vi.fn(),
  cancelActiveAgentVmRunsForUser: vi.fn(),
}));

vi.mock("./core", () => ({ requireDb: mocks.requireDb }));
vi.mock("../e2b", () => ({
  deleteSandboxSnapshot: vi.fn(),
  destroyPersistentSandbox: vi.fn(),
  initWorkspacePersistentVm: mocks.initWorkspacePersistentVm,
}));
vi.mock("./agentRuns", () => ({
  cancelActiveAgentVmRunsForUser: mocks.cancelActiveAgentVmRunsForUser,
}));

const { getOrCreateWorkspaceRecord } = await import("./workspace");

function databaseFor(rows: Array<Array<Record<string, unknown>>>) {
  const insertedValues: Array<Record<string, unknown>> = [];
  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => rows.shift() ?? []),
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((value: Record<string, unknown>) => {
        insertedValues.push(value);
        return { onConflictDoNothing: vi.fn(async () => undefined) };
      }),
    })),
  };
  mocks.requireDb.mockResolvedValue(db);
  return { db, insertedValues };
}

describe("getOrCreateWorkspaceRecord", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns an existing row without initializing its sandbox", async () => {
    const workspace = { id: 31, ownerId: 3, name: "Space", persistentSandboxId: null };
    const { db } = databaseFor([[workspace]]);

    await expect(getOrCreateWorkspaceRecord(3)).resolves.toEqual(workspace);

    expect(db.select).toHaveBeenCalledTimes(1);
    expect(mocks.initWorkspacePersistentVm).not.toHaveBeenCalled();
  });

  it("creates and returns a missing workspace row without initializing its sandbox", async () => {
    const workspace = { id: 32, ownerId: 4, name: "My Nova Space", persistentSandboxId: null };
    const { db, insertedValues } = databaseFor([[], [workspace]]);

    await expect(getOrCreateWorkspaceRecord(4)).resolves.toEqual(workspace);

    expect(insertedValues).toEqual([{ ownerId: 4, name: "My Nova Space" }]);
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(mocks.initWorkspacePersistentVm).not.toHaveBeenCalled();
  });
});
