import { ENV } from "./_core/env";

/**
 * Composio connector client. Composio manages the OAuth dance and credential
 * storage for toolkits like GitHub, Gmail and Vercel; Nova only ever sees
 * action results.
 *
 * The workspace owner sets COMPOSIO_API_KEY (a Composio project API key) and
 * each Nova user connects their own accounts through an auth link
 * session, scoped to a stable per-user Composio user id.
 */

const REQUEST_TIMEOUT_MS = 20_000;

/** Connector toolkits Nova supports through Composio. */
export const COMPOSIO_TOOLKITS = ["github", "gmail", "vercel"] as const;
export type ComposioToolkit = (typeof COMPOSIO_TOOLKITS)[number];

export function isComposioToolkit(value: unknown): value is ComposioToolkit {
  return value === "github" || value === "gmail" || value === "vercel";
}

/** Display name used in user-facing status and error messages. */
export function toolkitLabel(toolkit: ComposioToolkit) {
  if (toolkit === "github") return "GitHub";
  if (toolkit === "gmail") return "Gmail";
  return "Vercel";
}

export class ComposioApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "ComposioApiError";
  }
}

export type ComposioConnectionStatus = {
  configured: boolean;
  connected: boolean;
  needsReauth: boolean;
  status: "active" | "expired" | "disconnected" | "error";
  connectedAccountId: string | null;
};

export type ComposioToolSummary = {
  slug: string;
  name: string;
  description: string;
  inputParameters: Record<string, unknown>;
};

export type ComposioToolExecution = {
  ok: boolean;
  data: unknown;
  error: string | null;
};

/**
 * Stable, model-facing GitHub operations.
 *
 * Keep this list intentionally small. The raw Composio catalog also contains
 * GitHub App installation actions and event endpoints with parameters that are
 * not available for a normal OAuth connection. Exposing those actions makes
 * the model spend turns discovering tools that cannot work.
 */
export const GITHUB_OPERATIONS = [
  "search_repositories",
  "get_repository",
  "read_file",
  "list_pull_requests",
  "get_pull_request",
  "get_issue",
  "list_issue_comments",
  "create_issue",
  "comment_on_issue",
  "create_pull_request",
  "write_file",
  "clone_repository",
] as const;
export type GithubOperation = (typeof GITHUB_OPERATIONS)[number];

const GITHUB_OPERATION_ACTIONS: Record<Exclude<GithubOperation, "clone_repository">, string> = {
  search_repositories: "GITHUB_FIND_REPOSITORIES",
  get_repository: "GITHUB_GET_A_REPOSITORY",
  read_file: "GITHUB_GET_REPOSITORY_CONTENT",
  list_pull_requests: "GITHUB_GET_PULL_REQUESTS",
  get_pull_request: "GITHUB_GET_A_PULL_REQUEST",
  get_issue: "GITHUB_GET_AN_ISSUE",
  list_issue_comments: "GITHUB_GET_ISSUE_COMMENTS",
  create_issue: "GITHUB_CREATE_AN_ISSUE",
  comment_on_issue: "GITHUB_CREATE_AN_ISSUE_COMMENT",
  create_pull_request: "GITHUB_CREATE_A_PULL_REQUEST",
  write_file: "GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS",
};

export function isGithubOperation(value: unknown): value is GithubOperation {
  return typeof value === "string" && (GITHUB_OPERATIONS as readonly string[]).includes(value);
}

export function isComposioConfigured() {
  return Boolean(ENV.composioApiKey);
}

/** Stable Composio user id for a Nova workspace owner. */
export function composioUserId(ownerId: number) {
  return `nova-user-${ownerId}`;
}

