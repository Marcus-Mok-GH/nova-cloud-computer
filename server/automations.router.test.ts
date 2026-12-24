import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";

const getAutomationRecordForUser = vi.fn();
const updateAutomationForUser = vi.fn();

vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  getDailyCreditStatusForUser: vi.fn(async () => ({ region: "global", creditDay: "2026-09-24", dailyCredits: 500, usedCredits: 0, remainingCredits: 500, creditValueCents: 1 })),
  getActiveCustomModelForUser: vi.fn(async () => null),
  getAutomationRecordForUser,
  updateAutomationForUser,
  listAutomationsForUser: vi.fn(),
  listAutomationRunsForUser: vi.fn(),
  getTelegramSettingsForUser: vi.fn(), saveTelegramSettingsForUser: vi.fn(), getTelegramCredentialsForUser: vi.fn(), updateTelegramChatForUser: vi.fn(), deleteTelegramSettingsForUser: vi.fn(),
  createWorkspaceFolderForUser: vi.fn(), updateWorkspaceFolderForUser: vi.fn(), deleteWorkspaceFolderForUser: vi.fn(),
  createWorkspaceFileForUser: vi.fn(), updateWorkspaceFileForUser: vi.fn(), deleteWorkspaceFileForUser: vi.fn(),
  createChatForUser: vi.fn(), listChatMessagesForUser: vi.fn(), getWorkspaceComputer: vi.fn(),
  getOrCreateWorkspace: vi.fn(), getWorkspaceDashboard: vi.fn(), getWorkspaceModelSettingsForUser: vi.fn(), updateWorkspaceModelSettingsForUser: vi.fn(),
  createCustomModelForUser: vi.fn(), deleteCustomModelForUser: vi.fn(), createProjectForUser: vi.fn(), createTaskForUser: vi.fn(), deleteProjectForUser: vi.fn(), deleteTaskForUser: vi.fn(), getProjectForUser: vi.fn(), listProjectsForUser: vi.fn(), listTasksForUser: vi.fn(), updateProjectForUser: vi.fn(), updateTaskStatusForUser: vi.fn(),
}));
vi.mock("./automations", () => ({ runDueAutomationsForUser: vi.fn() }));
vi.mock("./agentVm", () => ({ getAgentVmStatus: vi.fn(), listAgentVmRuns: vi.fn(), startAgentVmRun: vi.fn(), cancelAgentVmRun: vi.fn() }));
vi.mock("./telegram", () => ({ validateTelegramBotToken: vi.fn(), discoverTelegramChat: vi.fn(), sendTelegramMessage: vi.fn() }));
vi.mock("./workspace/workspaceAgent", () => ({ runWorkspaceAgent: vi.fn() }));
vi.mock("./aiGateway", () => ({ getAiGatewayStatus: vi.fn(), completeWithAiGateway: vi.fn(), AiGatewayClientError: class extends Error {} }));

const { appRouter } = await import("./routers");

function context(id: number): TrpcContext {
  return {
    user: { id, openId: String(id), name: null, email: null, loginMethod: "test", role: "user", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() },
    req: { headers: { cookie: "app_session_id=owner-session" } } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}

describe("automation schedule registration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateAutomationForUser.mockImplementation(async (_ownerId: number, id: number, input: { enabled: boolean }) => ({ id, enabled: input.enabled, scheduleActive: input.enabled }));
  });

  it("enables the account-owned automation through the database alone", async () => {
    getAutomationRecordForUser.mockImplementation(async (ownerId: number, automationId: number) => ownerId === 1 && automationId === 17
      ? { id: 17, ownerId: 1, workspaceId: 31, kind: "workspace_digest", enabled: false }
      : undefined);

    const owner = appRouter.createCaller(context(1));
    await expect(owner.automations.update({ id: 17, enabled: true })).resolves.toMatchObject({ id: 17, enabled: true });
    expect(updateAutomationForUser).toHaveBeenCalledWith(1, 17, { enabled: true });
  });

  it("prevents another account from enabling an automation it does not own", async () => {
    getAutomationRecordForUser.mockResolvedValue(undefined);
    const stranger = appRouter.createCaller(context(2));

    await expect(stranger.automations.update({ id: 17, enabled: true })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(updateAutomationForUser).not.toHaveBeenCalled();
  });

  it("marks the automation disabled in the database when paused", async () => {
    getAutomationRecordForUser.mockResolvedValue({
      id: 17,
      ownerId: 1,
      workspaceId: 31,
      kind: "workspace_digest",
      enabled: true,
    });

    const owner = appRouter.createCaller(context(1));
    await expect(owner.automations.update({ id: 17, enabled: false })).resolves.toMatchObject({ id: 17, enabled: false });
    expect(updateAutomationForUser).toHaveBeenCalledWith(1, 17, { enabled: false });
  });
});
