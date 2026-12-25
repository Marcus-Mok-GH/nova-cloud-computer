import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Route-level coverage for PATCH /api/user-automations/:id: the schedule
 * edit contract the manual editor and the AI-edit Apply both speak.
 * Persistence itself is covered in userAutomations.test.ts; here the
 * scripted persistence layer records what the route asks it to write, so
 * the schedule-semantics decisions (which definition/cron the route
 * stamps) are pinned at the seam they are made.
 */

const hoisted = vi.hoisted(() => ({
  existing: null as Record<string, unknown> | null,
  updateCalls: [] as Array<{
    ownerId: number;
    id: number;
    input: Record<string, unknown>;
    options?: unknown;
  }>,
  updateResult: undefined as Record<string, unknown> | undefined,
}));

vi.mock("./db", () => ({
  createWorkspaceFileForUser: vi.fn(),
  createChatForUser: vi.fn(),
  getChatForUser: vi.fn(),
  getOrCreateWorkspace: vi.fn(async () => ({ id: 31 })),
}));
vi.mock("./db/core", () => ({ requireDb: vi.fn() }));
vi.mock("./agentRuns", () => ({ executeWebAgentRun: vi.fn() }));
vi.mock("./autonomousMission", () => ({ buildAutonomousMissionPrompt: vi.fn() }));

vi.mock("./userAutomations", async importOriginal => {
  const actual =
    await importOriginal<typeof import("./userAutomations")>();
  return {
    ...actual,
    getUserAutomation: vi.fn(async () => hoisted.existing),
    updateUserAutomation: vi.fn(
      async (
        ownerId: number,
        id: number,
        input: Record<string, unknown>,
        options?: unknown
      ) => {
        hoisted.updateCalls.push({ ownerId, id, input, options });
        return hoisted.updateResult;
      }
    ),
    createUserAutomation: vi.fn(async () => ({})),
    deleteUserAutomation: vi.fn(async () => true),
    listUserAutomations: vi.fn(async () => []),
    runUserAutomationById: vi.fn(async () => ({ skipped: true })),
  };
});

vi.mock("./scheduler", async importOriginal => ({
  ...(await importOriginal<typeof import("./scheduler")>()),
  dispatchDueAutomations: vi.fn(async () => ({ due: 0, dispatched: 0 })),
}));
vi.mock("./automations", () => ({
  runAutomationById: vi.fn(async () => undefined),
  WORKSPACE_DIGEST_CRON: "0 0 9 * * *",
}));
vi.mock("./_core/sdk", () => ({
  sdk: {
    authenticateRequest: vi.fn(async () => ({ id: 3, name: "Test" })),
  },
}));
vi.mock("./_core/cookies", () => ({ sessionToken: vi.fn(() => "test-session") }));
vi.mock("./routers", () => ({ appRouter: {} }));
vi.mock("./_core/context", () => ({ createContext: vi.fn(async () => ({})) }));
vi.mock("@trpc/server/adapters/express", () => ({
  createExpressMiddleware:
    () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("./automationPlannerRoute", () => ({
  automationPlannerRouter: (
    _req: unknown,
    _res: unknown,
    next: () => void
  ) => next(),
}));

process.env.AGENT_CONTINUE_SECRET = "test-route-secret";
const { app } = await import("./app");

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
  hoisted.updateCalls.length = 0;
  hoisted.updateResult = undefined;
});

function existingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    ownerId: 3,
    name: "Monthly report",
    instructions: "Summarise the month.",
    frequency: "custom",
    scheduleCron: "0 0 9 1 * *",
    scheduleTimezone: "Asia/Tokyo",
    executionPrompt: "Summarise the month.",
    args: {},
    definition: {},
    enabled: true,
    lastRunAt: new Date("2026-12-01T00:00:00.000Z"),
    lastError: null,
    updatedAt: new Date("2026-12-20T00:00:00.000Z"),
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    ...overrides,
  };
}

