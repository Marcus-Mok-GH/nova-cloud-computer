import {
  beforeAll,
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createHmac } from "node:crypto";

const spies = vi.hoisted(() => ({
  findWorkspaceOwnerByTelegramToken: vi.fn(async () => 7),
  claimTelegramUpdate: vi.fn(async () => true),
  isUserBanned: vi.fn(async () => false),
  getTelegramCredentialsForUser: vi.fn(async () => ({
    token: "bot-token",
    chatId: "42",
  })),
  listChatsForUser: vi.fn(async () => [{ id: 3 }]),
  sendTelegramMessage: vi.fn(async () => ({ message_id: 77 })),
  sendChatAction: vi.fn(async () => true),
  startAgentRunForUser: vi.fn(async () => ({ id: 501, segment: 0 })),
  appendChatMessageForUser: vi.fn(async () => ({})),
  finishAgentRunForUser: vi.fn(async () => ({})),
  holdAgentRunForContinue: vi.fn(async () => ({ id: 501, segment: 0 })),
  claimAgentRunContinuation: vi.fn(async () => ({
    runId: 501,
    segment: 1,
    chatId: 3,
    ownerId: 7,
    token: "bot-token",
    telegramChatId: "42",
  })),
  hasOpenEditorProcessForChat: vi.fn(async () => false),
  getAgentRunById: vi.fn(async () => undefined as unknown),
  getChatForUser: vi.fn(async () => ({ id: "3", workspaceId: 41 })),
  registerRunningProcess: vi.fn(async () => ({ id: 901 })),
  heartbeatRunningProcesses: vi.fn(async () => undefined),
  finishRunningProcess: vi.fn(async () => undefined),
  checkpointRunningProcess: vi.fn(async () => undefined),
  runWorkspaceAgent: vi.fn(async () => ({
    message: { content: "It's a corgi!" },
    actions: [],
    outOfBudget: false,
  })),
  autoTitleChatForUser: vi.fn(async () => true),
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
  getDb: vi.fn(),
  findWorkspaceOwnerByTelegramLinkCode: vi.fn(async () => null),
  findWorkspaceOwnerByTelegramToken: spies.findWorkspaceOwnerByTelegramToken,
  getTelegramCredentialsForUser: spies.getTelegramCredentialsForUser,
  deleteChatForUser: vi.fn(async () => true),
  listChatsForUser: spies.listChatsForUser,
  updateTelegramChatForUser: vi.fn(async () => ({})),
  createChatForUser: vi.fn(async () => ({ id: 3 })),
  createWorkspaceFileForUser: vi.fn(async () => ({})),
  isUserBanned: spies.isUserBanned,
  cancelActiveAgentVmRunsForUser: vi.fn(async () => 0),
  cancelWaitingInferenceQueueItemsForUser: vi.fn(async () => 0),
  activatePriorityWindowForUser: vi.fn(async () => ({ priority: false, justActivated: false, expiresAt: null })),
  requestAgentStopForUser: vi.fn(async () => true),
  claimTelegramUpdate: spies.claimTelegramUpdate,
  startAgentRunForUser: spies.startAgentRunForUser,
  appendChatMessageForUser: spies.appendChatMessageForUser,
  finishAgentRunForUser: spies.finishAgentRunForUser,
  holdAgentRunForContinue: spies.holdAgentRunForContinue,
  claimAgentRunContinuation: spies.claimAgentRunContinuation,
  hasOpenEditorProcessForChat: spies.hasOpenEditorProcessForChat,
  getAgentRunById: spies.getAgentRunById,
  getChatForUser: spies.getChatForUser,
  registerRunningProcess: spies.registerRunningProcess,
  heartbeatRunningProcesses: spies.heartbeatRunningProcesses,
  finishRunningProcess: spies.finishRunningProcess,
  checkpointRunningProcess: spies.checkpointRunningProcess,
}));

vi.mock("./workspace/workspaceAgent", () => ({
  MAX_RUN_BUDGET_MS: 285_000,
  runWorkspaceAgent: spies.runWorkspaceAgent,
  autoTitleChatForUser: spies.autoTitleChatForUser,
}));

vi.mock("./telegram", async requireActual => ({
  ...(await requireActual<typeof import("./telegram")>()),
  sendTelegramMessage: spies.sendTelegramMessage,
  sendChatAction: spies.sendChatAction,
  presentTelegramFile: vi.fn(async () => ({ messageId: 78, as: "document" })),
}));

