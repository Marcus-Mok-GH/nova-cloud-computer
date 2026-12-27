import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";

const createChatForUser = vi.fn(async () => ({
  id: "c00000000000000000000001",
  model: null,
  effort: null,
}));
const getChatForUser = vi.fn(
  async (): Promise<{ id: string; model: string; effort: string | null }> => ({
    id: "c0000000000000000000000001",
    model: "nova-ultra",
    effort: "high",
  })
);
const getSubscriptionForUser = vi.fn(async () => ({ plan: "free" }));
const listChatMessagesForUser = vi.fn(async () => []);
/** The Pro-entitlement gate (paid subscription OR console-operator role). */
const hasProAccessForUser = vi.fn(async () => false);
/** The plan level that gates the model catalogue (free / plus / pro). */
const getModelAccessForUser = vi.fn(
  async (): Promise<"free" | "plus" | "pro"> => "free"
);

vi.mock("./db", () => ({
  hasActiveAccessForUser: vi.fn(async () => true),
  createChatForUser,
  getChatForUser,
  getSubscriptionForUser,
  hasProAccessForUser,
  getModelAccessForUser,
  listChatMessagesForUser,
}));

vi.mock("./whop", () => ({
  createWhopCheckout: vi.fn(),
  createWhopPriorityCheckout: vi.fn(),
  getWhopPlanId: vi.fn(() => "plan_pro"),
  getWhopPriorityPlanId: vi.fn(() => "plan_BFyuf6PmE5wwz"),
  isWhopConfigured: vi.fn(() => true),
  isWhopCheckoutDebug: () => false,
  WhopNotConfiguredError: class extends Error {},
  whopConfigurationMessage: () => "Nova Pro is not configured on this deployment.",
  whopPriorityConfigurationMessage: () =>
    "Priority purchases are not configured on this deployment yet.",
}));

const { appRouter } = await import("./routers");