async function composioRequest<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
  fetchImpl: typeof fetch = fetch
): Promise<T> {
  if (!ENV.composioApiKey)
    throw new ComposioApiError("Connectors are not configured on this workspace yet.", 503);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`${ENV.composioApiUrl}${path}`, {
      method: init.method ?? "GET",
      headers: {
        "content-type": "application/json",
        "x-api-key": ENV.composioApiKey,
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof ComposioApiError) throw error;
    throw new ComposioApiError(`Composio request failed: ${(error as Error).message}`, 502);
  } finally {
    clearTimeout(timeout);
  }
  const text = await response.text();
  let payload: unknown;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    payload = undefined;
  }
  if (!response.ok) {
    const parsed = payload as { error?: { message?: string } | string } | undefined;
    const detail =
      parsed?.error && typeof parsed.error === "object" && parsed.error.message
        ? parsed.error.message
        : typeof parsed?.error === "string"
          ? parsed.error
          : text.slice(0, 300);
    throw new ComposioApiError(detail || `Composio request failed with status ${response.status}.`, response.status);
  }
  return payload as T;
}

type ConnectedAccountsResponse = {
  items?: Array<{ id: string; status?: string; user_id?: string; toolkit?: { slug?: string } | string }>;
};

/** Best-effort toolkit slug for a connected-account item (may be absent on older payloads). */
function connectedAccountToolkit(item: NonNullable<ConnectedAccountsResponse["items"]>[number]): string | null {
  if (typeof item.toolkit === "string") return item.toolkit.toLowerCase();
  return item.toolkit?.slug?.toLowerCase() ?? null;
}

async function listToolkitAccounts(ownerId: number, toolkit: ComposioToolkit, fetchImpl: typeof fetch) {
  const data = await composioRequest<ConnectedAccountsResponse>(
    `/api/v3/connected_accounts?user_id=${encodeURIComponent(composioUserId(ownerId))}&toolkit_slug=${toolkit}`,
    {},
    fetchImpl
  );
  // The Composio list endpoint ignores the user_id and toolkit_slug query
  // params (verified live: it returns accounts for every user and toolkit in
  // the project), so scope client-side. Items that omit the toolkit field
  // still match, so an older payload cannot silently hide a real connection.
  return (data.items ?? []).filter(item => {
    if (item.user_id !== composioUserId(ownerId)) return false;
    const itemToolkit = connectedAccountToolkit(item);
    return itemToolkit === null || itemToolkit === toolkit;
  });
}

function selectToolkitAccount(accounts: NonNullable<ConnectedAccountsResponse["items"]>) {
  const active = accounts.find(item => item.status?.toUpperCase() === "ACTIVE");
  const expired = active ? undefined : accounts.find(item => item.status?.toUpperCase() === "EXPIRED");
  return { active, expired };
}

/** Reports the user's connection and authorization state for a toolkit. */
export async function getComposioConnectionStatus(
  ownerId: number,
  toolkit: ComposioToolkit,
  fetchImpl: typeof fetch = fetch
): Promise<ComposioConnectionStatus> {
  if (!isComposioConfigured())
    return { configured: false, connected: false, needsReauth: false, status: "disconnected", connectedAccountId: null };
  const accounts = await listToolkitAccounts(ownerId, toolkit, fetchImpl);
  const { active, expired } = selectToolkitAccount(accounts);
  return {
    configured: true,
    connected: Boolean(active),
    needsReauth: Boolean(expired),
    status: active ? "active" : expired ? "expired" : "disconnected",
    connectedAccountId: (active ?? expired)?.id ?? null,
  };
}

/**
 * Delete the user's active and expired accounts for a toolkit. Composio drops
 * the stored credentials, so Nova loses access until the user connects again.
 * Return the refreshed status after all deletions.
 */
