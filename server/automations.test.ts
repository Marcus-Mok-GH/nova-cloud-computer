import { beforeEach, describe, expect, it, vi } from "vitest";

const db = {
  claimAutomationRun: vi.fn(),
  getActiveCustomModelForUser: vi.fn(async () => null),
  hasActiveAccessForUser: vi.fn(async () => true),
  createWorkspaceFileForUser: vi.fn(),
  getAutomationRecordById: vi.fn(),
  getAutomationRecordForUser: vi.fn(),
  getOrCreateWorkspace: vi.fn(),
  getWorkspaceComputer: vi.fn(),
  listAutomationRecordsForUser: vi.fn(),
  updateAutomationRun: vi.fn(),
  updateAutomationScheduleState: vi.fn(),
};

const e2b = {
  getE2BClient: vi.fn(() => ({})),
  runE2BTaskInPersistentSandbox: vi.fn(),
};

vi.mock("./db", () => db);
vi.mock("./e2b", () => e2b);

const { buildWorkspaceBriefing, getAutomationRunKey, runAutomationById, runDueAutomationsForUser } = await import("./automations");

const now = new Date("2026-08-18T08:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  db.getOrCreateWorkspace.mockResolvedValue({ id: 31, ownerId: 7 });
  db.listAutomationRecordsForUser.mockResolvedValue([]);
  e2b.getE2BClient.mockReturnValue({});
  e2b.runE2BTaskInPersistentSandbox.mockResolvedValue({
    sandboxId: "sbx-owner-7",
    output: JSON.stringify({
      name: "daily-workspace-briefing-2026-08-18.md",
      content: "# Daily workspace briefing\n\nGenerated inside the E2B sandbox.\n",
      mimeType: "text/markdown",
    }),
    uploadedFileCount: 0,
  });
});

