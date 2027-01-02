import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { users, userIdentityAliases } from "../../drizzle/schema";
import { TEST_ACCOUNT_OPEN_ID } from "@shared/const";

/**
 * adoptUserByEmail is the anti-fork guard on the sign-in miss path: a
 * re-issued Neon Auth subject for an address that already owns a row must
 * rebind that row, never insert a second account beside it.
 */
const state = vi.hoisted(() => ({
  rows: [] as Array<{ id: number; openId: string }>,
  lookupRows: [] as Array<Record<string, unknown>>,
  aliasRows: [] as Array<{ user: Record<string, unknown> }>,
  lookups: [] as Array<{ table: unknown; condition: SQL }>,
  joins: [] as SQL[],
  updates: [] as Array<Record<string, unknown>>,
  inserts: [] as Array<Record<string, unknown>>,
  conflicts: [] as Array<Record<string, unknown>>,
  queries: [] as SQL[],
  aliasFailure: false,
  aliasConflict: false,
  updateFailure: false,
  inTransaction: false,
  locked: false,
  executeResult: { rows: [] } as
    | { rows?: Array<{ sessionEpoch: number | string }> }
    | Array<{ sessionEpoch: number | string }>,
}));

vi.mock("./core", () => {
  const chain = {
    transaction: async (fn: (tx: typeof chain) => Promise<unknown>) => {
      const before = { inserts: [...state.inserts], updates: [...state.updates], aliasRows: [...state.aliasRows] };
      state.inTransaction = true;
      try { return await fn(chain); }
      catch (error) { Object.assign(state, before); throw error; }
      finally { state.inTransaction = false; }
    },
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: (conflict: Record<string, unknown>) => {
          if (table === userIdentityAliases) {
            expect(state.inTransaction).toBe(true);
            expect(state.locked).toBe(true);
            return { returning: async () => {
              if (state.aliasFailure) throw new Error("alias insert failed");
              if (state.aliasConflict) return [];
              state.inserts.push(values);
              state.conflicts.push(conflict);
              state.aliasRows = [{ user: { ...state.rows[0], openId: "sub-new" } }];
              return [{ userId: values.userId }];
            } };
          }
          state.inserts.push(values);
          state.conflicts.push(conflict);
          return Promise.resolve();
        },
      }),
    }),
    execute: async (query: SQL) => {
      state.queries.push(query);
      return state.executeResult;
    },
    select: () => ({
      from: (table: unknown) => {
        const where = (condition: SQL) => {
          state.lookups.push({ table, condition });
          return {
            orderBy: () => ({ limit: () => ({ for: async (lock: string) => {
              expect(lock).toBe("update");
              state.locked = true;
              return state.rows;
            } }) }),
            limit: async () => table === userIdentityAliases ? state.aliasRows : state.lookupRows,
          };
        };
        return {
          where,
          innerJoin: (_table: unknown, condition: SQL) => {
            state.joins.push(condition);
            return { where };
          },
        };
      },
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          if (state.updateFailure) throw new Error("update failed");
          state.updates.push(values);
        },
      }),
    }),
  };
  return { requireDb: async () => chain };
});

import {
  upsertUser,
  adoptUserByEmail,
  getUserByOpenId,
  getOrCreateTestAccountUser,
  rotateTestAccountSession,
} from "./users";

beforeEach(() => {
  state.aliasFailure = false;
  state.aliasConflict = false;
  state.updateFailure = false;
  state.locked = false;
  state.rows = [];
  state.lookupRows = [];
  state.aliasRows = [];
  state.lookups = [];
  state.joins = [];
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

  it("persists the replaced alias and canonicalizes an email-less stale session", async () => {
    state.rows = [{ id: 7, openId: "sub-old" }];
    await adoptUserByEmail("someone@example.com", "sub-new");
    expect(state.inserts[0]).toEqual({ openId: "sub-old", userId: 7 });
    expect(state.conflicts[0].target).toBe(userIdentityAliases.openId);
    expect(state.conflicts[0].setWhere).toBeDefined();
    await expect(getUserByOpenId("sub-old")).resolves.toMatchObject({ id: 7, openId: "sub-new" });
    await upsertUser({ openId: "sub-old" });
    expect(state.inserts[1].openId).toBe("sub-new");
  });

  it.each(["aliasFailure", "updateFailure"] as const)("rolls back adoption on %s", async failure => {
    state.rows = [{ id: 7, openId: "sub-old" }];
    state[failure] = true;
    await expect(adoptUserByEmail("someone@example.com", "sub-new")).rejects.toThrow();
    expect(state.inserts).toEqual([]);
    expect(state.updates).toEqual([]);
    expect(state.aliasRows).toEqual([]);
  });

  it("keeps repeated alias writes idempotent for the same user", async () => {
    state.rows = [{ id: 7, openId: "sub-old" }];
    await adoptUserByEmail("someone@example.com", "sub-new");
    await expect(adoptUserByEmail("someone@example.com", "sub-new")).resolves.toBe(7);
    expect(state.conflicts[1].target).toBe(userIdentityAliases.openId);
    expect(new PgDialect().sqlToQuery(state.conflicts[1].setWhere as SQL)).toMatchObject({
      sql: '"user_identity_aliases"."userId" = $1', params: [7],
    });
  });

  it("rejects an alias belonging to another user before rebinding", async () => {
    state.rows = [{ id: 7, openId: "sub-old" }];
    state.aliasConflict = true;
    await expect(adoptUserByEmail("someone@example.com", "sub-new")).rejects.toThrow("Identity alias belongs to another user");
    expect(state.updates).toEqual([]);
    expect(state.inserts).toEqual([]);
  });

  it("leaves a row already on that subject untouched", async () => {
    state.rows = [{ id: 7, openId: "sub-new" }];
    expect(await adoptUserByEmail("someone@example.com", "sub-new")).toBe(7);
    expect(state.updates).toHaveLength(0);
  });
});