export async function deleteComposioConnection(
  ownerId: number,
  toolkit: ComposioToolkit,
  fetchImpl: typeof fetch = fetch
): Promise<ComposioConnectionStatus> {
  if (!isComposioConfigured()) return getComposioConnectionStatus(ownerId, toolkit, fetchImpl);
  const accounts = await listToolkitAccounts(ownerId, toolkit, fetchImpl);
  const targets = accounts.filter(item => connectedAccountToolkit(item) === toolkit);
  if (!targets.length) {
    // Limit legacy payloads without toolkit slugs to the account shown in Settings.
    const { active, expired } = selectToolkitAccount(accounts);
    const account = active ?? expired;
    if (account) targets.push(account);
  }
  if (!targets.length)
    throw new ComposioApiError(
      `${toolkitLabel(toolkit)} is not connected, so there is nothing to disconnect.`,
      404
    );
  for (const account of targets) {
    await composioRequest(
      `/api/v3/connected_accounts/${encodeURIComponent(account.id)}`,
      { method: "DELETE" },
      fetchImpl
    );
  }
  return getComposioConnectionStatus(ownerId, toolkit, fetchImpl);
}

/**
 * Starts an auth link session for a toolkit and returns the hosted URL the
 * user should visit to authorize. Composio-managed OAuth configs are
 * addressed via the /connected_accounts/link endpoint.
 */
export async function createComposioConnectionLink(
  ownerId: number,
  toolkit: ComposioToolkit,
  options: { callbackUrl?: string } = {},
  fetchImpl: typeof fetch = fetch
): Promise<{ redirectUrl: string; connectedAccountId: string | null }> {
  const configs = await composioRequest<{ items?: Array<{ id: string }> }>(
    `/api/v3/auth_configs?toolkit_slug=${toolkit}&is_composio_managed=true`,
    {},
    fetchImpl
  );
  const config = (configs.items ?? [])[0];
  if (!config)
    throw new ComposioApiError(
      `No ${toolkitLabel(toolkit)} auth config exists in this Composio project yet. Create one in the Composio dashboard.`,
      404
    );
  const link = await composioRequest<{ redirect_url?: string; connected_account_id?: string }>(
    "/api/v3/connected_accounts/link",
    {
      method: "POST",
      body: {
        auth_config_id: config.id,
        user_id: composioUserId(ownerId),
        ...(options.callbackUrl ? { callback_url: options.callbackUrl } : {}),
      },
    },
    fetchImpl
  );
  if (!link.redirect_url)
    throw new ComposioApiError(`Composio did not return an authorization URL for ${toolkitLabel(toolkit)}.`, 502);
  return { redirectUrl: link.redirect_url, connectedAccountId: link.connected_account_id ?? null };
}

/** Searches a Composio toolkit catalog and returns slugs plus parameter schemas. */
export async function listComposioTools(
  ownerId: number,
  toolkit: ComposioToolkit,
  options: { search?: string; limit?: number } = {},
  fetchImpl: typeof fetch = fetch
): Promise<{ tools: ComposioToolSummary[] }> {
  await requireComposioConnection(ownerId, toolkit, fetchImpl);
  const limit = Math.min(Math.max(options.limit ?? 25, 1), 50);
  const query = new URLSearchParams({
    toolkit_slug: toolkit,
    limit: String(limit),
  });
  if (options.search?.trim()) query.set("query", options.search.trim());
  const data = await composioRequest<{
    items?: Array<{ slug: string; name?: string; description?: string; human_description?: string; input_parameters?: Record<string, unknown> }>;
  }>(`/api/v3.1/tools?${query.toString()}`, {}, fetchImpl);
  return {
    tools: (data.items ?? []).map(item => ({
      slug: item.slug,
      name: item.name ?? item.slug,
      description: item.human_description ?? item.description ?? "",
      inputParameters: item.input_parameters ?? {},
    })),
  };
}

/** Executes a Composio toolkit tool on behalf of the connected user. */
export async function executeComposioTool(
  ownerId: number,
  toolkit: ComposioToolkit,
  toolSlug: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch
): Promise<ComposioToolExecution> {
  await requireComposioConnection(ownerId, toolkit, fetchImpl);
  const result = await composioRequest<{
    data?: unknown;
    error?: string;
    successful?: boolean;
  }>(
    `/api/v3.1/tools/execute/${encodeURIComponent(toolSlug)}`,
    {
      method: "POST",
      body: {
        user_id: composioUserId(ownerId),
        arguments: args,
      },
    },
    fetchImpl
  );
  return {
    ok: result.successful !== false && !result.error,
    data: result.data ?? null,
    error: result.error ?? null,
  };
}

