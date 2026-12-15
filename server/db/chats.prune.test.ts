import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression: the Telegram chat prune used to delete the N oldest chats
 * unconditionally, cascade-wiping every message in them the moment a user
 * crossed MAX_TELEGRAM_CHATS (100). `listMessagelessChatsForUser` is the only
 * source of ids the prune may delete, so its one job is to return *only*
 * chats that hold no messages. These tests pin that: a chat containing even a
 * single message is never returned - even when it is the oldest one.
 */
const state = vi.hoisted(() => ({
  /** Owner's chats, oldest first (the db orders by asc(updatedAt)). */
  allChats: [] as Array<{ id: string; updatedAt: string }>,
  /** Chats that have at least one message row. */
  messageChatIds: [] as string[],
  calls: 0,
}));

vi.mock("./workspace", async () => {
  const actual = await vi.importActual<typeof import("./workspace")>("./workspace");
  return { ...actual, getOrCreateWorkspace: vi.fn(async () => ({ id: 42 })) };
});

vi.mock("./core", async () => {
  const actual = await vi.importActual<typeof import("./core")>("./core");
  return {
    ...actual,
    // Two chained reads: (1) the workspace's chats, (2) the messages held by
    // those chats. The mock branches on call order and returns pre-shaped data
    // so the real filtering logic under test does the work.
    requireDb: vi.fn(async () => ({
      select: () => {
        state.calls += 1;
        if (state.calls === 1) {
          return {
            from: () => ({
              where: () => ({ orderBy: async () => state.allChats }),
            }),
          };
        }
        return {
          from: () => ({
            where: async () => state.messageChatIds.map((chatId) => ({ chatId })),
          }),
        };
      },
    })),
  };
});

import { listMessagelessChatsForUser } from "./chats";

function seed(chats: Array<{ id: string; updatedAt: string }>, withMessages: string[]) {
  state.allChats = chats;
  state.messageChatIds = withMessages;
  state.calls = 0;
}

const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`;

describe("listMessagelessChatsForUser", () => {
  beforeEach(() => vi.clearAllMocks());

  it("never returns a chat that has messages - even when it is the oldest", () => {
    // c1 is the oldest AND has messages; c2..c5 are empty.
    seed(
      [
        { id: "c1", updatedAt: day(1) },
        { id: "c2", updatedAt: day(2) },
        { id: "c3", updatedAt: day(3) },
        { id: "c4", updatedAt: day(4) },
        { id: "c5", updatedAt: day(5) },
      ],
      ["c1"],
    );
    const result = listMessagelessChatsForUser(1, 3);
    return expect(result).resolves.toEqual([
      { id: "c2", updatedAt: day(2) },
      { id: "c3", updatedAt: day(3) },
      { id: "c4", updatedAt: day(4) },
    ]);
  });

  it("returns nothing when every excess chat contains messages (the live 118-chat case)", () => {
    seed(
      [
        { id: "c1", updatedAt: day(1) },
        { id: "c2", updatedAt: day(2) },
        { id: "c3", updatedAt: day(3) },
      ],
      ["c1", "c2", "c3"],
    );
    return expect(listMessagelessChatsForUser(1, 3)).resolves.toEqual([]);
  });

  it("returns the oldest empty chats up to the limit", () => {
    seed(
      [
        { id: "c1", updatedAt: day(1) },
        { id: "c2", updatedAt: day(2) },
        { id: "c3", updatedAt: day(3) },
        { id: "c4", updatedAt: day(4) },
      ],
      [],
    );
    return expect(listMessagelessChatsForUser(1, 2)).resolves.toEqual([
      { id: "c1", updatedAt: day(1) },
      { id: "c2", updatedAt: day(2) },
    ]);
  });

  it("short-circuits a non-positive limit without touching the database", async () => {
    seed([{ id: "c1", updatedAt: day(1) }], ["c1"]);
    await expect(listMessagelessChatsForUser(1, 0)).resolves.toEqual([]);
    expect(state.calls).toBe(0);
  });
});