async function patch(body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/user-automations/7`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

describe("PATCH /api/user-automations/:id schedule edits", () => {
  it("allows replacing an advanced schedule with a complete preset", async () => {
    // The stored monthly expression cannot be read back into presets, but
    // a complete replacement needs nothing derived from it.
    hoisted.existing = existingRow();
    hoisted.updateResult = { ...existingRow(), scheduleCron: "0 0 18 * * *" };
    const { status } = await patch({
      frequency: "daily",
      time: "18:00",
      weekdays: [1, 2, 3, 4, 5],
      scheduleTimezone: "Asia/Tokyo",
    });
    expect(status).toBe(200);
    expect(hoisted.updateCalls).toHaveLength(1);
    expect(hoisted.updateCalls[0].input).toMatchObject({
      scheduleCron: "0 0 18 * * *",
      frequency: "daily",
    });
    const definition = hoisted.updateCalls[0].input.definition as Record<
      string,
      unknown
    >;
    expect(definition.scheduleSemantics).toBe("wall-clock");
  });

  it("rejects a partial preset edit on an advanced schedule", async () => {
    hoisted.existing = existingRow();
    const { status } = await patch({ time: "18:00" });
    expect(status).toBe(400);
    expect(hoisted.updateCalls).toHaveLength(0);
  });

  it("keeps UTC semantics on a timezone-only edit of a legacy advanced row", async () => {
    // The raw expression was never converted (it runs 09:00 UTC); stamping
    // it wall-clock under the new label would move every fire.
    hoisted.existing = existingRow();
    hoisted.updateResult = existingRow({ scheduleTimezone: "UTC" });
    const { status } = await patch({ scheduleTimezone: "UTC" });
    expect(status).toBe(200);
    expect(hoisted.updateCalls).toHaveLength(1);
    const input = hoisted.updateCalls[0].input;
    // Cron text unchanged and no definition sent: nothing stamps the row
    // wall-clock, so the stored UTC reading survives the label change.
    expect(input.scheduleCron).toBe("0 0 9 1 * *");
    expect(input.definition).toBeUndefined();
  });

  it("preserves the wall-clock marker on a definition-only patch", async () => {
    hoisted.existing = existingRow({
      definition: { scheduleSemantics: "wall-clock", runtime: { chatId: "c1" } },
    });
    hoisted.updateResult = hoisted.existing;
    const { status } = await patch({ definition: { intent: "revised" } });
    expect(status).toBe(200);
    const definition = hoisted.updateCalls[0].input.definition as Record<
      string,
      unknown
    >;
    expect(definition).toMatchObject({
      intent: "revised",
      scheduleSemantics: "wall-clock",
      runtime: { chatId: "c1" },
    });
  });

  it("writes no definition at all for a rename-only patch", async () => {
    // A snapshot definition write here would race a finishing runner and
    // could roll its runtime back; no definition in the request means no
    // definition in the update.
    hoisted.existing = existingRow({
      definition: { scheduleSemantics: "wall-clock", runtime: { chatId: "c1" } },
    });
    hoisted.updateResult = hoisted.existing;
    const { status } = await patch({ name: "Renamed" });
    expect(status).toBe(200);
    expect(hoisted.updateCalls[0].input.definition).toBeUndefined();
    expect(hoisted.updateCalls[0].input.scheduleCron).toBeUndefined();
  });

  it("maps a zero-row update under an expected version to 409", async () => {
    hoisted.existing = existingRow();
    hoisted.updateResult = undefined; // persistence matched no row: stale
    const { status } = await patch({
      name: "Renamed",
      expectedUpdatedAt: "2026-12-20T00:00:00.000Z",
    });
    expect(status).toBe(409);
    expect(hoisted.updateCalls[0].options).toEqual({
      expectedUpdatedAt: new Date("2026-12-20T00:00:00.000Z"),
    });
  });
});