type GithubOperationInput = Record<string, unknown>;

/** Raises a client-facing validation error for malformed GitHub input. */
function githubInputError(message: string): never {
  throw new ComposioApiError(`GitHub ${message}`, 400);
}

/** Reads a required non-empty, trimmed string argument. */
function requiredString(input: GithubOperationInput, name: string): string {
  const value = typeof input[name] === "string" ? input[name].trim() : "";
  if (!value) githubInputError(`requires ${name}.`);
  return value;
}

/** Reads a required positive integer argument, accepting numeric strings. */
function positiveInteger(input: GithubOperationInput, name: string): number {
  const value = typeof input[name] === "number" ? input[name] : Number(input[name]);
  if (!Number.isInteger(value) || value < 1) githubInputError(`${name} must be a positive integer.`);
  return value;
}

/** Splits and validates the model-facing owner/name repository format. */
export function repositoryParts(input: GithubOperationInput): { owner: string; repo: string } {
  const repository = requiredString(input, "repo").replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  const separator = repository.indexOf("/");
  if (separator <= 0 || separator === repository.length - 1 || repository.indexOf("/", separator + 1) !== -1)
    githubInputError(`repo must use the owner/name format, for example "octocat/Hello-World".`);
  return {
    owner: repository.slice(0, separator),
    repo: repository.slice(separator + 1),
  };
}

/** Reads an optional string argument and omits blank values. */
function optionalString(input: GithubOperationInput, name: string): string | undefined {
  const value = typeof input[name] === "string" ? input[name].trim() : "";
  return value || undefined;
}

/** Builds a one-key args spread, omitting blank optional strings entirely. */
function withOptionalString(input: GithubOperationInput, name: string): Record<string, unknown> {
  const value = optionalString(input, name);
  return value ? { [name]: value } : {};
}

/** Reads per_page, falling back when the model did not pass a number. */
function perPageOr(input: GithubOperationInput, fallback: number): number {
  return typeof input.per_page === "number" ? input.per_page : fallback;
}

/** Reads a string argument without modifying file content whitespace. */
function rawString(input: GithubOperationInput, name: string): string {
  const value = input[name];
  if (typeof value !== "string") githubInputError(`requires ${name}.`);
  return value;
}

/**
 * Converts one predictable GitHub operation into the exact Composio action
 * and parameters it needs. The model never has to discover action slugs,
 * split owner/repo, or know that issue comments also cover pull requests.
 */
