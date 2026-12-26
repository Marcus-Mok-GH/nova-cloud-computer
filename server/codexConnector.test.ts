import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getWorkspaceComputer: vi.fn(),
  updateWorkspacePersistentSandbox: vi.fn(),
  getE2BClient: vi.fn(),
  ensurePersistentSandbox: vi.fn(),
  withE2BWorkspaceLock: vi.fn(),
  commandRun: vi.fn(),
}));

vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  getWorkspaceComputer: mocks.getWorkspaceComputer,
  updateWorkspacePersistentSandbox: mocks.updateWorkspacePersistentSandbox,
}));
vi.mock("./e2b", () => ({
  ensurePersistentSandbox: mocks.ensurePersistentSandbox,
  getE2BClient: mocks.getE2BClient,
  withE2BWorkspaceLock: mocks.withE2BWorkspaceLock,
}));

const {
  disconnectOpenAICodex,
  getOpenAICodexConnectionStatus,
  startOpenAICodexDeviceLogin,
} = await import("./codexConnector");

const client = { provider: "e2b" };
const sandbox = {
  sandboxId: "private-sandbox",
  commands: { run: mocks.commandRun },
} as never;

function commandResult(stdout: string) {
  return { exitCode: 0, stdout, stderr: "" };
}

describe("OpenAI Codex E2B connector", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getE2BClient.mockReturnValue(client);
    mocks.getWorkspaceComputer.mockImplementation(async (ownerId: number) => ({
      workspace: {
        id: ownerId * 10,
        persistentSandboxId: `sandbox-${ownerId}`,
      },
    }));
    mocks.ensurePersistentSandbox.mockResolvedValue(sandbox);
    mocks.withE2BWorkspaceLock.mockImplementation(
      async (
        _ownerId: number,
        _workspaceId: number,
        operation: () => Promise<unknown>
      ) => operation()
    );
  });

  it("reads the 4-5 device code from the requesting user's private VM", async () => {
    // Real Codex codes are XXXX-XXXXX: five characters after the dash.
    // A 4-4 pattern truncated the last character and showed a dead code.
    mocks.commandRun.mockResolvedValue(
      commandResult(
        JSON.stringify({
          connected: false,
          pending: true,
          state: "pending",
          userCode: "ABCD-EFGHI",
        })
      )
    );

    await expect(getOpenAICodexConnectionStatus(17)).resolves.toEqual({
      configured: true,
      connected: false,
      pending: true,
      state: "pending",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "ABCD-EFGHI",
    });
    // The in-VM scraper must capture the full code, not stop after 4 chars.
    const statusScript = String(mocks.commandRun.mock.calls[0]?.[0]);
    expect(statusScript).toContain("([A-Z0-9]{4,}-[A-Z0-9]{4,})");
    expect(statusScript).not.toContain("[A-Z0-9]{4}-[A-Z0-9]{4})");
    // Exercise the pattern actually sent to the VM (extracted from the
    // script above) against a realistic Codex log, so a truncating
    // pattern fails here instead of in production.
    const marker = 're.search(r"';
    const patternStart = statusScript.indexOf(marker);
    expect(patternStart).toBeGreaterThanOrEqual(0);
    const patternEnd = statusScript.indexOf('"', patternStart + marker.length);
    const vmPattern = new RegExp(
      statusScript.slice(patternStart + marker.length, patternEnd),
      "i"
    );
    const sampleLog =
      "2. Enter this one-time code (expires in 15 minutes)\n   ABCD-EFGHI\n";
    expect(sampleLog.match(vmPattern)?.[1]).toBe("ABCD-EFGHI");
    // Fail safe rather than truncate if a token ever continues past the
    // captured code.
    expect(
      sampleLog.replace("ABCD-EFGHI", "ABCD-EFGHI-EXTRA").match(vmPattern)
    ).toBeNull();
    expect(mocks.getWorkspaceComputer).toHaveBeenCalledWith(17);
    expect(mocks.ensurePersistentSandbox).toHaveBeenCalledWith(
      client,
      170,
      17,
      "sandbox-17"
    );
  });

  it("still accepts a 4-4 device code", async () => {
    mocks.commandRun.mockResolvedValue(
      commandResult(
        JSON.stringify({
          connected: false,
          pending: true,
          state: "pending",
          userCode: "ABCD-EFGH",
        })
      )
    );

    await expect(getOpenAICodexConnectionStatus(17)).resolves.toMatchObject({
      pending: true,
      userCode: "ABCD-EFGH",
      verificationUrl: "https://auth.openai.com/codex/device",
    });
  });

  it("rejects a malformed code instead of showing a substring of it", async () => {
    mocks.commandRun.mockResolvedValue(
      commandResult(
        JSON.stringify({
          connected: false,
          pending: true,
          state: "pending",
          userCode: "ABCD-EFGHI-EXTRA",
        })
      )
    );

    // Anchored validation: no code is exposed, and state stays consistent
    // with that ("starting", not "pending" with a null code).
    await expect(getOpenAICodexConnectionStatus(17)).resolves.toEqual({
      configured: true,
      connected: false,
      pending: true,
      state: "starting",
      verificationUrl: null,
      userCode: null,
    });
  });

  it("starts the official device login inside the user's VM", async () => {
    let statusCalls = 0;
    mocks.commandRun.mockImplementation(async (command: string) => {
      if (command.includes("old_value")) return commandResult("started");
      statusCalls += 1;
      return commandResult(
        JSON.stringify(
          statusCalls === 1
            ? {
                connected: false,
                pending: false,
                state: "disconnected",
                userCode: null,
              }
            : {
                connected: false,
                pending: true,
                state: "pending",
                userCode: "ABCD-EFGHI",
              }
        )
      );
    });

    await expect(startOpenAICodexDeviceLogin(9)).resolves.toMatchObject({
      pending: true,
      userCode: "ABCD-EFGHI",
    });
    const scripts = mocks.commandRun.mock.calls.map(([command]) =>
      String(command)
    );
    expect(scripts.join("\n")).toContain("codex login --device-auth");
    expect(scripts.join("\n")).toContain('env["CODEX_HOME"] = str(codex_home)');
    expect(mocks.ensurePersistentSandbox).toHaveBeenCalledWith(
      client,
      90,
      9,
      "sandbox-9"
    );
  });

  it("clears credentials and pending login state from only the user's VM", async () => {
    mocks.commandRun.mockImplementation(async (command: string) =>
      command.includes("for name in")
        ? commandResult("disconnected")
        : commandResult(
            JSON.stringify({
              connected: false,
              pending: false,
              state: "disconnected",
              userCode: null,
            })
          )
    );

    await expect(disconnectOpenAICodex(4)).resolves.toMatchObject({
      connected: false,
      pending: false,
      state: "disconnected",
    });
    const cleanupScript = String(mocks.commandRun.mock.calls[0]?.[0]);
    expect(cleanupScript).toContain('"auth.json"');
    expect(mocks.getWorkspaceComputer).toHaveBeenCalledWith(4);
    expect(mocks.ensurePersistentSandbox).toHaveBeenCalledWith(
      client,
      40,
      4,
      "sandbox-4"
    );
  });
});
