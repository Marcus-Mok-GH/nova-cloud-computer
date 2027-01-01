import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";
const workspace = vi.fn(
  async (ownerId: number): Promise<string | null> =>
    ownerId === 3 || ownerId === 4 ? null : "desktop-" + ownerId
);
const provisionWorkspace = vi.fn();
const peekScreen = vi.fn();
const readRecording = vi.fn(
  async (
    _input: unknown
  ): Promise<{
    status: "ready" | "pending" | "unavailable";
    dataUri?: string;
  }> => ({
    status: "unavailable",
  })
);
const client = { connect: vi.fn(), create: vi.fn() };
const getClient = vi.fn((): typeof client | null => client);
vi.mock("./e2b", () => ({ getE2BClient: getClient }));
vi.mock("./desktopBrowser", () => ({
  readDesktopRecording: readRecording,
  peekDesktopScreen: peekScreen,
}));
vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  getDailyCreditStatusForUser: vi.fn(async () => ({
    region: "global",
    creditDay: "2026-09-24",
    dailyCredits: 500,
    usedCredits: 0,
    remainingCredits: 500,
    creditValueCents: 1,
  })),
  getActiveCustomModelForUser: vi.fn(async () => null),
  getTelegramSettingsForUser: vi.fn(),
  saveTelegramSettingsForUser: vi.fn(),
  getTelegramCredentialsForUser: vi.fn(),
  updateTelegramChatForUser: vi.fn(),
  deleteTelegramSettingsForUser: vi.fn(),
  createWorkspaceFolderForUser: vi.fn(),
  updateWorkspaceFolderForUser: vi.fn(),
  deleteWorkspaceFolderForUser: vi.fn(),
  createWorkspaceFileForUser: vi.fn(),
  updateWorkspaceFileForUser: vi.fn(),
  deleteWorkspaceFileForUser: vi.fn(),
  createChatForUser: vi.fn(),
  listChatMessagesForUser: vi.fn(),
  getWorkspaceComputer: vi.fn(),
  getOrCreateWorkspace: provisionWorkspace,
  getStoredWorkspaceBrowserSandboxId: workspace,
  getWorkspaceDashboard: vi.fn(),
  getWorkspaceModelSettingsForUser: vi.fn(),
  updateWorkspaceModelSettingsForUser: vi.fn(),
  createCustomModelForUser: vi.fn(),
  deleteCustomModelForUser: vi.fn(),
  createProjectForUser: vi.fn(),
  createTaskForUser: vi.fn(),
  deleteProjectForUser: vi.fn(),
  deleteTaskForUser: vi.fn(),
  getProjectForUser: vi.fn(),
  listProjectsForUser: vi.fn(),
  listTasksForUser: vi.fn(),
  updateProjectForUser: vi.fn(),
  updateTaskStatusForUser: vi.fn(),
}));
vi.mock("./agentVm", () => ({
  getAgentVmStatus: vi.fn(),
  listAgentVmRuns: vi.fn(async () => []),
  startAgentVmRun: vi.fn(),
  cancelAgentVmRun: vi.fn(),
}));
vi.mock("./telegram", () => ({
  validateTelegramBotToken: vi.fn(),
  discoverTelegramChat: vi.fn(),
  sendTelegramMessage: vi.fn(),
}));
vi.mock("./workspace/workspaceAgent", () => ({ runWorkspaceAgent: vi.fn() }));
const { appRouter } = await import("./routers");
function context(id: number): TrpcContext {
  return {
    user: {
      id,
      openId: String(id),
      name: null,
      email: null,
      loginMethod: "test",
      role: "user",
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSignedIn: new Date(),
    },
    req: {} as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}

const id = "12345678-1234-4234-8234-123456789abc";
beforeEach(() => {
  vi.clearAllMocks();
  getClient.mockReturnValue(client);
  peekScreen.mockResolvedValue({ ok: false });
});
afterEach(() => {
  expect(provisionWorkspace).not.toHaveBeenCalled();
  expect(client.create).not.toHaveBeenCalled();
  expect(client.connect).not.toHaveBeenCalled();
});
describe("browser recording protected query", () => {
  it("always resolves the caller's own browser sandbox, ignoring supplied paths or sandbox IDs", async () => {
    for (const ownerId of [1, 2]) {
      await appRouter.createCaller(context(ownerId)).browser.recording({
        id,
        sandboxId: "victim",
        path: "/etc/passwd",
      } as any);
      expect(workspace).toHaveBeenLastCalledWith(ownerId);
      expect(readRecording).toHaveBeenLastCalledWith({
        client,
        sandboxId: "desktop-" + ownerId,
        id,
      });
    }
  });
  it("returns only status even if the reader accidentally includes media", async () => {
    readRecording.mockResolvedValueOnce({
      status: "ready",
      dataUri: "data:video/mp4;base64,c2VjcmV0",
    });
    expect(
      await appRouter.createCaller(context(1)).browser.recording({ id })
    ).toEqual({ status: "ready" });
    readRecording.mockResolvedValueOnce({
      status: "unavailable",
      dataUri: "unexpected video",
    });
    expect(
      await appRouter.createCaller(context(1)).browser.recording({ id })
    ).toEqual({ status: "unavailable" });
  });

  it("preserves pending status for persisted groups", async () => {
    readRecording.mockResolvedValueOnce({ status: "pending" });
    expect(
      await appRouter.createCaller(context(1)).browser.recording({ id })
    ).toEqual({ status: "pending" });
  });

  it.each([
    [3, "no saved desktop"],
    [4, "no workspace"],
  ] as const)("returns unavailable with %s (%s)", async ownerId => {
    expect(
      await appRouter.createCaller(context(ownerId)).browser.recording({ id })
    ).toEqual({ status: "unavailable" });
    expect(readRecording).not.toHaveBeenCalled();
  });
  it("rejects anonymous access and invalid recording IDs", async () => {
    await expect(
      appRouter
        .createCaller({ ...context(1), user: null })
        .browser.recording({ id })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      appRouter
        .createCaller(context(1))
        .browser.recording({ id: "../../etc/passwd" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(readRecording).not.toHaveBeenCalled();
  });
});

describe("browser frame protected query", () => {
  it.each([1, 2])("reads only owner %s's saved desktop", async ownerId => {
    peekScreen.mockResolvedValueOnce({
      ok: true,
      dataUri: "data:image/png;base64,frame",
    });
    expect(
      await appRouter.createCaller(context(ownerId)).browser.frame()
    ).toEqual({
      ready: true,
      frame: "data:image/png;base64,frame",
    });
    expect(workspace).toHaveBeenCalledWith(ownerId);
    expect(peekScreen).toHaveBeenCalledWith({
      client,
      sandboxId: "desktop-" + ownerId,
    });
  });

  it.each([
    [3, "no saved desktop"],
    [4, "no workspace"],
  ] as const)("returns not ready with %s (%s)", async ownerId => {
    expect(
      await appRouter.createCaller(context(ownerId)).browser.frame()
    ).toEqual({ ready: false });
    expect(workspace).toHaveBeenCalledWith(ownerId);
    expect(peekScreen).not.toHaveBeenCalled();
  });

  it("preserves not-ready and unavailable responses without a client", async () => {
    getClient.mockReturnValueOnce(null).mockReturnValueOnce(null);
    const browser = appRouter.createCaller(context(1)).browser;
    expect(await browser.frame()).toEqual({ ready: false });
    expect(await browser.recording({ id })).toEqual({ status: "unavailable" });
    expect(peekScreen).not.toHaveBeenCalled();
    expect(readRecording).not.toHaveBeenCalled();
  });

  it("returns not ready when the saved desktop has no frame", async () => {
    expect(await appRouter.createCaller(context(1)).browser.frame()).toEqual({
      ready: false,
    });
    expect(peekScreen).toHaveBeenCalledWith({ client, sandboxId: "desktop-1" });
  });

  it("rejects anonymous access before lookup", async () => {
    await expect(
      appRouter.createCaller({ ...context(1), user: null }).browser.frame()
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(workspace).not.toHaveBeenCalled();
    expect(peekScreen).not.toHaveBeenCalled();
  });
});