export function githubOperationRequest(
  operation: GithubOperation,
  input: GithubOperationInput
): { action: string; args: Record<string, unknown> } {
  if (operation === "clone_repository")
    githubInputError("clone_repository is handled by the workspace clone tool.");
  const action = GITHUB_OPERATION_ACTIONS[operation];
  if (operation === "search_repositories") {
    const requestedQuery = optionalString(input, "query");
    const query = requestedQuery ?? "*";
    const scope = optionalString(input, "scope") ?? "mine";
    if (scope !== "mine" && scope !== "public") githubInputError('scope must be "mine" or "public".');
    const args: Record<string, unknown> = {
      query,
      per_page: perPageOr(input, 25),
      response_detail: "minimal",
      ...(scope === "mine" ? { for_authenticated_user: true } : {}),
    };
    const owner = optionalString(input, "owner");
    if (owner) args.owner = owner;
    if (typeof input.language === "string" && input.language.trim()) args.language = input.language.trim();
    if (typeof input.archived === "boolean") args.archived = input.archived;
    if (typeof input.for_authenticated_user === "boolean") args.for_authenticated_user = input.for_authenticated_user;
    return { action, args };
  }

  const { owner, repo } = repositoryParts(input);
  const base = { owner, repo };

  switch (operation) {
    case "get_repository":
      return { action, args: base };
    case "read_file":
      return {
        action,
        args: { ...base, path: requiredString(input, "path"), ...withOptionalString(input, "ref") },
      };
    case "list_pull_requests":
      return {
        action,
        args: {
          ...base,
          state: optionalString(input, "state") ?? "open",
          per_page: perPageOr(input, 25),
        },
      };
    case "get_pull_request":
      return { action, args: { ...base, pull_number: positiveInteger(input, "number") } };
    case "get_issue":
      return { action, args: { ...base, issue_number: positiveInteger(input, "number") } };
    case "list_issue_comments":
      return {
        action,
        args: {
          ...base,
          issue_number: positiveInteger(input, "number"),
          per_page: perPageOr(input, 100),
        },
      };
    case "create_issue":
      return {
        action,
        args: {
          ...base,
          title: requiredString(input, "title"),
          ...withOptionalString(input, "body"),
          ...(Array.isArray(input.labels) ? { labels: input.labels } : {}),
        },
      };
    case "comment_on_issue":
      return {
        action,
        args: { ...base, issue_number: positiveInteger(input, "number"), body: requiredString(input, "body") },
      };
    case "create_pull_request":
      return {
        action,
        args: {
          ...base,
          title: requiredString(input, "title"),
          head: requiredString(input, "head"),
          base: requiredString(input, "base"),
          ...withOptionalString(input, "body"),
          ...(typeof input.draft === "boolean" ? { draft: input.draft } : {}),
        },
      };
    case "write_file":
      return {
        action,
        args: {
          ...base,
          path: requiredString(input, "path"),
          content: rawString(input, "content"),
          message: requiredString(input, "message"),
          ...withOptionalString(input, "branch"),
          ...withOptionalString(input, "sha"),
        },
      };
  }
}

/** Executes a stable GitHub operation without exposing the raw action catalog to the model. */
export async function executeGithubOperation(
  ownerId: number,
  operation: GithubOperation,
  input: GithubOperationInput,
  fetchImpl: typeof fetch = fetch
): Promise<ComposioToolExecution> {
  const request = githubOperationRequest(operation, input);
  return executeComposioTool(ownerId, "github", request.action, request.args, fetchImpl);
}

/** Recursively finds the first http(s) URL in an unknown Composio payload. */
function findUrl(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return /^https?:\/\//i.test(trimmed) ? trimmed : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findUrl(item);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (/url|download|link/i.test(key)) {
        const found = findUrl(item);
        if (found) return found;
      }
    }
    for (const item of Object.values(value as Record<string, unknown>)) {
      const found = findUrl(item);
      if (found) return found;
    }
  }
  return null;
}