vi.mock("./automations", () => ({
  runAutomationForScheduleTask: vi.fn(async () => null),
}));
vi.mock("./userAutomations", () => ({
  getUserAutomation: vi.fn(async () => null),
  createUserAutomation: vi.fn(async () => ({})),
  deleteUserAutomation: vi.fn(async () => true),
  listUserAutomations: vi.fn(async () => []),
  runUserAutomationForScheduleTask: vi.fn(async () => null),
  setUserAutomationScheduleTask: vi.fn(async () => true),
  updateUserAutomation: vi.fn(async () => null),
  USER_AUTOMATION_CRONS: { daily: "0 9 * * *", weekly: "0 9 * * 1" },
}));
vi.mock("./_core/heartbeat", () => ({
  createHeartbeatJob: vi.fn(async () => ({ taskUid: "task" })),
  updateHeartbeatJob: vi.fn(async () => ({})),
}));
vi.mock("./_core/sdk", () => ({
  sdk: { authenticateRequest: vi.fn(async () => null) },
}));
vi.mock("./_core/cookies", () => ({
  sessionToken: vi.fn(() => "test-session"),
}));
vi.mock("./routers", () => ({ appRouter: {} }));
vi.mock("./_core/context", () => ({ createContext: vi.fn(async () => ({})) }));
vi.mock("@trpc/server/adapters/express", () => ({
  createExpressMiddleware:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
}));
vi.mock("./automationPlannerRoute", () => ({
  automationPlannerRouter: (_req: unknown, _res: unknown, next: () => void) =>
    next(),
}));

process.env.DEFAULT_TELEGRAM_BOT_TOKEN = "bot-token";
process.env.AGENT_CONTINUE_SECRET = "test-continue-secret";
const { app } = await import("./app");
const {
  executeWebAgentRun,
  executeTelegramAgentRun,
  CONTINUATION_SCHEDULE_FAILED_MESSAGE,
  STILL_WORKING_MESSAGE,
  TRANSIENT_ERROR_CONTINUING_MESSAGE,
} = await import("./agentRuns");
const { AiGatewayClientError } = await import("./aiGateway");

const realFetch = globalThis.fetch.bind(globalThis);

const CONTINUATION_PROMPT =
  "Continue the task in this conversation from where the previous segment left off. That segment ended before the work was finished (its execution time ran out or it hit a temporary service error); finish the remaining work and deliver the result.";

const signedPost = (
  baseUrl: string,
  body: unknown,
  secret = "test-continue-secret"
) => {
  const raw = JSON.stringify(body);
  const signature = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
  return fetch(`${baseUrl}/api/agent/continue`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-nova-signature": signature,
    },
    body: raw,
  });
};

const waitFor = async (predicate: () => boolean, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return predicate();
};

