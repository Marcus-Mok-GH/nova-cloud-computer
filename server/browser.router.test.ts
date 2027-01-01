import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";
const workspace = vi.fn(async (ownerId: number) => ({
  browserSandboxId: ownerId === 3 ? null : "desktop-" + ownerId,
}));
const readRecording = vi.fn(
  async (_input: unknown): Promise<{ status: "ready" | "pending" | "unavailable"; dataUri?: string }> => ({
    status: "unavailable",
  })
);
const client = { connect: vi.fn(), create: vi.fn() };
const getClient = vi.fn(() => client);
vi.mock("./e2b", () => ({ getE2BClient: getClient }));
vi.mock("./desktopBrowser", () => ({
  readDesktopRecording: readRecording,
  peekDesktopScreen: vi.fn(),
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
  getOrCreateWorkspace: workspace,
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
beforeEach(() => vi.clearAllMocks());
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
    expect(await appRouter.createCaller(context(1)).browser.recording({ id })).toEqual({ status: "pending" });
  });

  it("returns unavailable without a saved browser sandbox", async () => {
    expect(
      await appRouter.createCaller(context(3)).browser.recording({ id })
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
