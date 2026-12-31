import { beforeEach, describe, expect, it, vi } from "vitest";
import { isComposioConfigured } from "../composio";
import { getConnectorToolkitStates } from "../workspace/workspaceConnectors";
import { executeWorkspaceTool } from "../workspace/workspaceToolExecutor";

vi.mock("../composio", async importOriginal => ({
  ...(await importOriginal<typeof import("../composio")>()),
  isComposioConfigured: vi.fn(),
}));
vi.mock("../workspace/workspaceConnectors", () => ({
  getConnectorToolkitStates: vi.fn(),
}));

const request = (connectors: unknown, reason?: string) =>
  executeWorkspaceTool(7, { folders: [], files: [] } as never, {
    id: "c1",
    name: "request_connector_connection",
    arguments: JSON.stringify({ connectors, reason }),
  });

const states = vi.mocked(getConnectorToolkitStates);

describe("request_connector_connection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isComposioConfigured).mockReturnValue(true);
    states.mockResolvedValue({ connected: [], expired: [], errored: [] });
  });

  it("rejects missing, non-array, empty and partially invalid requests", async () => {
    for (const input of [undefined, "gmail", [], ["github", "other"]]) {
      const response = await request(input);
      expect(response.ok).toBe(false);
      expect(response.result).toContain("github, gmail, vercel");
      expect(response).not.toHaveProperty("connectorsRequest");
    }
    expect(states).not.toHaveBeenCalled();
  });

  it("skips connection checks when Composio is unconfigured", async () => {
    vi.mocked(isComposioConfigured).mockReturnValue(false);
    expect(await request(["gmail"])).toEqual({
      ok: false,
      result:
        "Connectors are not configured on this workspace. The workspace owner must set them up first.",
    });
    expect(states).not.toHaveBeenCalled();
  });

  it.each([{ connectors: ["gmail"] }, { connectors: ["gmail", "github"] }])(
    "withholds the panel for $connectors when the Gmail status check fails",
    async ({ connectors }) => {
      states.mockResolvedValue({ connected: [], expired: [], errored: ["gmail"] });
      const response = await request(connectors);
      expect(response.ok).toBe(false);
      expect(response.result).toMatch(/Gmail.*retry/i);
      expect(response).not.toHaveProperty("connectorsRequest");
      expect(response).not.toHaveProperty("action");
    }
  );

  it("reports connected accounts without a panel", async () => {
    states.mockResolvedValue({ connected: ["github", "gmail"], expired: [], errored: [] });
    const response = await request(["gmail", "github"]);
    expect(response.ok).toBe(true);
    expect(response.result).toMatch(/already connected.*Gmail.*GitHub/i);
    expect(response).not.toHaveProperty("connectorsRequest");
  });

  it("presents only missing accounts in request order and trims the reason", async () => {
    states.mockResolvedValue({ connected: ["gmail"], expired: [], errored: [] });
    const response = await request(
      ["vercel", "gmail", "github"],
      "  Deploy the app.  "
    );
    expect(states).toHaveBeenCalledWith(7);
    expect(response.ok).toBe(true);
    expect(response.connectorsRequest).toEqual({
      toolkits: ["vercel", "github"],
      reason: "Deploy the app.",
    });
    expect(response.action).toEqual({
      kind: "connector",
      name: "Connect panel: Vercel, GitHub",
      operation: "presented",
    });
    expect(response.result).toContain("web chat for Vercel, GitHub");
    expect(response.result).toContain("Already connected: Gmail");
    expect(response.result).toContain("retry the original request");
    expect(response.result).toContain(
      "open their Nova workspace in the browser"
    );
  });

  it("explains requested expirations and drops duplicates and blank reasons", async () => {
    states.mockResolvedValue({ connected: [], expired: ["gmail", "vercel"], errored: [] });
    const response = await request(["gmail", "gmail"], "  ");
    expect(response.connectorsRequest).toStrictEqual({ toolkits: ["gmail"] });
    expect(response.result).toMatch(
      /Gmail authorization expired.*must be reconnected/
    );
    expect(response.result).not.toContain("Vercel");
  });

  it("caps the trimmed reason at 240 characters", async () => {
    const response = await request(["github"], "  " + "x".repeat(250));
    expect(response.connectorsRequest?.reason).toBe("x".repeat(240));
  });
});