describe("Agent continuation endpoint", () => {
  let server: ReturnType<typeof app.listen>;
  let baseUrl: string;

  beforeAll(async () => {
    server = app.listen(0);
    await new Promise(resolve => server.once("listening", resolve));
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    spies.hasOpenEditorProcessForChat.mockResolvedValue(false);
    spies.getAgentRunById.mockResolvedValue(undefined);
    spies.claimAgentRunContinuation.mockResolvedValue({
      runId: 501,
      segment: 1,
      chatId: 3,
      ownerId: 7,
      token: "bot-token",
      telegramChatId: "42",
    });
  });

  it("rejects unsigned requests", async () => {
    const response = await fetch(`${baseUrl}/api/agent/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: 501, segment: 0 }),
    });
    expect(response.status).toBe(401);
  });

  it("rejects a signature made with the wrong secret", async () => {
    const response = await signedPost(
      baseUrl,
      { runId: 501, segment: 0 },
      "wrong-secret"
    );
    expect(response.status).toBe(401);
  });

  it("rejects tampered payloads (signature over different bytes)", async () => {
    const raw = JSON.stringify({ runId: 501, segment: 0 });
    const signature = `sha256=${createHmac("sha256", "test-continue-secret")
      .update(JSON.stringify({ runId: 502, segment: 0 }))
      .digest("hex")}`;
    const response = await fetch(`${baseUrl}/api/agent/continue`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-nova-signature": signature,
      },
      body: raw,
    });
    expect(response.status).toBe(401);
  });

  it("rejects malformed payloads under a valid signature", async () => {
    const response = await signedPost(baseUrl, { runId: -1 });
    expect(response.status).toBe(400);
  });

  it("answers 409 when the segment claim loses", async () => {
    spies.claimAgentRunContinuation.mockResolvedValueOnce(undefined);
    const response = await signedPost(baseUrl, { runId: 501, segment: 0 });
    expect(response.status).toBe(409);
    expect(spies.claimAgentRunContinuation).toHaveBeenCalledWith(501, 0);
  });

  it("refuses the claim while an editor task owns the chat, leaving the segment awaiting_continue", async () => {
    // A continuation must never start beside a running (or slice-paused)
    // editor task on the same workspace. The claim is refused BEFORE the
    // atomic claim, so the run row stays awaiting_continue and the sweep
    // re-dispatches this segment once the editor row closes.
    spies.getAgentRunById.mockResolvedValue({ id: 501, chatId: "3" });
    spies.hasOpenEditorProcessForChat.mockResolvedValue(true);
    const response = await signedPost(baseUrl, { runId: 501, segment: 0 });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toBe("editor-running");
    expect(spies.claimAgentRunContinuation).not.toHaveBeenCalled();
  });

  it("claims the segment, acks, and runs the continuation through the same runner", async () => {
    const response = await signedPost(baseUrl, { runId: 501, segment: 0 });
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body).toEqual({ ok: true, runId: 501, segment: 1 });
    await waitFor(() => spies.runWorkspaceAgent.mock.calls.length > 0);
    expect(spies.runWorkspaceAgent).toHaveBeenCalledWith(
      7,
      3,
      CONTINUATION_PROMPT,
      expect.objectContaining({
        channel: "telegram",
        continuationPlanned: true,
      })
    );
    await waitFor(() =>
      spies.sendTelegramMessage.mock.calls.some(
        call => call[2] === "It's a corgi!"
      )
    );
    expect(spies.autoTitleChatForUser).not.toHaveBeenCalled();
    expect(spies.startAgentRunForUser).not.toHaveBeenCalled();
    expect(spies.finishAgentRunForUser).toHaveBeenCalledWith(
      7,
      501,
      "completed",
      undefined
    );
  });

  it("runs a web-channel claim through the web runner without any Telegram delivery", async () => {
    spies.claimAgentRunContinuation.mockResolvedValueOnce({
      runId: 601,
      segment: 1,
      chatId: 3,
      ownerId: 7,
      channel: "web",
    });
    const response = await signedPost(baseUrl, { runId: 601, segment: 0 });
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body).toEqual({ ok: true, runId: 601, segment: 1 });
    await waitFor(() => spies.runWorkspaceAgent.mock.calls.length > 0);
    expect(spies.runWorkspaceAgent).toHaveBeenCalledWith(
      7,
      3,
      CONTINUATION_PROMPT,
      expect.objectContaining({ channel: "web", continuationPlanned: true })
    );
    // No bot API involved: the segment's reply lands in the chat itself.
    expect(spies.sendTelegramMessage).not.toHaveBeenCalled();
    expect(spies.startAgentRunForUser).not.toHaveBeenCalled();
    await waitFor(() =>
      spies.finishAgentRunForUser.mock.calls.some(call => call[1] === 601)
    );
    expect(spies.finishAgentRunForUser).toHaveBeenCalledWith(
      7,
      601,
      "completed"
    );
  });
});

describe("Segment chaining inside the runner", () => {
  let server: ReturnType<typeof app.listen>;
  let baseUrl: string;
  let continuationFetches: Array<{
    url: string;
    body: string;
    signature: string;
  }>;

  beforeAll(async () => {
    server = app.listen(0);
    await new Promise(resolve => server.once("listening", resolve));
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("no port");
    baseUrl = `http://127.0.0.1:${address.port}`;
    continuationFetches = [];
    globalThis.fetch = vi.fn(
      async (
        url: unknown,
        init?: { headers?: Record<string, string>; body?: string }
      ) => {
        if (String(url).includes("/api/agent/continue")) {
          continuationFetches.push({
            url: String(url),
            body: String(init?.body),
            signature: String(init?.headers?.["x-nova-signature"] ?? ""),
          });
          return new Response(JSON.stringify({ ok: true }), { status: 202 });
        }
        return realFetch(url as string, init as RequestInit | undefined);
      }
    ) as unknown as typeof fetch;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    globalThis.fetch = realFetch as unknown as typeof fetch;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    continuationFetches.length = 0;
    spies.findWorkspaceOwnerByTelegramToken.mockResolvedValue(7);
    spies.claimTelegramUpdate.mockResolvedValue(true);
    spies.isUserBanned.mockResolvedValue(false);
    spies.getTelegramCredentialsForUser.mockResolvedValue({
      token: "bot-token",
      chatId: "42",
    });
    spies.listChatsForUser.mockResolvedValue([{ id: 3 }]);
    spies.holdAgentRunForContinue.mockResolvedValue({ id: 501, segment: 0 });
    spies.hasOpenEditorProcessForChat.mockResolvedValue(false);
    spies.getChatForUser.mockResolvedValue({ id: "3", workspaceId: 41 });
    spies.registerRunningProcess.mockResolvedValue({ id: 901 });
  });

  const postUpdate = (body: unknown) =>
    fetch(`${baseUrl}/api/telegram/webhook/bot-token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("schedules a signed continuation when the segment runs out of budget", async () => {
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "Ran out of time, resuming shortly." },
      actions: [],
      outOfBudget: true,
    });
    const response = await postUpdate({
      update_id: 700,
      message: { message_id: 30, chat: { id: 42 }, text: "build me a report" },
    });
    expect(response.status).toBe(200);
    await waitFor(() => continuationFetches.length > 0);
    expect(continuationFetches.length).toBe(1);
    const call = continuationFetches[0];
    expect(call.url).toContain("/api/agent/continue");
    expect(JSON.parse(call.body)).toEqual({ runId: 501, segment: 0 });
    const expected = `sha256=${createHmac("sha256", "test-continue-secret").update(call.body).digest("hex")}`;
    expect(call.signature).toBe(expected);
    // The row waits for its claim instead of closing completed.
    expect(spies.holdAgentRunForContinue).toHaveBeenCalledWith(7, 501);
    expect(spies.finishAgentRunForUser).not.toHaveBeenCalledWith(
      7,
      501,
      "completed",
      undefined
    );
  });

  it("closes the run completed when the continuation self-call fails", async () => {
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "Ran out of time." },
      actions: [],
      outOfBudget: true,
    });
    globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) =>
      String(url).includes("/api/agent/continue")
        ? new Response("no dice", { status: 500 })
        : realFetch(url as string, init)
    ) as unknown as typeof fetch;
    try {
      const response = await postUpdate({
        update_id: 701,
        message: { message_id: 31, chat: { id: 42 }, text: "long job" },
      });
      expect(response.status).toBe(200);
      // The retry loop (3 attempts with 1500ms delays) takes ~3s; give
      // waitFor well over that so load on the machine doesn't cause a
      // premature timeout that leaves background work bleeding into the
      // next test.
      await waitFor(
        () =>
          spies.finishAgentRunForUser.mock.calls.some(
            call => call[2] === "completed"
          ),
        8_000
      );
      const closeCall = spies.finishAgentRunForUser.mock.calls.find(
        call => call[2] === "completed"
      );
      expect(closeCall?.[0]).toBe(7);
      expect(closeCall?.[1]).toBe(501);
      // The closing status assumed an automatic continuation was coming; when
      // scheduling fails the user must be told to resume manually.
      // waitFor returns (rather than throws) its final predicate result, so
      // asserting on it keeps this test honest if the fallback never lands.
      expect(
        await waitFor(
          () =>
            spies.sendTelegramMessage.mock.calls.some(
              call =>
                typeof call[2] === "string" &&
                call[2].includes('Send "continue"')
            ),
          8_000
        )
      ).toBe(true);
    } finally {
      globalThis.fetch = vi.fn(
        async (
          url: unknown,
          init?: { headers?: Record<string, string>; body?: string }
        ) => {
          if (String(url).includes("/api/agent/continue")) {
            continuationFetches.push({
              url: String(url),
              body: String(init?.body),
              signature: String(init?.headers?.["x-nova-signature"] ?? ""),
            });
            return new Response(JSON.stringify({ ok: true }), { status: 202 });
          }
          return realFetch(url as string, init as RequestInit | undefined);
        }
      ) as unknown as typeof fetch;
    }
  });

  it("keeps the chain alive when the closing reply fails to deliver to Telegram", async () => {
    // A Telegram delivery hiccup once cancelled the automatic continuation
    // entirely: the task died mid-way even though scheduling itself was
    // fine. Chaining must not depend on delivery of the progress note.
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "Progress note." },
      actions: [],
      outOfBudget: true,
    });
    spies.sendTelegramMessage.mockRejectedValueOnce(new Error("telegram 429"));
    const response = await postUpdate({
      update_id: 710,
      message: { message_id: 40, chat: { id: 42 }, text: "long build" },
    });
    expect(response.status).toBe(200);
    expect(await waitFor(() => continuationFetches.length > 0, 8_000)).toBe(true);
    expect(continuationFetches.length).toBe(1);
    expect(JSON.parse(continuationFetches[0].body)).toEqual({
      runId: 501,
      segment: 0,
    });
    // The next segment owns the ledger row: this one neither finishes nor
    // fails it.
    expect(spies.finishAgentRunForUser).not.toHaveBeenCalledWith(
      7,
      501,
      expect.anything(),
      expect.anything()
    );
  });

  it("chains and says so with a canned note when the deadline status comes back empty", async () => {
    // The gateway can stay silent when the closing status is written: an
    // out-of-budget segment with no model-written note must still chain
    // instead of closing failed with "could not finish that reply".
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "" },
      actions: [],
      outOfBudget: true,
    });
    const response = await postUpdate({
      update_id: 711,
      message: { message_id: 41, chat: { id: 42 }, text: "another long build" },
    });
    expect(response.status).toBe(200);
    expect(await waitFor(() => continuationFetches.length > 0)).toBe(true);
    expect(continuationFetches.length).toBe(1);
    expect(
      await waitFor(() =>
        spies.sendTelegramMessage.mock.calls.some(
          call => call[2] === STILL_WORKING_MESSAGE
        )
      )
    ).toBe(true);
    expect(spies.finishAgentRunForUser).not.toHaveBeenCalledWith(
      7,
      501,
      "failed",
      expect.anything()
    );
  });

  it("rescues a transient gateway failure after substantial work with a continuation", async () => {
    // A single upstream 503 mid-task once killed the whole run: minutes of
    // completed work were thrown away. A segment that already did real work
    // chains a fresh segment that resumes where it broke off.
    spies.runWorkspaceAgent.mockRejectedValueOnce(
      new AiGatewayClientError(
        "the upstream provider returned 503",
        "unavailable"
      )
    );
    const result = await executeTelegramAgentRun({
      ownerId: 7,
      chatId: 3,
      token: "bot-token",
      telegramChatId: "42",
      agentText: "big task",
      requestStartedAtMs: Date.now() - 180_000,
    });
    expect(result.runId).toBe(501);
    expect(await waitFor(() => continuationFetches.length > 0)).toBe(true);
    expect(JSON.parse(continuationFetches[0].body)).toEqual({
      runId: 501,
      segment: 0,
    });
    expect(
      await waitFor(() =>
        spies.sendTelegramMessage.mock.calls.some(
          call => call[2] === TRANSIENT_ERROR_CONTINUING_MESSAGE
        )
      )
    ).toBe(true);
    expect(spies.finishAgentRunForUser).not.toHaveBeenCalledWith(
      7,
      501,
      "failed",
      expect.anything()
    );
  });

  it("fails fast without chaining when the same transient error strikes immediately", async () => {
    // A failure in the first seconds means the service is hard down:
    // chaining would only burn another invocation to fail identically.
    spies.runWorkspaceAgent.mockRejectedValueOnce(
      new AiGatewayClientError(
        "the upstream provider returned 503",
        "unavailable"
      )
    );
    const result = await executeTelegramAgentRun({
      ownerId: 7,
      chatId: 3,
      token: "bot-token",
      telegramChatId: "42",
      agentText: "big task",
      requestStartedAtMs: Date.now() - 10_000,
    });
    expect(result.runId).toBe(501);
    expect(
      await waitFor(() =>
        spies.finishAgentRunForUser.mock.calls.some(
          call => call[2] === "failed"
        )
      )
    ).toBe(true);
    expect(continuationFetches.length).toBe(0);
  });

  it("does not rescue permanent failures even after substantial work", async () => {
    // A wrong credential or spent allowance fails identically in a fresh
    // segment, so the run must fail outright instead of chaining.
    spies.runWorkspaceAgent.mockRejectedValueOnce(
      new AiGatewayClientError("gateway not configured", "configuration")
    );
    const result = await executeTelegramAgentRun({
      ownerId: 7,
      chatId: 3,
      token: "bot-token",
      telegramChatId: "42",
      agentText: "big task",
      requestStartedAtMs: Date.now() - 180_000,
    });
    expect(
      await waitFor(() =>
        spies.finishAgentRunForUser.mock.calls.some(
          call => call[2] === "failed"
        )
      )
    ).toBe(true);
    expect(continuationFetches.length).toBe(0);
    expect(
      await waitFor(() =>
        spies.sendTelegramMessage.mock.calls.some(
          call =>
            typeof call[2] === "string" &&
            call[2].includes("unexpected error handling that message")
        )
      )
    ).toBe(true);
    // The raw gateway error never reaches the Telegram user; the ledger
    // above keeps it for operators.
    expect(
      spies.sendTelegramMessage.mock.calls.some(
        call =>
          typeof call[2] === "string" &&
          call[2].includes("gateway not configured")
      )
    ).toBe(false);
  });

  it("sends the model's own error text to Telegram when the model call fails", async () => {
    // A model failure is disclosed instead of the fixed notice: its upstream
    // text is the one clue the user can act on, and the web chat shows the
    // same text for the same failure.
    spies.runWorkspaceAgent.mockRejectedValueOnce(
      new AiGatewayClientError(
        "Gateway request failed (upstream returned 503 · HTTP 503)",
        "unavailable"
      )
    );
    const result = await executeTelegramAgentRun({
      ownerId: 7,
      chatId: 3,
      token: "bot-token",
      telegramChatId: "42",
      agentText: "hello?",
      requestStartedAtMs: Date.now(),
    });
    expect(result.runId).toBe(501);
    expect(
      await waitFor(() =>
        spies.sendTelegramMessage.mock.calls.some(
          call =>
            typeof call[2] === "string" &&
            call[2].includes("upstream returned 503")
        )
      )
    ).toBe(true);
    expect(
      await waitFor(() =>
        spies.finishAgentRunForUser.mock.calls.some(
          call => call[2] === "failed"
        )
      )
    ).toBe(true);
  });

  it("retries scheduling and succeeds on the second attempt", async () => {
    // One dropped self-call between two segments once ended the whole
    // chain; the scheduler now retries before telling the user to resume
    // manually.
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "Progress note." },
      actions: [],
      outOfBudget: true,
    });
    let calls = 0;
    globalThis.fetch = vi.fn(
      async (url: unknown, init?: RequestInit | undefined) => {
        if (String(url).includes("/api/agent/continue")) {
          calls += 1;
          continuationFetches.push({
            url: String(url),
            body: String(init?.body),
            signature: String(
              (init?.headers as Record<string, string>)?.["x-nova-signature"] ??
                ""
            ),
          });
          return calls === 1
            ? new Response("no dice", { status: 500 })
            : new Response(JSON.stringify({ ok: true }), { status: 202 });
        }
        return realFetch(url as string, init);
      }
    ) as unknown as typeof fetch;
    try {
      const response = await postUpdate({
        update_id: 712,
        message: { message_id: 42, chat: { id: 42 }, text: "retry the chain" },
      });
      expect(response.status).toBe(200);
      expect(await waitFor(() => continuationFetches.length === 2)).toBe(true);
      // The chain carried the work on: no manual-resume fallback, no close.
      expect(
        spies.sendTelegramMessage.mock.calls.some(
          call => call[2] === CONTINUATION_SCHEDULE_FAILED_MESSAGE
        )
      ).toBe(false);
      expect(spies.finishAgentRunForUser).not.toHaveBeenCalledWith(
        7,
        501,
        expect.anything(),
        expect.anything()
      );
    } finally {
      globalThis.fetch = vi.fn(
        async (
          url: unknown,
          init?: { headers?: Record<string, string>; body?: string }
        ) => {
          if (String(url).includes("/api/agent/continue")) {
            continuationFetches.push({
              url: String(url),
              body: String(init?.body),
              signature: String(init?.headers?.["x-nova-signature"] ?? ""),
            });
            return new Response(JSON.stringify({ ok: true }), { status: 202 });
          }
          return realFetch(url as string, init as RequestInit | undefined);
        }
      ) as unknown as typeof fetch;
    }
  });

  it("rescues an out-of-budget web segment's transient failure with a continuation and a persisted note", async () => {
    spies.startAgentRunForUser.mockResolvedValue({ id: 604, segment: 0 });
    spies.runWorkspaceAgent.mockRejectedValueOnce(
      new AiGatewayClientError(
        "the upstream stream stalled",
        "unavailable"
      )
    );
    const result = await executeWebAgentRun({
      ownerId: 7,
      chatId: 3,
      content: "long web task",
      requestStartedAtMs: Date.now() - 180_000,
    });
    expect(result.runId).toBe(604);
    expect(await waitFor(() => continuationFetches.length > 0)).toBe(true);
    expect(JSON.parse(continuationFetches[0].body)).toEqual({
      runId: 604,
      segment: 0,
    });
    expect(
      await waitFor(() =>
        spies.appendChatMessageForUser.mock.calls.some(
          call =>
            call[1]?.role === "assistant" &&
            call[1]?.content === TRANSIENT_ERROR_CONTINUING_MESSAGE
        )
      )
    ).toBe(true);
    expect(spies.finishAgentRunForUser).not.toHaveBeenCalledWith(
      7,
      604,
      "failed",
      expect.anything()
    );
  });

  it("chains an out-of-budget web segment into a signed continuation", async () => {
    spies.startAgentRunForUser.mockResolvedValue({ id: 602, segment: 0 });
    const startedAt = new Date("2026-12-23T11:00:00.000Z");
    const onStarted = vi.fn();
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "Still working." },
      actions: [],
      outOfBudget: true,
    });
    const result = await executeWebAgentRun({
      ownerId: 7,
      chatId: 3,
      content: "build me a site",
      requestStartedAtMs: Date.now(),
      stopRequestedAfter: startedAt,
      onStarted,
    });
    expect(result.runId).toBe(602);
    expect(continuationFetches.length).toBe(1);
    const call = continuationFetches[0];
    expect(call.url).toContain("/api/agent/continue");
    expect(JSON.parse(call.body)).toEqual({ runId: 602, segment: 0 });
    const expected = `sha256=${createHmac("sha256", "test-continue-secret").update(call.body).digest("hex")}`;
    expect(call.signature).toBe(expected);
    // The runWorkspaceAgent call must promise the automatic continuation in
    // its closing status (the passive "work continues" wording).
    expect(spies.runWorkspaceAgent).toHaveBeenCalledWith(
      7,
      3,
      "build me a site",
      expect.objectContaining({
        channel: "web",
        continuationPlanned: true,
        stopRequestedAfter: startedAt,
        onStarted,
      })
    );
    expect(spies.holdAgentRunForContinue).toHaveBeenCalledWith(7, 602);
    expect(spies.finishAgentRunForUser).not.toHaveBeenCalledWith(
      7,
      602,
      "completed"
    );
  });

  it("defers the continuation while an editor task owns the chat, leaving the segment row open", async () => {
    // The segment ended out-of-budget because the editor paused at its
    // slice deadline (checkpointed, resumable). Scheduling the next
    // segment now would run two agents on the same workspace in parallel,
    // so the runner holds the run, skips the self-call, and detaches the
    // segment's durable process row: the recovery sweep chains the
    // continuation once the editor row closes.
    spies.startAgentRunForUser.mockResolvedValue({ id: 605, segment: 0 });
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "The specialist is still building." },
      actions: [],
      outOfBudget: true,
    });
    spies.hasOpenEditorProcessForChat.mockResolvedValueOnce(true);
    const result = await executeWebAgentRun({
      ownerId: 7,
      chatId: 3,
      content: "build me a site",
      requestStartedAtMs: Date.now(),
    });
    expect(result.runId).toBe(605);
    expect(result.outOfBudget).toBe(true);
    // Held, but no continuation self-call while the editor owns the chat.
    expect(spies.holdAgentRunForContinue).toHaveBeenCalledWith(7, 605);
    expect(continuationFetches).toHaveLength(0);
    // The run did not close: it waits awaiting_continue for the sweep.
    expect(
      spies.finishAgentRunForUser.mock.calls.some(
        call => call[1] === 605 && call[2] === "completed"
      )
    ).toBe(false);
    expect(
      spies.appendChatMessageForUser.mock.calls.some(call =>
        String(call[1]?.content ?? "").includes(CONTINUATION_SCHEDULE_FAILED_MESSAGE)
      )
    ).toBe(false);
    // The segment's durable process row was registered and DETACHED (left
    // running), not finished - that open row is what lets the sweep chain
    // the continuation after the editor completes.
    expect(spies.registerRunningProcess).toHaveBeenCalled();
    // No finish call for the segment row, whatever its argument shape:
    // the handle forwards ("completed", undefined), which neither
    // expect.anything() nor a two-argument matcher would catch.
    expect(
      spies.finishRunningProcess.mock.calls.filter(call => call[0] === 901)
    ).toHaveLength(0);
  });

  it("defers on an editor-lookup failure instead of scheduling into a terminal refusal", async () => {
    // The runner's ownership lookup throws (transient DB error). With a
    // durable parent row registered, the safe move is to defer untouched:
    // scheduling anyway would hit the endpoint's editor-running refusal on
    // every retry and close the run for what is only an intentional
    // deferral.
    spies.startAgentRunForUser.mockResolvedValue({ id: 606, segment: 0 });
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "The specialist is still building." },
      actions: [],
      outOfBudget: true,
    });
    spies.hasOpenEditorProcessForChat.mockRejectedValueOnce(
      new Error("db blip")
    );
    const result = await executeWebAgentRun({
      ownerId: 7,
      chatId: 3,
      content: "build me a site",
      requestStartedAtMs: Date.now(),
    });
    expect(result.runId).toBe(606);
    expect(continuationFetches).toHaveLength(0);
    expect(spies.holdAgentRunForContinue).toHaveBeenCalledWith(7, 606);
    expect(
      spies.finishAgentRunForUser.mock.calls.some(
        call => call[1] === 606 && call[2] === "completed"
      )
    ).toBe(false);
    expect(
      spies.finishRunningProcess.mock.calls.filter(call => call[0] === 901)
    ).toHaveLength(0);
  });

  it("treats an endpoint editor-running refusal as a deferral, detaching instead of closing", async () => {
    // The runner's own lookup sees no editor (one opened just after), but
    // the continuation endpoint refuses the claim. That refusal is a
    // deferral, not a scheduling failure: the run stays held with its
    // process row detached for the sweep, instead of closing completed
    // after pointless retries.
    spies.startAgentRunForUser.mockResolvedValue({ id: 607, segment: 0 });
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "The specialist is still building." },
      actions: [],
      outOfBudget: true,
    });
    const previousFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).includes("/api/agent/continue")) {
        attempts += 1;
        return new Response(JSON.stringify({ error: "editor-running" }), {
          status: 409,
        });
      }
      return realFetch(url as string, init as RequestInit);
    }) as unknown as typeof fetch;
    try {
      const result = await executeWebAgentRun({
        ownerId: 7,
        chatId: 3,
        content: "build me a site",
        requestStartedAtMs: Date.now(),
      });
      expect(result.runId).toBe(607);
    } finally {
      globalThis.fetch = previousFetch;
    }
    // Exactly one attempt: an editor-running refusal is not retried.
    expect(attempts).toBe(1);
    expect(spies.holdAgentRunForContinue).toHaveBeenCalledWith(7, 607);
    expect(
      spies.finishAgentRunForUser.mock.calls.some(
        call => call[1] === 607 && call[2] === "completed"
      )
    ).toBe(false);
    expect(
      spies.appendChatMessageForUser.mock.calls.some(call =>
        String(call[1]?.content ?? "").includes(CONTINUATION_SCHEDULE_FAILED_MESSAGE)
      )
    ).toBe(false);
    expect(
      spies.finishRunningProcess.mock.calls.filter(call => call[0] === 901)
    ).toHaveLength(0);
  });

  it("closes a web run completed and tells the chat to resume manually when scheduling fails", async () => {
    spies.startAgentRunForUser.mockResolvedValue({ id: 603, segment: 0 });
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "Ran out of time." },
      actions: [],
      outOfBudget: true,
    });
    globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) =>
      String(url).includes("/api/agent/continue")
        ? new Response("no dice", { status: 500 })
        : realFetch(url as string, init)
    ) as unknown as typeof fetch;
    try {
      await executeWebAgentRun({
        ownerId: 7,
        chatId: 3,
        content: "long job",
        requestStartedAtMs: Date.now(),
      });
      await waitFor(() =>
        spies.finishAgentRunForUser.mock.calls.some(
          call => call[1] === 603 && call[2] === "completed"
        )
      );
      // The deadline status in the chat promised an automatic continuation;
      // when scheduling fails the chat itself must get the fallback note.
      expect(
        await waitFor(() =>
          spies.appendChatMessageForUser.mock.calls.some(
            call =>
              call[1]?.role === "assistant" &&
              call[1]?.content === CONTINUATION_SCHEDULE_FAILED_MESSAGE
          )
        )
      ).toBe(true);
    } finally {
      globalThis.fetch = vi.fn(
        async (
          url: unknown,
          init?: { headers?: Record<string, string>; body?: string }
        ) => {
          if (String(url).includes("/api/agent/continue")) {
            continuationFetches.push({
              url: String(url),
              body: String(init?.body),
              signature: String(init?.headers?.["x-nova-signature"] ?? ""),
            });
            return new Response(JSON.stringify({ ok: true }), { status: 202 });
          }
          return realFetch(url as string, init as RequestInit | undefined);
        }
      ) as unknown as typeof fetch;
    }
  });

  it("chains with no segment cap - a run at any depth keeps going", async () => {
    // Segment 59 once sat at the old 60-segment cap and stopped the chain;
    // runs are now autonomous and unbounded, so a deep segment must still
    // promise and schedule its next continuation exactly like segment 0.
    spies.runWorkspaceAgent.mockResolvedValueOnce({
      message: { content: "Still working." },
      actions: [],
      outOfBudget: true,
    });
    const result = await executeWebAgentRun({
      ownerId: 7,
      chatId: 3,
      content: CONTINUATION_PROMPT,
      requestStartedAtMs: Date.now(),
      continuation: { runId: 701, segment: 59 },
    });
    expect(result.runId).toBe(701);
    expect(spies.runWorkspaceAgent).toHaveBeenCalledWith(
      7,
      3,
      CONTINUATION_PROMPT,
      expect.objectContaining({ channel: "web", continuationPlanned: true })
    );
    expect(spies.holdAgentRunForContinue).toHaveBeenCalledWith(7, 701);
    expect(continuationFetches.length).toBe(1);
    expect(JSON.parse(continuationFetches[0].body)).toEqual({
      runId: 701,
      segment: 59,
    });
    // The chain carried the work on: the run is held for its next
    // segment, not closed as completed.
    expect(spies.finishAgentRunForUser).not.toHaveBeenCalledWith(
      7,
      701,
      "completed"
    );
  });
});
