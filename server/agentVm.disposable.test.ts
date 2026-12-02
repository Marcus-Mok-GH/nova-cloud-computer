import { beforeEach, describe, expect, it, vi } from "vitest";

const assertHostedVmAllowed = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("./disposableAccount", () => {
  class DisposableAccountError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "DisposableAccountError";
    }
  }
  return {
    assertHostedVmAllowed,
    DisposableAccountError,
    HOSTED_VM_BLOCKED_MESSAGE:
      "Hosted virtual machines are not available on temporary-email accounts. Connect your own machine over SSH from Settings → Connections, or use another connection there.",
  };
});

const createAgentVmRunForUser = vi.hoisted(() => vi.fn(async () => ({ id: 9, task: "t" })));
const ensurePersistentSandbox = vi.hoisted(() => vi.fn(async () => ({ sandboxId: "sbx-1" })));

vi.mock("./e2b", () => ({
  getE2BClient: vi.fn(() => ({ create: vi.fn(), connect: vi.fn() })),
  isE2BConfigured: vi.fn(() => true),
  pauseE2BSandbox: vi.fn(async () => true),
  runE2BTaskInPersistentSandbox: vi.fn(async () => ({
    sandboxId: "sbx-1",
    output: "done",
    uploadedFileCount: 0,
  })),
  ensurePersistentSandbox,
  getE2BSandboxStatus: vi.fn(async () => "active" as const),
  withE2BWorkspaceLock: vi.fn((_owner: number, _workspace: number, operation: () => unknown) => operation()),
  buildE2BWorkspaceBundle: vi.fn(() => ({ manifest: [], uploads: [] })),
}));

vi.mock("./workspace/workspaceSync", () => ({
  restoreWorkspaceToE2B: vi.fn(async () => 0),
  persistE2BWorkspace: vi.fn(async () => 0),
}));

vi.mock("./sandboxWorkspace", () => ({ pauseAgentSandbox: vi.fn(async () => true) }));

vi.mock("./db", () => ({
  getWorkspaceComputer: vi.fn(async () => ({
    workspace: { id: 31, persistentSandboxId: "sbx-1" },
    files: [],
    folders: [],
  })),
  getStoredWorkspaceSandboxId: vi.fn(async () => ({ persistentSandboxId: "sbx-1" })),
  createAgentVmRunForUser,
  createWorkspaceFileForUser: vi.fn(async () => ({ id: 44 })),
  listAgentVmRunsForUser: vi.fn(async () => []),
  updateAgentVmRunForUser: vi.fn(async () => ({ id: 9 })),
  updateWorkspacePersistentSandbox: vi.fn(async () => undefined),
}));

const { startAgentVmRun } = await import("./agentVm");
const { DisposableAccountError } = await import("./disposableAccount");

beforeEach(() => {
  assertHostedVmAllowed.mockReset();
  createAgentVmRunForUser.mockClear();
  ensurePersistentSandbox.mockClear();
});

describe("startAgentVmRun refuses hosted compute for throwaway accounts", () => {
  it("does not create a run when the account is flagged", async () => {
    assertHostedVmAllowed.mockRejectedValueOnce(
      new DisposableAccountError(
        "Hosted virtual machines are not available on temporary-email accounts. Connect your own machine over SSH from Settings → Connections, or use another connection there."
      )
    );
    await expect(startAgentVmRun(14, { task: "ls" })).rejects.toThrow(/Connect your own machine/);
    expect(createAgentVmRunForUser).not.toHaveBeenCalled();
    expect(ensurePersistentSandbox).not.toHaveBeenCalled();
  });
});