function lookupQuery(index: number) {
  return new PgDialect().sqlToQuery(state.lookups[index].condition);
}

describe("identity aliases", () => {
  const canonical = { id: 42, openId: "canonical-subject", email: "member@example.com", role: "user" };

  it("resolves an alias before a direct legacy row", async () => {
    state.aliasRows = [{ user: canonical }];
    state.lookupRows = [{ id: 43, openId: "legacy-subject" }];

    await expect(getUserByOpenId("legacy-subject")).resolves.toBe(canonical);

    expect(state.lookups).toHaveLength(1);
    expect(state.lookups[0].table).toBe(userIdentityAliases);
    expect(lookupQuery(0)).toMatchObject({
      sql: '"user_identity_aliases"."openId" = $1', params: ["legacy-subject"],
    });
    expect(new PgDialect().sqlToQuery(state.joins[0]).sql).toBe(
      '"user_identity_aliases"."userId" = "users"."id"'
    );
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
    expect(state.lookups.map(lookup => lookup.table)).toEqual([userIdentityAliases, users]);
    expect(lookupQuery(1).sql).toBe('"users"."email" = $1');
  });

  it("falls back to a direct subject when no alias exists", async () => {
    state.lookupRows = [canonical];
    await expect(getUserByOpenId("canonical-subject")).resolves.toBe(canonical);
    expect(state.lookups.map(lookup => lookup.table)).toEqual([userIdentityAliases, users]);
    expect(lookupQuery(1)).toMatchObject({
      sql: '"users"."openId" = $1', params: ["canonical-subject"],
    });
  });

  it("returns undefined for an unknown subject", async () => {
    await expect(getUserByOpenId("unknown-subject")).resolves.toBeUndefined();
    expect(state.inserts).toHaveLength(0);
  });

  it.each([undefined, "member@example.com"])(
    "upserts only the canonical subject with incoming email %s",
    async email => {
      state.aliasRows = [{ user: canonical }];
      state.lookupRows = [canonical];
      const incoming = { openId: "legacy-subject", name: "Member", email };
      await upsertUser(incoming);

      expect(incoming.openId).toBe("legacy-subject");
      expect(state.inserts).toHaveLength(1);
      expect(state.inserts[0]).toMatchObject({
        openId: "canonical-subject", name: "Member", email: "member@example.com",
      });
      expect(state.conflicts[0].target).toBe(users.openId);
      expect(state.conflicts[0].set).not.toHaveProperty("openId");
      if (email === undefined) {
        expect(lookupQuery(1).params).toEqual(["canonical-subject"]);
      }
    }
  );

  it("keeps direct upserts and session-only profile preservation intact", async () => {
    state.lookupRows = [canonical];
    await upsertUser({ openId: "direct-subject" });
    expect(state.inserts[0]).toMatchObject({ openId: "direct-subject", email: "member@example.com" });
    expect(lookupQuery(1).params).toEqual(["direct-subject"]);
    expect(state.conflicts[0].set).not.toHaveProperty("name");
    expect(state.conflicts[0].set).not.toHaveProperty("role");
  });

  it("creates a normal new identity with its incoming profile", async () => {
    await upsertUser({ openId: "new-subject", name: "New Member", email: "new@example.com" });
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0]).toMatchObject({
      openId: "new-subject", name: "New Member", email: "new@example.com", role: "user",
    });
    expect(state.conflicts[0].target).toBe(users.openId);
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