type UserRow = TrpcContext["user"];
function contextFor(user: UserRow): TrpcContext {
  return {
    user,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}
function userRow(id: number): UserRow {
  return {
    id,
    openId: `user-${id}`,
    email: `user${id}@example.com`,
    name: null,
    loginMethod: "test",
    role: "user",
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
  };
}

describe("chats model + effort router", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSubscriptionForUser.mockResolvedValue({ plan: "free" });
    hasProAccessForUser.mockResolvedValue(false);
    getModelAccessForUser.mockResolvedValue("free");
    createChatForUser.mockResolvedValue({ id: "c1", model: null, effort: null });
  });

  it("stores a free conversation with null model and null effort", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    await caller.chats.create({ title: "Task" });
    // Free model + auto effort both persist as null.
    expect(createChatForUser).toHaveBeenCalledWith(1, "Task", null, null);
  });

  it("rejects a premium model on a free plan", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    await expect(
      caller.chats.create({ title: "Task", model: "nova-ultra", effort: "high" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(createChatForUser).not.toHaveBeenCalled();
  });

  it("stores a premium model + supported effort on a Pro-access account", async () => {
    getModelAccessForUser.mockResolvedValue("pro");
    const caller = appRouter.createCaller(contextFor(userRow(2)));
    await caller.chats.create({ title: "Task", model: "nova-ultra", effort: "high" });
    expect(createChatForUser).toHaveBeenCalledWith(2, "Task", "nova-ultra", "high");
  });

  it("stores a Plus model on an active Plus plan", async () => {
    getModelAccessForUser.mockResolvedValue("plus");
    const caller = appRouter.createCaller(contextFor(userRow(7)));
    await caller.chats.create({ title: "Task", model: "gpt-6-luna" });
    expect(createChatForUser).toHaveBeenCalledWith(
      7,
      "Task",
      "gpt-6-luna",
      null
    );
  });

  it("stores the Plus models on an active Plus plan and refuses Pro-tier Terra", async () => {
    getModelAccessForUser.mockResolvedValue("plus");
    const caller = appRouter.createCaller(contextFor(userRow(7)));
    // DeepSeek V4.1 Flash and Mistral Large 4 moved down to Plus alongside
    // Nova Plus; GPT-6.1 Terra moved back up to Pro.
    await caller.chats.create({ title: "Task", model: "deepseek-v4.1-flash" });
    expect(createChatForUser).toHaveBeenCalledWith(7, "Task", "deepseek-v4.1-flash", null);
    await caller.chats.create({ title: "Task", model: "mistral-large-4" });
    expect(createChatForUser).toHaveBeenCalledWith(7, "Task", "mistral-large-4", null);
    await caller.chats.create({ title: "Task", model: "nova-plus" });
    expect(createChatForUser).toHaveBeenCalledWith(7, "Task", "nova-plus", null);
    await expect(
      caller.chats.create({ title: "Task", model: "gpt-6-1-terra" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("clamps an effort the selected model does not offer to auto (Nova Plus has no medium)", async () => {
    getModelAccessForUser.mockResolvedValue("plus");
    const caller = appRouter.createCaller(contextFor(userRow(7)));
    // Kimi K3.1 Pro's route accepts low/high/max only, so a medium ask
    // stores as auto (null) instead of travelling into the chat.
    await caller.chats.create({ title: "Task", model: "nova-plus", effort: "medium" });
    expect(createChatForUser).toHaveBeenCalledWith(7, "Task", "nova-plus", null);
    await caller.chats.create({ title: "Task", model: "nova-plus", effort: "max" });
    expect(createChatForUser).toHaveBeenCalledWith(7, "Task", "nova-plus", "max");
  });

  it("refuses a Plus model on free and a Pro model on Plus", async () => {
    const freeCaller = appRouter.createCaller(contextFor(userRow(8)));
    await expect(
      freeCaller.chats.create({ title: "Task", model: "grok-4.7" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    getModelAccessForUser.mockResolvedValue("plus");
    const plusCaller = appRouter.createCaller(contextFor(userRow(9)));
    await expect(
      plusCaller.chats.create({ title: "Task", model: "nova-ultra" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(createChatForUser).not.toHaveBeenCalled();
  });

  it("stores an explicit effort on an external premium model (all levels offered)", async () => {
    getModelAccessForUser.mockResolvedValue("pro");
    const caller = appRouter.createCaller(contextFor(userRow(3)));
    // Every model offers the full range now, so deepseek keeps "max".
    await caller.chats.create({
      title: "Task",
      model: "deepseek-v4.1-flash",
      effort: "max",
    });
    expect(createChatForUser).toHaveBeenCalledWith(
      3,
      "Task",
      "deepseek-v4.1-flash",
      "max"
    );
  });

  it("downgrades an effort level that does not exist to auto (null)", async () => {
    getModelAccessForUser.mockResolvedValue("pro");
    const caller = appRouter.createCaller(contextFor(userRow(5)));
    // Unknown levels can still never be smuggled in at create time.
    await caller.chats.create({
      title: "Task",
      model: "deepseek-v4.1-flash",
      effort: "ultra",
    });
    expect(createChatForUser).toHaveBeenCalledWith(
      5,
      "Task",
      "deepseek-v4.1-flash",
      null
    );
  });

  it("stores a deeper effort on the reasoning-capable Grok model", async () => {
    getModelAccessForUser.mockResolvedValue("pro");
    const caller = appRouter.createCaller(contextFor(userRow(6)));
    // Pollinations-backed Grok 4.7 supports the full reasoning range.
    await caller.chats.create({
      title: "Task",
      model: "grok-4.7",
      effort: "high",
    });
    expect(createChatForUser).toHaveBeenCalledWith(
      6,
      "Task",
      "grok-4.7",
      "high"
    );
  });

  it("rejects a model id that is not in the catalogue", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(4)));
    await expect(
      caller.chats.create({ title: "Task", model: "does-not-exist" })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(createChatForUser).not.toHaveBeenCalled();
  });

  it("reports the chat's effort (auto when unset) via chats.models", async () => {
    getChatForUser.mockResolvedValueOnce({
      id: "c1",
      model: "nova-ultra",
      effort: null,
    });
    const caller = appRouter.createCaller(contextFor(userRow(5)));
    const result = await caller.chats.models({ chatId: "c1" });
    expect(result.effort).toBe("auto");
    expect(result.current).toBe("nova-ultra");
  });

  it("never exposes gateway upstream ids in chats.models (Nova Plus included)", async () => {
    getChatForUser.mockResolvedValueOnce({
      id: "c1",
      model: "nova-plus",
      effort: null,
    });
    getModelAccessForUser.mockResolvedValueOnce("plus");
    const caller = appRouter.createCaller(contextFor(userRow(11)));
    const result = await caller.chats.models({ chatId: "c1" });
    for (const model of result.models) {
      expect(model).not.toHaveProperty("upstreamModel");
    }
    const plus = result.models.find(model => model.id === "nova-plus")!;
    expect(plus).toBeDefined();
    expect(plus.efforts).toEqual(["auto", "low", "high", "max"]);
    expect(plus.description).not.toMatch(/moonshot|kimi/i);
    expect(JSON.stringify(result.models)).not.toMatch(/kimi-k3|moonshotai/i);
  });

  it("reports the effective plan in chats.models: an operator reads paid", async () => {
    getChatForUser.mockResolvedValueOnce({
      id: "c1",
      model: "nova-ultra",
      effort: null,
    });
    getModelAccessForUser.mockResolvedValueOnce("pro");
    const caller = appRouter.createCaller(contextFor(userRow(6)));
    const result = await caller.chats.models({ chatId: "c1" });
    expect(result.plan).toBe("paid");
  });

  it("reports the effective plan in chats.models: an active Plus plan reads plus", async () => {
    getChatForUser.mockResolvedValueOnce({
      id: "c1",
      model: "grok-4.7",
      effort: null,
    });
    getModelAccessForUser.mockResolvedValueOnce("plus");
    const caller = appRouter.createCaller(contextFor(userRow(10)));
    const result = await caller.chats.models({ chatId: "c1" });
    expect(result.plan).toBe("plus");
  });
});


describe("chats messages ledger", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listChatMessagesForUser.mockResolvedValue([
      { id: 7, role: "assistant", content: "hi" },
    ]);
  });

  it("returns the full history when no cursor is given", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    const rows = await caller.chats.messages({ chatId: "c1" });
    expect(listChatMessagesForUser).toHaveBeenCalledWith(1, "c1", undefined);
    expect(rows).toEqual([{ id: 7, role: "assistant", content: "hi" }]);
  });

  it("passes the cursor through so a poll ships only newer rows", async () => {
    const caller = appRouter.createCaller(contextFor(userRow(1)));
    await caller.chats.messages({ chatId: "c1", afterId: 42 });
    expect(listChatMessagesForUser).toHaveBeenCalledWith(1, "c1", 42);
  });
});