/** Reads the default branch out of a Composio repository payload. */
function defaultBranchOf(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (typeof record.default_branch === "string" && record.default_branch.trim())
    return record.default_branch.trim();
  // Composio may wrap the provider response one level deeper.
  for (const value of Object.values(record)) {
    if (value && typeof value === "object") {
      const nested = defaultBranchOf(value);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Direct GitHub transport used when a server-side access token is configured
 * (`gh auth token`, stored as GITHUB_ACCESS_TOKEN). The token stays on the
 * server; the archive is fetched from codeload, which accepts it for private
 * repositories.
 */
async function directRepositoryArchive(
  owner: string,
  repo: string,
  refInput: string | undefined,
  fetchImpl: typeof fetch
): Promise<{ url: string; ref: string }> {
  const headers: Record<string, string> = ENV.githubAccessToken
    ? { authorization: `Bearer ${ENV.githubAccessToken}` }
    : {};
  let ref = refInput ?? "";
  if (!ref) {
    const response = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}`, { headers });
    if (!response.ok)
      throw new ComposioApiError(
        `GitHub could not read ${owner}/${repo} (status ${response.status}).`,
        400
      );
    const payload = (await response.json().catch(() => null)) as { default_branch?: unknown } | null;
    ref = typeof payload?.default_branch === "string" && payload.default_branch.trim()
      ? payload.default_branch.trim()
      : "main";
  }
  return {
    url: `https://codeload.github.com/${owner}/${repo}/tar.gz/${encodeURIComponent(ref)}`,
    ref,
  };
}

/**
 * Resolves a downloadable tarball URL for a repository. Preferred path is the
 * connected Composio account; a configured GITHUB_ACCESS_TOKEN (for example
 * from `gh auth token`) is the fallback so cloning works without the OAuth
 * connection. The archive action's parameter name for the git reference is not
 * stable across Composio catalog versions (`ref` vs `git_ref`), so both are
 * tried; without an explicit ref the default branch is used and the ref is
 * omitted when the provider does not need it.
 */
export async function requestGithubRepositoryArchive(
  ownerId: number,
  input: { repo: string; ref?: string },
  fetchImpl: typeof fetch = fetch
): Promise<{ url: string; ref: string }> {
  const { owner, repo } = repositoryParts({ repo: input.repo });
  const refInput = input.ref?.trim() || undefined;

  let composioUsable = false;
  if (isComposioConfigured()) {
    try {
      await requireComposioConnection(ownerId, "github", fetchImpl);
      composioUsable = true;
    } catch (error) {
      if (!ENV.githubAccessToken) throw error;
    }
  }
  if (!composioUsable && !ENV.githubAccessToken)
    throw new ComposioApiError(
      "GitHub is not connected yet. Connect GitHub in Settings, or set GITHUB_ACCESS_TOKEN on the server.",
      428
    );

  if (composioUsable) {
    try {
      let ref = refInput ?? "";
      if (!ref) {
        const meta = await executeComposioTool(
          ownerId,
          "github",
          "GITHUB_GET_A_REPOSITORY",
          { owner, repo },
          fetchImpl
        );
        if (!meta.ok)
          throw new ComposioApiError(
            `GitHub could not read ${owner}/${repo}: ${meta.error ?? "unknown error"}`,
            400
          );
        const branch = defaultBranchOf(meta.data);
        ref = branch ?? "main";
      }

      const attempts: Array<Record<string, unknown>> = [{ owner, repo, ref }];
      if (refInput) attempts.push({ owner, repo, git_ref: ref });
      else attempts.push({ owner, repo });

      let lastError = "no download URL was returned.";
      for (const args of attempts) {
        const result = await executeComposioTool(
          ownerId,
          "github",
          "GITHUB_DOWNLOAD_A_REPOSITORY_ARCHIVE_TAR",
          args,
          fetchImpl
        );
        const url = findUrl(result.data);
        if (result.ok && url) return { url, ref };
        lastError = result.error ?? lastError;
      }
      throw new ComposioApiError(
        `GitHub would not hand back a download link for ${owner}/${repo} (${lastError}).`,
        502
      );
    } catch (error) {
      if (!ENV.githubAccessToken) throw error;
    }
  }
  return directRepositoryArchive(owner, repo, refInput, fetchImpl);
}

/** Throws a clear ComposioApiError when the toolkit is not usable for this user. */
async function requireComposioConnection(ownerId: number, toolkit: ComposioToolkit, fetchImpl: typeof fetch) {
  if (!isComposioConfigured())
    throw new ComposioApiError(
      "Connectors are not configured on this workspace. The workspace owner must set them up first.",
      503
    );
  const status = await getComposioConnectionStatus(ownerId, toolkit, fetchImpl);
  if (!status.connected)
    throw new ComposioApiError(
      `${toolkitLabel(toolkit)} is not connected yet. The user must open Settings and connect ${toolkitLabel(toolkit)} first.`,
      428
    );
}
