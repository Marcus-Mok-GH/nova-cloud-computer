import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { TEST_ACCOUNT_OPEN_ID } from "@shared/const";

/**
 * adoptUserByEmail is the anti-fork guard on the sign-in miss path: a
 * re-issued Neon Auth subject for an address that already owns a row must
 * rebind that row, never insert a second account beside it.
 */
const state = vi.hoisted(() => ({
  rows: [] as Array<{ id: number; openId: string }>,
  lookupRows: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  inserts: [] as Array<Record<string, unknown>>,
  conflicts: [] as Array<Record<string, unknown>>,
  queries: [] as SQL[],
  executeResult: { rows: [] } as
    | { rows?: Array<{ sessionEpoch: number | string }> }
    | Array<{ sessionEpoch: number | string }>,
}));

vi.mock("./core", () => {
  const chain = {
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: async (conflict: Record<string, unknown>) => {
          state.inserts.push(values);
          state.conflicts.push(conflict);
        },
      }),
    }),
    execute: async (query: SQL) => {
      state.queries.push(query);
      return state.executeResult;
    },
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({ limit: async () => state.rows }),
          limit: async () => state.lookupRows,
        }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          state.updates.push(values);
        },
      }),
    }),
  };
  return { requireDb: async () => chain };
});

import {
  adoptUserByEmail,
  getUserByOpenId,
  getOrCreateTestAccountUser,
  rotateTestAccountSession,
} from "./users";

beforeEach(() => {
  state.rows = [];
  state.lookupRows = [];
  state.updates = [];
  state.inserts = [];
  state.conflicts = [];
  state.queries = [];
  state.executeResult = { rows: [] };
});

describe("adoptUserByEmail", () => {
  it("returns null and writes nothing when no row holds the address", async () => {
    expect(await adoptUserByEmail("someone@example.com", "sub-new")).toBeNull();
    expect(state.updates).toHaveLength(0);
  });

  it("rebinds the stored row to the incoming subject", async () => {
    state.rows = [{ id: 7, openId: "sub-old" }];
    expect(await adoptUserByEmail("someone@example.com", "sub-new")).toBe(7);
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]).toMatchObject({ openId: "sub-new" });
  });

  it("leaves a row already on that subject untouched", async () => {
    state.rows = [{ id: 7, openId: "sub-new" }];
    expect(await adoptUserByEmail("someone@example.com", "sub-new")).toBe(7);
    expect(state.updates).toHaveLength(0);
  });

  it("resolves the legacy production subject to the canonical developer row", async () => {
    const canonical = {
      id: 1,
      openId: "8ffda4b4-a24e-4a89-a145-da3f07d3aabe",
      role: "developer",
    };
    state.lookupRows = [canonical];
    await expect(
      getUserByOpenId("b9451ac1-48b0-4144-845a-c5413837ce64")
    ).resolves.toEqual(canonical);
  });
});

describe("getOrCreateTestAccountUser", () => {
  it("upserts the email-less test identity and returns the stored row", async () => {
    const account = {
      id: 17,
      openId: TEST_ACCOUNT_OPEN_ID,
      email: null,
      sessionEpoch: null,
    };
    state.lookupRows = [account];
    await expect(getOrCreateTestAccountUser()).resolves.toBe(account);
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0]).toMatchObject({
      openId: TEST_ACCOUNT_OPEN_ID,
      name: "Test Account",
      email: null,
      loginMethod: "test_account",
      role: "user",
    });
    expect(state.conflicts[0].set).toMatchObject({
      name: "Test Account",
      loginMethod: "test_account",
    });
    expect(state.conflicts[0].set).not.toHaveProperty("sessionEpoch");
  });

  it("returns undefined if the lookup after upsert finds no row", async () => {
    await expect(getOrCreateTestAccountUser()).resolves.toBeUndefined();
    expect(state.inserts).toHaveLength(1);
  });
});

describe("rotateTestAccountSession", () => {
  it("increments a nullable epoch in one parameterized update and returns a number", async () => {
    state.executeResult = { rows: [{ sessionEpoch: "1" }] };
    await expect(rotateTestAccountSession(17)).resolves.toBe(1);
    expect(state.queries).toHaveLength(1);
    const query = new PgDialect().sqlToQuery(state.queries[0]);
    expect(query.sql.replace(/\s+/g, " ").trim()).toBe(
      'UPDATE "users" SET "sessionEpoch" = COALESCE("sessionEpoch", 0) + 1 WHERE "id" = $1 RETURNING "sessionEpoch"'
    );
    expect(query.params).toEqual([17]);
    expect(state.updates).toHaveLength(0);
  });

  it("supports an array result from the database driver", async () => {
    state.executeResult = [{ sessionEpoch: 4 }];
    await expect(rotateTestAccountSession(17)).resolves.toBe(4);
  });

  it.each([{ rows: [] }, [], {}])(
    "returns undefined when no row matches (%j)",
    async result => {
      state.executeResult = result;
      await expect(rotateTestAccountSession(999)).resolves.toBeUndefined();
    }
  );
});
