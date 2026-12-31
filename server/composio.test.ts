import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./_core/env", () => ({
  ENV: {
    get composioApiKey() {
      return process.env.COMPOSIO_API_KEY ?? "";
    },
    get githubAccessToken() {
      return process.env.GITHUB_ACCESS_TOKEN ?? "";
    },
    composioApiUrl: "https://backend.composio.dev",
  },
}));

import {
  ComposioApiError,
  GITHUB_OPERATIONS,
  composioUserId,
  createComposioConnectionLink,
  deleteComposioConnection,
  executeComposioTool,
  executeGithubOperation,
  githubOperationRequest,
  getComposioConnectionStatus,
  listComposioTools,
  requestGithubRepositoryArchive,
} from "./composio";

function composioResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Composio connector client", () => {
  beforeEach(() => {
    process.env.COMPOSIO_API_KEY = "test-composio-key";
  });

  it("derives a stable Composio user id per workspace owner", () => {
    expect(composioUserId(7)).toBe("nova-user-7");
  });

  it("reports disconnected when the API key is absent, without calling Composio", async () => {
    process.env.COMPOSIO_API_KEY = "";
    const fetchImpl = vi.fn();
    await expect(getComposioConnectionStatus(1, "github", fetchImpl)).resolves.toEqual({
      configured: false,
      connected: false,
      status: "disconnected",
      needsReauth: false,
      connectedAccountId: null,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("detects an active GitHub connected account", async () => {
    const fetchImpl = vi.fn(async () =>
      composioResponse({ items: [{ id: "acc_init", user_id: "nova-user-3", status: "INITIALIZING" }, { id: "acc_active", user_id: "nova-user-3", status: "ACTIVE" }] })
    );
    await expect(getComposioConnectionStatus(3, "github", fetchImpl)).resolves.toEqual({
      configured: true,
      connected: true,
      status: "active",
      needsReauth: false,
      connectedAccountId: "acc_active",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining("/connected_accounts?user_id=nova-user-3&toolkit_slug=github"),
      expect.objectContaining({ headers: expect.objectContaining({ "x-api-key": "test-composio-key" }) })
    );
  });

  it("identifies the owner's expired account even when a legacy payload omits the toolkit", async () => {
    const fetchImpl = vi.fn(async () => composioResponse({
      items: [
        { id: "other", user_id: "nova-user-9", status: "EXPIRED" },
        { id: "github", user_id: "nova-user-4", status: "EXPIRED", toolkit: { slug: "github" } },
        { id: "mine", user_id: "nova-user-4", status: "Expired" },
      ],
    }));
    await expect(getComposioConnectionStatus(4, "gmail", fetchImpl)).resolves.toEqual({
      configured: true,
      connected: false,
      status: "expired",
      needsReauth: true,
      connectedAccountId: "mine",
    });
  });

  it("prefers an active account even when an expired account appears first", async () => {
    const fetchImpl = vi.fn(async () => composioResponse({
      items: [
        { id: "old", user_id: "nova-user-4", status: "EXPIRED" },
        { id: "current", user_id: "nova-user-4", status: "ACTIVE" },
      ],
    }));
    await expect(getComposioConnectionStatus(4, "gmail", fetchImpl)).resolves.toEqual({
      configured: true,
      connected: true,
      status: "active",
      needsReauth: false,
      connectedAccountId: "current",
    });
  });

  it("ignores another user's active account when the API returns project-wide accounts", async () => {
    // The live Composio list endpoint ignores the user_id query param and
    // returns accounts for every user in the project; status must stay
    // scoped to the requesting owner via the user_id field on each item.
    const fetchImpl = vi.fn(async () =>
      composioResponse({
        items: [
          { id: "acc_other", user_id: "nova-user-9", status: "ACTIVE" },
          { id: "acc_mine_dead", user_id: "nova-user-4", status: "INITIATED" },
        ],
      })
    );
    await expect(getComposioConnectionStatus(4, "github", fetchImpl)).resolves.toEqual({
      configured: true,
      connected: false,
      status: "disconnected",
      needsReauth: false,
      connectedAccountId: null,
    });
  });

  it("does not report Gmail connected when only GitHub is active under the same user", async () => {
    // The endpoint also ignores toolkit_slug, so a GitHub connection under the
    // requesting user must not light up the Gmail card.
    const fetchImpl = vi.fn(async () =>
      composioResponse({
        items: [
          { id: "acc_github", user_id: "nova-user-4", status: "ACTIVE", toolkit: { slug: "github" } },
          { id: "acc_gmail_dead", user_id: "nova-user-4", status: "INITIATED", toolkit: { slug: "gmail" } },
        ],
      })
    );
    await expect(getComposioConnectionStatus(4, "gmail", fetchImpl)).resolves.toEqual({
      configured: true,
      connected: false,
      status: "disconnected",
      needsReauth: false,
      connectedAccountId: null,
    });
  });

  it("reports Gmail connected when the user's own Gmail account is active", async () => {
    const fetchImpl = vi.fn(async () =>
      composioResponse({
        items: [{ id: "acc_gmail", user_id: "nova-user-4", status: "ACTIVE", toolkit: { slug: "gmail" } }],
      })
    );
    await expect(getComposioConnectionStatus(4, "gmail", fetchImpl)).resolves.toEqual({
      configured: true,
      connected: true,
      status: "active",
      needsReauth: false,
      connectedAccountId: "acc_gmail",
    });
  });

  it("matches toolkit scoping for legacy payloads that omit the toolkit field", async () => {
    const fetchImpl = vi.fn(async () =>
      composioResponse({ items: [{ id: "acc_active", user_id: "nova-user-4", status: "ACTIVE" }] })
    );
    await expect(getComposioConnectionStatus(4, "gmail", fetchImpl)).resolves.toEqual({
      configured: true,
      connected: true,
      status: "active",
      needsReauth: false,
      connectedAccountId: "acc_active",
    });
  });

  it.each(["ACTIVE", "EXPIRED"])("deletes the user's %s account and returns the refreshed status", async status => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const url = String(_url);
      const calledWith = (path: string) => url.includes(path);
      const body = (() => {
        try {
          return init?.body ? JSON.parse(String(init.body)) : undefined;
        } catch {
          return undefined;
        }
      })();
      if (calledWith("/connected_accounts/") && init?.method === "DELETE")
        return composioResponse({ success: true });
      if (calledWith("/connected_accounts/link")) return composioResponse({ redirect_url: "https://example.com/link" });
      // List endpoint: one account until the DELETE lands, none after.
      const deleted = fetchImpl.mock.calls.some(call => {
        const [u, i] = call as [string, RequestInit | undefined];
        return String(u).includes("/connected_accounts/") && i?.method === "DELETE";
      });
      return composioResponse({
        items: deleted
          ? []
          : [{ id: "acc_gmail", user_id: "nova-user-8", status, toolkit: { slug: "gmail" } }],
      });
    });
    const after = await deleteComposioConnection(8, "gmail", fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(after).toEqual({ configured: true, connected: false, status: "disconnected", needsReauth: false, connectedAccountId: null });
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining("/api/v3/connected_accounts/acc_gmail"),
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("deletes both active and expired accounts before refreshing the status", async () => {
    const items = [
      { id: "active", user_id: "nova-user-8", status: "ACTIVE", toolkit: { slug: "gmail" } },
      { id: "expired", user_id: "nova-user-8", status: "EXPIRED", toolkit: "gmail" },
      { id: "other", user_id: "nova-user-9", status: "ACTIVE", toolkit: "gmail" },
    ];
    const deleted: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        deleted.push(String(url).split("/").pop()!);
        return composioResponse({ success: true });
      }
      return composioResponse({ items: items.filter(item => !deleted.includes(item.id)) });
    });
    const after = await deleteComposioConnection(8, "gmail", fetchImpl);
    expect(deleted).toEqual(["active", "expired"]);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(after).toEqual({ configured: true, connected: false, status: "disconnected", needsReauth: false, connectedAccountId: null });
  });

  it("deletes only the selected legacy account and leaves other toolkits alone", async () => {
    const items = [
      { id: "github", user_id: "nova-user-8", status: "ACTIVE", toolkit: "github" },
      { id: "expired", user_id: "nova-user-8", status: "EXPIRED" },
      { id: "active", user_id: "nova-user-8", status: "ACTIVE" },
    ];
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(composioResponse({ items }))
      .mockResolvedValueOnce(composioResponse({ success: true }))
      .mockResolvedValueOnce(composioResponse({ items: items.slice(0, 2) }));
    await deleteComposioConnection(8, "gmail", fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenNthCalledWith(2,
      expect.stringContaining("/api/v3/connected_accounts/active"),
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("refuses to disconnect when the toolkit is not connected", async () => {
    const fetchImpl = vi.fn(async () => composioResponse({ items: [] }));
    await expect(deleteComposioConnection(8, "gmail", fetchImpl)).rejects.toMatchObject({
      status: 404,
      message: expect.stringContaining("Gmail is not connected"),
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalledWith(expect.stringContaining("/connected_accounts/acc"), expect.anything());
  });

  it("creates a connection link through the Composio-managed GitHub auth config", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(composioResponse({ items: [{ id: "acfg_github" }] }))
      .mockResolvedValueOnce(composioResponse({ redirect_url: "https://composio.dev/link/abc", connected_account_id: "acc_new" }));
    await expect(createComposioConnectionLink(5, "github", { callbackUrl: "https://nova.example.com/app/settings?connected=github" }, fetchImpl)).resolves.toEqual({
      redirectUrl: "https://composio.dev/link/abc",
      connectedAccountId: "acc_new",
    });
    const linkCall = fetchImpl.mock.calls[1];
    expect(linkCall[0]).toContain("/connected_accounts/link");
    expect(JSON.parse(String(linkCall[1].body))).toEqual({
      auth_config_id: "acfg_github",
      user_id: "nova-user-5",
      callback_url: "https://nova.example.com/app/settings?connected=github",
    });
  });

  it("fails clearly when no GitHub auth config exists in the project", async () => {
    const fetchImpl = vi.fn(async () => composioResponse({ items: [] }));
    await expect(createComposioConnectionLink(1, "github", {}, fetchImpl)).rejects.toThrow(ComposioApiError);
  });

  it("lists tool slugs with parameter schemas after confirming the connection", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(composioResponse({ items: [{ id: "acc_active", user_id: "nova-user-9", status: "ACTIVE" }] }))
      .mockResolvedValueOnce(
        composioResponse({
          items: [
            {
              slug: "GITHUB_CREATE_AN_ISSUE",
              name: "Create issue",
              human_description: "Create a new issue in a repository",
              input_parameters: { repo_name: { type: "string", description: "owner/repo", required: true } },
            },
          ],
        })
      );
    await expect(listComposioTools(9, "github", { search: "create issue" }, fetchImpl)).resolves.toEqual({
      tools: [
        {
          slug: "GITHUB_CREATE_AN_ISSUE",
          name: "Create issue",
          description: "Create a new issue in a repository",
          inputParameters: { repo_name: { type: "string", description: "owner/repo", required: true } },
        },
      ],
    });
    expect(fetchImpl.mock.calls[1][0]).toContain("/tools?toolkit_slug=github&limit=25&query=create+issue");
  });

  it("maps a simple owner/repo file read to the stable GitHub action", () => {
    expect(githubOperationRequest("read_file", {
      repo: "octocat/Hello-World",
      path: "README.md",
      ref: "main",
    })).toEqual({
      action: "GITHUB_GET_REPOSITORY_CONTENT",
      args: {
        owner: "octocat",
        repo: "Hello-World",
        path: "README.md",
        ref: "main",
      },
    });
  });

  it("uses repository search instead of GitHub App installation actions", () => {
    expect(githubOperationRequest("search_repositories", {})).toEqual({
      action: "GITHUB_FIND_REPOSITORIES",
      args: {
        query: "*",
        per_page: 25,
        response_detail: "minimal",
        for_authenticated_user: true,
      },
    });
    expect(githubOperationRequest("search_repositories", { query: "nova" })).toEqual({
      action: "GITHUB_FIND_REPOSITORIES",
      args: {
        query: "nova",
        per_page: 25,
        response_detail: "minimal",
        for_authenticated_user: true,
      },
    });
    expect(githubOperationRequest("search_repositories", { query: "react", scope: "public" })).toEqual({
      action: "GITHUB_FIND_REPOSITORIES",
      args: {
        query: "react",
        per_page: 25,
        response_detail: "minimal",
      },
    });
    expect(() => githubOperationRequest("search_repositories", { scope: "other" })).toThrow(
      'scope must be "mine" or "public"'
    );
    expect(GITHUB_OPERATIONS).toEqual(expect.not.arrayContaining(["list_accessible_repositories", "list_app_installations"]));
  });

  it("normalizes issue creation and executes only the selected stable action", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(composioResponse({ items: [{ id: "acc_active", user_id: "nova-user-12", status: "ACTIVE", toolkit: { slug: "github" } }] }))
      .mockResolvedValueOnce(composioResponse({ data: { number: 42 }, successful: true }));

    await expect(executeGithubOperation(12, "create_issue", {
      repo: "octocat/Hello-World",
      title: "Make connector simpler",
      body: "Use the stable GitHub interface.",
      labels: ["enhancement"],
    }, fetchImpl)).resolves.toEqual({
      ok: true,
      data: { number: 42 },
      error: null,
    });

    expect(fetchImpl.mock.calls[1][0]).toContain("/tools/execute/GITHUB_CREATE_AN_ISSUE");
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1].body))).toEqual({
      user_id: "nova-user-12",
      arguments: {
        owner: "octocat",
        repo: "Hello-World",
        title: "Make connector simpler",
        body: "Use the stable GitHub interface.",
        labels: ["enhancement"],
      },
    });
  });

  it("preserves write_file content exactly, including whitespace and emptiness", () => {
    expect(githubOperationRequest("write_file", {
      repo: "octocat/Hello-World",
      path: "src/example.ts",
      content: "\n  export const value = 1;\n",
      message: "Keep formatting",
    })).toEqual({
      action: "GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS",
      args: {
        owner: "octocat",
        repo: "Hello-World",
        path: "src/example.ts",
        content: "\n  export const value = 1;\n",
        message: "Keep formatting",
      },
    });
    expect(githubOperationRequest("write_file", {
      repo: "octocat/Hello-World",
      path: "empty.txt",
      content: "",
      message: "Create empty file",
    }).args.content).toBe("");
  });

  it("rejects ambiguous repository names before making a connector call", async () => {
    const fetchImpl = vi.fn();
    await expect(executeGithubOperation(12, "get_repository", { repo: "Hello-World" }, fetchImpl)).rejects.toThrow(
      'repo must use the owner/name format'
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses to execute a tool when GitHub is not connected", async () => {
    const fetchImpl = vi.fn(async () => composioResponse({ items: [] }));
    await expect(executeComposioTool(2, "github", "GITHUB_STAR_A_REPOSITORY", { owner: "octocat" }, fetchImpl)).rejects.toThrow(
      "GitHub is not connected yet"
    );
  });

  it("executes a tool and surfaces failures from Composio", async () => {
    const successFetch = vi.fn()
      .mockResolvedValueOnce(composioResponse({ items: [{ id: "acc_active", user_id: "nova-user-4", status: "ACTIVE" }] }))
      .mockResolvedValueOnce(composioResponse({ data: { starred: true }, successful: true }));
    await expect(executeComposioTool(4, "github", "GITHUB_STAR_A_REPOSITORY", { owner: "octocat", repo: "Hello-World" }, successFetch)).resolves.toEqual({
      ok: true,
      data: { starred: true },
      error: null,
    });
    expect(successFetch.mock.calls[1][0]).toContain("/tools/execute/GITHUB_STAR_A_REPOSITORY");
    expect(JSON.parse(String(successFetch.mock.calls[1][1].body))).toEqual({
      user_id: "nova-user-4",
      arguments: { owner: "octocat", repo: "Hello-World" },
    });

    const failureFetch = vi.fn()
      .mockResolvedValueOnce(composioResponse({ items: [{ id: "acc_active", user_id: "nova-user-4", status: "ACTIVE" }] }))
      .mockResolvedValueOnce(composioResponse({ data: null, successful: false, error: "repo not found" }));
    await expect(executeComposioTool(4, "github", "GITHUB_STAR_A_REPOSITORY", {}, failureFetch)).resolves.toEqual({
      ok: false,
      data: null,
      error: "repo not found",
    });
  });

  it("supports the Gmail toolkit with its own connection state and messages", async () => {
    const fetchImpl = vi.fn(async () => composioResponse({ items: [] }));
    await expect(getComposioConnectionStatus(6, "gmail", fetchImpl)).resolves.toEqual({
      configured: true,
      connected: false,
      status: "disconnected",
      needsReauth: false,
      connectedAccountId: null,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining("/connected_accounts?user_id=nova-user-6&toolkit_slug=gmail"),
      expect.anything()
    );
    await expect(executeComposioTool(6, "gmail", "GMAIL_SEND_EMAIL", { to: "a@b.co" }, fetchImpl)).rejects.toThrow(
      "Gmail is not connected yet"
    );
  });

  it("supports the Vercel toolkit with its own connection state and messages", async () => {
    const fetchImpl = vi.fn(async () =>
      composioResponse({
        items: [
          { id: "acc_github", user_id: "nova-user-6", status: "ACTIVE", toolkit: { slug: "github" } },
          { id: "acc_vercel", user_id: "nova-user-6", status: "ACTIVE", toolkit: { slug: "vercel" } },
        ],
      })
    );
    await expect(getComposioConnectionStatus(6, "vercel", fetchImpl)).resolves.toEqual({
      configured: true,
      connected: true,
      status: "active",
      needsReauth: false,
      connectedAccountId: "acc_vercel",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining("/connected_accounts?user_id=nova-user-6&toolkit_slug=vercel"),
      expect.anything()
    );
    // A GitHub-only account must not light up the Vercel card.
    const githubOnly = vi.fn(async () =>
      composioResponse({
        items: [{ id: "acc_github", user_id: "nova-user-6", status: "ACTIVE", toolkit: { slug: "github" } }],
      })
    );
    await expect(getComposioConnectionStatus(6, "vercel", githubOnly)).resolves.toEqual({
      configured: true,
      connected: false,
      status: "disconnected",
      needsReauth: false,
      connectedAccountId: null,
    });
  });

  it("creates a Vercel connection link and refuses to execute while disconnected", async () => {
    const linkFetch = vi.fn()
      .mockResolvedValueOnce(composioResponse({ items: [{ id: "acfg_vercel" }] }))
      .mockResolvedValueOnce(composioResponse({ redirect_url: "https://composio.dev/link/vercel", connected_account_id: "acc_new" }));
    await expect(createComposioConnectionLink(5, "vercel", {}, linkFetch)).resolves.toEqual({
      redirectUrl: "https://composio.dev/link/vercel",
      connectedAccountId: "acc_new",
    });
    const emptyFetch = vi.fn(async () => composioResponse({ items: [] }));
    await expect(executeComposioTool(6, "vercel", "VERCEL_LIST_PROJECTS", {}, emptyFetch)).rejects.toThrow(
      "Vercel is not connected yet"
    );
  });

  it("wraps Composio HTTP errors with their message", async () => {
    const fetchImpl = vi.fn(async () => composioResponse({ error: { message: "Invalid API key" } }, 401));
    await expect(getComposioConnectionStatus(1, "github", fetchImpl)).rejects.toThrow("Invalid API key");
  });
});

describe("requestGithubRepositoryArchive", () => {
  beforeEach(() => {
    process.env.COMPOSIO_API_KEY = "test-composio-key";
  });

  const accounts = () => ({
    items: [{ id: "acc_active", user_id: "nova-user-12", status: "ACTIVE", toolkit: { slug: "github" } }],
  });

  it("resolves the default branch and asks for its tarball", async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes("/connected_accounts?")) return composioResponse(accounts());
      if (target.includes("/tools/execute/GITHUB_GET_A_REPOSITORY"))
        return composioResponse({ data: { full_name: "octocat/Hello-World", default_branch: "develop" }, successful: true });
      if (target.includes("/tools/execute/GITHUB_DOWNLOAD_A_REPOSITORY_ARCHIVE_TAR"))
        return composioResponse({ data: { archive_url: "https://codeload.example/octocat/Hello-World/tar.gz/develop" }, successful: true });
      throw new Error(`unexpected Composio call: ${target}`);
    });

    await expect(requestGithubRepositoryArchive(12, { repo: "octocat/Hello-World" }, fetchImpl))
      .resolves.toEqual({
        url: "https://codeload.example/octocat/Hello-World/tar.gz/develop",
        ref: "develop",
      });
    const archiveCall = fetchImpl.mock.calls.find(call =>
      String(call[0]).includes("GITHUB_DOWNLOAD_A_REPOSITORY_ARCHIVE_TAR")
    );
    expect(JSON.parse(String(archiveCall?.[1].body))).toEqual({
      user_id: "nova-user-12",
      arguments: { owner: "octocat", repo: "Hello-World", ref: "develop" },
    });
  });

  it("honors an explicit ref and retries with the git_ref spelling", async () => {
    const seenArgs: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("/connected_accounts?")) return composioResponse(accounts());
      if (target.includes("/tools/execute/GITHUB_DOWNLOAD_A_REPOSITORY_ARCHIVE_TAR")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          arguments?: Record<string, unknown>;
        };
        seenArgs.push(body.arguments ?? {});
        if (!("git_ref" in (seenArgs[seenArgs.length - 1] ?? {})))
          return composioResponse({ error: "unknown parameter: ref", successful: false });
        return composioResponse({ data: { download_url: "https://codeload.example/x/y/tar.gz/v1" }, successful: true });
      }
      throw new Error(`unexpected Composio call: ${target}`);
    });

    await expect(requestGithubRepositoryArchive(12, { repo: "octocat/Hello-World", ref: "v1" }, fetchImpl))
      .resolves.toEqual({ url: "https://codeload.example/x/y/tar.gz/v1", ref: "v1" });
    expect(seenArgs).toEqual([
      { owner: "octocat", repo: "Hello-World", ref: "v1" },
      { owner: "octocat", repo: "Hello-World", git_ref: "v1" },
    ]);
  });

  it("falls back to a server access token when GitHub is not connected", async () => {
    process.env.GITHUB_ACCESS_TOKEN = "gh-token";
    try {
      const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (String(url).includes("/connected_accounts?"))
          return composioResponse({ items: [] }); // not connected
        if (String(url).includes("api.github.com/repos/octocat/Hello-World"))
          return new Response(JSON.stringify({ default_branch: "develop" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        throw new Error(`unexpected fetch: ${String(url)}`);
      });

      await expect(requestGithubRepositoryArchive(12, { repo: "octocat/Hello-World" }, fetchImpl))
        .resolves.toEqual({
          url: "https://codeload.github.com/octocat/Hello-World/tar.gz/develop",
          ref: "develop",
        });
      const metaCall = fetchImpl.mock.calls.find(call =>
        String(call[0]).includes("api.github.com/repos/octocat/Hello-World")
      );
      expect(metaCall?.[1]).toEqual(expect.objectContaining({
        headers: { authorization: "Bearer gh-token" },
      }));
    } finally {
      delete process.env.GITHUB_ACCESS_TOKEN;
    }
  });

  it("fails clearly when no download URL comes back", async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes("/connected_accounts?")) return composioResponse(accounts());
      if (target.includes("/tools/execute/GITHUB_GET_A_REPOSITORY"))
        return composioResponse({ data: { default_branch: "main" }, successful: true });
      return composioResponse({ data: {}, successful: true });
    });

    await expect(requestGithubRepositoryArchive(12, { repo: "octocat/Hello-World" }, fetchImpl))
      .rejects.toThrow(/would not hand back a download link/);
  });
});