describe("account-scoped automations", () => {
  it("creates a deterministic, content-safe private workspace briefing", () => {
    const briefing = buildWorkspaceBriefing({
      workspace: { name: "Private Nova" },
      folders: [{ name: "Projects" }],
      files: [
        { name: "launch.md", mimeType: "text/markdown", updatedAt: new Date("2026-08-18T07:00:00.000Z") },
        { name: "notes.txt", mimeType: "text/plain", updatedAt: new Date("2026-08-18T06:00:00.000Z") },
      ],
      chats: [{ title: "Launch planning", updatedAt: new Date("2026-08-18T07:30:00.000Z") }],
      settings: { workspaceRules: "Keep reports concise." },
    }, now);

    expect(briefing).toContain("# Daily workspace briefing");
    expect(briefing).toContain("Private Nova");
    expect(briefing).toContain("launch.md (text/markdown)");
    expect(briefing).toContain("Launch planning");
    expect(briefing).toContain("Keep reports concise.");
    expect(getAutomationRunKey("workspace_digest", now)).toBe("workspace_digest:2026-08-18");
  });

  it("writes a run and artifact only to the authenticated account workspace", async () => {
    db.listAutomationRecordsForUser.mockResolvedValue([
      { id: 9, ownerId: 7, workspaceId: 31, kind: "workspace_digest", enabled: true, lastRunAt: null },
    ]);
    db.claimAutomationRun.mockResolvedValue({ id: 12 });
    db.getWorkspaceComputer.mockResolvedValue({
      workspace: { name: "Owner space", persistentSandboxId: "sbx-owner-7" },
      folders: [],
      files: [],
      chats: [],
      settings: {},
    });
    db.createWorkspaceFileForUser.mockResolvedValue({ id: 44 });

    await expect(runDueAutomationsForUser(7, now)).resolves.toEqual({ processed: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(db.getOrCreateWorkspace).toHaveBeenCalledWith(7);
    expect(db.listAutomationRecordsForUser).toHaveBeenCalledWith(7);
    expect(db.claimAutomationRun).toHaveBeenCalledWith({ automationId: 9, ownerId: 7, workspaceId: 31, runKey: "workspace_digest:2026-08-18" });
    expect(db.getWorkspaceComputer).toHaveBeenCalledWith(7);
    expect(e2b.runE2BTaskInPersistentSandbox).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      workspaceId: 31,
      ownerId: 7,
      code: expect.stringContaining("artifact_path.write_text"),
    }));
    expect(db.createWorkspaceFileForUser).toHaveBeenCalledWith(7, {
      name: "daily-workspace-briefing-2026-08-18.md",
      content: "# Daily workspace briefing\n\nGenerated inside the E2B sandbox.\n",
      mimeType: "text/markdown",
    });
    expect(db.updateAutomationRun).toHaveBeenCalledWith(expect.objectContaining({ automationId: 9, ownerId: 7, workspaceId: 31, runId: 12, artifactFileId: 44, status: "succeeded" }));
    expect(db.updateAutomationScheduleState).toHaveBeenCalledWith(expect.objectContaining({ automationId: 9, ownerId: 7, workspaceId: 31, lastError: null }));
  });

  it("runs a scheduled callback only for the automation record matched by its id", async () => {
    db.getAutomationRecordById.mockResolvedValue({
      id: 9,
      ownerId: 7,
      workspaceId: 31,
      kind: "workspace_digest",
      enabled: true,
      lastRunAt: null,
    });
    db.claimAutomationRun.mockResolvedValue({ id: 12 });
    db.getWorkspaceComputer.mockResolvedValue({
      workspace: { name: "Owner space", persistentSandboxId: "sbx-owner-7" },
      folders: [],
      files: [],
      chats: [],
      settings: {},
    });
    db.createWorkspaceFileForUser.mockResolvedValue({ id: 44 });

    await expect(runAutomationById(9, now)).resolves.toEqual({ processed: 1, succeeded: 1, failed: 0, skipped: 0 });
    expect(db.getAutomationRecordById).toHaveBeenCalledWith(9);
    expect(db.listAutomationRecordsForUser).not.toHaveBeenCalled();
    expect(db.getOrCreateWorkspace).not.toHaveBeenCalled();
    expect(db.claimAutomationRun).toHaveBeenCalledWith({ automationId: 9, ownerId: 7, workspaceId: 31, runKey: "workspace_digest:2026-08-18" });
    expect(db.createWorkspaceFileForUser).toHaveBeenCalledWith(7, expect.any(Object));
  });

  it("advances lastRunAt when today's run-key claim is already owned", async () => {
    // A manual run consumed today's occurrence earlier (or a run is in flight),
    // so the claim rejects while lastRunAt predates this fire. The row must
    // leave the due set now - otherwise every 30-second tick re-dispatches it
    // until tomorrow's new runKey claim succeeds.
    db.getAutomationRecordById.mockResolvedValue({
      id: 9,
      ownerId: 7,
      workspaceId: 31,
      kind: "workspace_digest",
      enabled: true,
      lastRunAt: null,
    });
    db.claimAutomationRun.mockResolvedValue(undefined);

    await expect(runAutomationById(9, now)).resolves.toEqual({ processed: 0, succeeded: 0, failed: 0, skipped: 1 });
    expect(db.updateAutomationScheduleState).toHaveBeenCalledWith(
      expect.objectContaining({ automationId: 9, ownerId: 7, workspaceId: 31, lastRunAt: expect.any(Date) })
    );
    expect(db.getWorkspaceComputer).not.toHaveBeenCalled();
    expect(db.updateAutomationRun).not.toHaveBeenCalled();
  });

  it("runs the first occurrence after enablement despite a same-day anchor", async () => {
    // Enabling at 07:00 writes lastRunAt as the activation anchor. The
    // 08:00 occurrence must still run: lastRunAt is not proof of a completed
    // run - the run-key claim is what blocks duplicates.
    db.getAutomationRecordById.mockResolvedValue({
      id: 9,
      ownerId: 7,
      workspaceId: 31,
      kind: "workspace_digest",
      enabled: true,
      lastRunAt: new Date("2026-08-18T07:00:00.000Z"),
    });
    db.claimAutomationRun.mockResolvedValue({ id: 12 });
    db.getWorkspaceComputer.mockResolvedValue({
      workspace: { name: "Owner space", persistentSandboxId: "sbx-owner-7" },
      folders: [],
      files: [],
      chats: [],
      settings: {},
    });
    db.createWorkspaceFileForUser.mockResolvedValue({ id: 44 });

    await expect(runAutomationById(9, now)).resolves.toEqual({
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    expect(db.updateAutomationRun).toHaveBeenCalledWith(
      expect.objectContaining({ automationId: 9, status: "succeeded" })
    );
  });

  it("consumes the occurrence on failure so the next tick cannot retry it", async () => {
    db.getAutomationRecordById.mockResolvedValue({
      id: 9,
      ownerId: 7,
      workspaceId: 31,
      kind: "workspace_digest",
      enabled: true,
      lastRunAt: null,
    });
    db.claimAutomationRun.mockResolvedValue({ id: 12 });
    db.getWorkspaceComputer.mockResolvedValue({
      workspace: { name: "Owner space", persistentSandboxId: "sbx-owner-7" },
      folders: [],
      files: [],
      chats: [],
      settings: {},
    });
    e2b.runE2BTaskInPersistentSandbox.mockRejectedValueOnce(
      new Error("sandbox down")
    );

    await expect(runAutomationById(9, now)).resolves.toEqual({
      processed: 1,
      succeeded: 0,
      failed: 1,
      skipped: 0,
    });
    // lastRunAt advances on failure too: the due-check anchor must move past
    // this occurrence or a failing row would be re-dispatched every tick.
    expect(db.updateAutomationScheduleState).toHaveBeenCalledWith(
      expect.objectContaining({
        automationId: 9,
        lastRunAt: now,
        lastError: expect.any(String),
      })
    );
  });

  it("does not rerun a duplicate request for the same account and day", async () => {
    db.listAutomationRecordsForUser.mockResolvedValue([
      { id: 9, ownerId: 7, workspaceId: 31, kind: "workspace_digest", enabled: true, lastRunAt: null },
    ]);
    db.claimAutomationRun.mockResolvedValue(undefined);

    await expect(runDueAutomationsForUser(7, now)).resolves.toEqual({ processed: 0, succeeded: 0, failed: 0, skipped: 1 });
    expect(db.getWorkspaceComputer).not.toHaveBeenCalled();
    expect(db.createWorkspaceFileForUser).not.toHaveBeenCalled();
  });

  it("skips a disabled automation without reading or writing workspace data", async () => {
    db.listAutomationRecordsForUser.mockResolvedValue([
      { id: 9, ownerId: 7, workspaceId: 31, kind: "workspace_digest", enabled: false, lastRunAt: null },
    ]);

    await expect(runDueAutomationsForUser(7, now)).resolves.toEqual({ processed: 0, succeeded: 0, failed: 0, skipped: 1 });
    expect(db.claimAutomationRun).not.toHaveBeenCalled();
    expect(db.getWorkspaceComputer).not.toHaveBeenCalled();
  });
});
