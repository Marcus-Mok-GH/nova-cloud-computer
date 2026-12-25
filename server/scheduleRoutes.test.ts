import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Route-level coverage for the built-in scheduler's endpoints: the HMAC gate,
 * the optional platform-cron bearer, payload validation, and the dispatch that
 * follows an accepted tick. The Forge-era /api/scheduled/* callbacks must be
 * gone (404), because this deployment never receives Manus cron sessions.
 */

const dispatchDueAutomations = vi.fn(async () => ({ due: 0, dispatched: 0 }));
const runUserAutomationById = vi.fn(async () => ({ skipped: false }));
const runAutomationById = vi.fn(async () => undefined);

vi.mock("./scheduler", async importOriginal => ({
  ...(await importOriginal<typeof import("./scheduler")>()),
  dispatchDueAutomations,
}));
vi.mock("./userAutomations", () => ({
  getUserAutomation: vi.fn(async () => null),
  createUserAutomation: vi.fn(async () => ({})),
  deleteUserAutomation: vi.fn(async () => true),
  listUserAutomations: vi.fn(async () => []),
  updateUserAutomation: vi.fn(async () => null),
  runUserAutomationById,
  USER_AUTOMATION_CRONS: { daily: "0 0 9 * * *" },
}));
vi.mock("./automations", () => ({
  runAutomationById,
  WORKSPACE_DIGEST_CRON: "0 0 9 * * *",
}));
vi.mock("./_core/sdk", () => ({
  sdk: { authenticateRequest: vi.fn(async () => null) },
}));
vi.mock("./_core/cookies", () => ({ sessionToken: vi.fn(() => "test-session") }));
vi.mock("./routers", () => ({ appRouter: {} }));
vi.mock("./_core/context", () => ({ createContext: vi.fn(async () => ({})) }));
vi.mock("@trpc/server/adapters/express", () => ({
  createExpressMiddleware:
    () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("./automationPlannerRoute", () => ({
  automationPlannerRouter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

process.env.AGENT_CONTINUE_SECRET = "test-schedule-secret";
const { app } = await import("./app");

const SECRET = "test-schedule-secret";
const sign = (body: string) =>
  `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;

let server: ReturnType<typeof app.listen>;
let baseUrl = "";

beforeAll(async () => {
  server = app.listen(0);
  await new Promise(resolve => server.once("listening", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
});

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.CRON_SECRET;
});

function post(path: string, body: string, options: { signed?: boolean } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(options.signed ? { "x-nova-signature": sign(body) } : {}),
    },
    body,
  });
}

describe("POST /api/agent/schedule/tick", () => {
  it("rejects an unsigned tick", async () => {
    const response = await post("/api/agent/schedule/tick", "{}");
    expect(response.status).toBe(401);
    expect(dispatchDueAutomations).not.toHaveBeenCalled();
  });

  it("rejects a tick signed with the wrong secret", async () => {
    const raw = "{}";
    const bad = `sha256=${createHmac("sha256", "wrong").update(raw).digest("hex")}`;
    const response = await fetch(`${baseUrl}/api/agent/schedule/tick`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-nova-signature": bad },
      body: raw,
    });
    expect(response.status).toBe(401);
    expect(dispatchDueAutomations).not.toHaveBeenCalled();
  });

  it("acks a correctly signed tick and dispatches the due scan", async () => {
    const response = await post("/api/agent/schedule/tick", "{}", { signed: true });
    expect(response.status).toBe(202);
    await vi.waitFor(() => expect(dispatchDueAutomations).toHaveBeenCalledTimes(1));
  });
});

describe("GET /api/agent/schedule/tick (platform cron)", () => {
  it("rejects a request without the CRON_SECRET bearer", async () => {
    const response = await fetch(`${baseUrl}/api/agent/schedule/tick`);
    expect(response.status).toBe(401);
    expect(dispatchDueAutomations).not.toHaveBeenCalled();
  });

  it("rejects a wrong bearer even when CRON_SECRET is configured", async () => {
    process.env.CRON_SECRET = "real-cron-secret";
    const response = await fetch(`${baseUrl}/api/agent/schedule/tick`, {
      headers: { authorization: "Bearer wrong" },
    });
    expect(response.status).toBe(401);
    expect(dispatchDueAutomations).not.toHaveBeenCalled();
  });

  it("accepts Vercel's CRON_SECRET bearer and dispatches", async () => {
    process.env.CRON_SECRET = "real-cron-secret";
    const response = await fetch(`${baseUrl}/api/agent/schedule/tick`, {
      headers: { authorization: "Bearer real-cron-secret" },
    });
    expect(response.status).toBe(202);
    await vi.waitFor(() => expect(dispatchDueAutomations).toHaveBeenCalledTimes(1));
  });
});

describe("POST /api/agent/schedule/run", () => {
  it("rejects an unsigned run", async () => {
    const response = await post("/api/agent/schedule/run", '{"userAutomationId":1}');
    expect(response.status).toBe(401);
    expect(runUserAutomationById).not.toHaveBeenCalled();
  });

  it("rejects a signed run with no row id", async () => {
    const response = await post("/api/agent/schedule/run", "{}", { signed: true });
    expect(response.status).toBe(400);
    expect(runUserAutomationById).not.toHaveBeenCalled();
    expect(runAutomationById).not.toHaveBeenCalled();
  });

  it("acks and runs a signed user-automation row", async () => {
    const response = await post(
      "/api/agent/schedule/run",
      '{"userAutomationId":7}',
      { signed: true }
    );
    expect(response.status).toBe(202);
    await vi.waitFor(() =>
      expect(runUserAutomationById).toHaveBeenCalledWith(7, expect.any(Date), {
        expectedNextFireAt: undefined,
      })
    );
  });

  it("forwards the tick-proved occurrence to the runner for re-proof", async () => {
    const response = await post(
      "/api/agent/schedule/run",
      '{"userAutomationId":7,"nextFireAt":"2026-08-18T09:00:00.000Z"}',
      { signed: true }
    );
    expect(response.status).toBe(202);
    await vi.waitFor(() =>
      expect(runUserAutomationById).toHaveBeenCalledWith(
        7,
        expect.any(Date),
        { expectedNextFireAt: new Date("2026-08-18T09:00:00.000Z") }
      )
    );
  });

  it("acks and runs a signed workspace-automation row", async () => {
    const response = await post(
      "/api/agent/schedule/run",
      '{"automationId":9}',
      { signed: true }
    );
    expect(response.status).toBe(202);
    await vi.waitFor(() => expect(runAutomationById).toHaveBeenCalledWith(9));
  });
});

describe("legacy Forge callbacks", () => {
  it("no longer serves /api/scheduled/*", async () => {
    const response = await post("/api/scheduled/user-automation", "{}", {
      signed: true,
    });
    expect(response.status).toBe(404);
    const workspace = await post("/api/scheduled/automation", "{}", { signed: true });
    expect(workspace.status).toBe(404);
  });
});
