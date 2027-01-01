import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { workspaces } from "../../drizzle/schema";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  from: vi.fn(),
  where: vi.fn(),
  limit: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  initWorkspacePersistentVm: vi.fn(),
}));
vi.mock("./core", () => ({
  requireDb: async () => mocks,
}));
vi.mock("../e2b", () => ({
  initWorkspacePersistentVm: mocks.initWorkspacePersistentVm,
  destroyPersistentSandbox: vi.fn(),
  deleteSandboxSnapshot: vi.fn(),
}));
vi.mock("./agentRuns", () => ({ cancelActiveAgentVmRunsForUser: vi.fn() }));

import { getStoredWorkspaceBrowserSandboxId } from "./workspace";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.select.mockReturnValue({ from: mocks.from });
  mocks.from.mockReturnValue({ where: mocks.where });
  mocks.where.mockReturnValue({ limit: mocks.limit });
});
afterEach(() => {
  expect(mocks.insert).not.toHaveBeenCalled();
  expect(mocks.update).not.toHaveBeenCalled();
  expect(mocks.initWorkspacePersistentVm).not.toHaveBeenCalled();
});

describe("saved browser sandbox lookup", () => {
  it.each([
    ["no workspace", []],
    [
      "no saved desktop",
      [{ browserSandboxId: null, persistentSandboxId: "durable-only" }],
    ],
  ])("returns null with %s without provisioning", async (_label, rows) => {
    mocks.limit.mockResolvedValue(rows);
    expect(await getStoredWorkspaceBrowserSandboxId(7)).toBeNull();
    expect(mocks.select).toHaveBeenCalledWith({
      browserSandboxId: workspaces.browserSandboxId,
    });
    expect(mocks.from).toHaveBeenCalledWith(workspaces);
    expect(mocks.where).toHaveBeenCalledWith(eq(workspaces.ownerId, 7));
    expect(mocks.limit).toHaveBeenCalledWith(1);
    for (const query of [mocks.select, mocks.from, mocks.where, mocks.limit]) {
      expect(query).toHaveBeenCalledOnce();
    }
  });

  it("selects each caller's desktop using the owner filter", async () => {
    for (const ownerId of [7, 19]) {
      mocks.where.mockImplementation(condition => {
        expect(condition).toEqual(eq(workspaces.ownerId, ownerId));
        return { limit: mocks.limit };
      });
      mocks.limit.mockResolvedValueOnce([
        {
          browserSandboxId: "desktop-" + ownerId,
          persistentSandboxId: "durable-other",
        },
      ]);
      expect(await getStoredWorkspaceBrowserSandboxId(ownerId)).toBe(
        "desktop-" + ownerId
      );
    }
    expect(mocks.select).toHaveBeenCalledTimes(2);
    expect(mocks.from).toHaveBeenCalledWith(workspaces);
  });
});
