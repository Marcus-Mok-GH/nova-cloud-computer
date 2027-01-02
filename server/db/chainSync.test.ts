import { describe, expect, it } from "vitest";
import {
  buildTableMetadata,
  chainSyncEnabled,
  ensureChainSyncSchema,
  ensureChainSyncSchemas,
  isPrimaryCaughtUp,
  runChainSyncTick,
  syncTarget,
  type ChainSyncHop,
  type SyncClient,
} from "./chainSync";

/**
 * In-memory SyncClient fakes. The engine speaks a small, fixed SQL dialect
 * (catalog reads, journal reads, upserts, deletes, cursor writes); the fake
 * pattern-matches those statements against per-database Maps so tests can
 * assert on resulting table contents rather than SQL text.
 */

type Row = Record<string, unknown>;

const TABLE_DEFS: Record<string, { pk: string[]; columns: string[]; refs?: string[] }> = {
  users: { pk: ["id"], columns: ["id", "name", "createdAt", "updatedAt"] },
  chats: {
    pk: ["id"],
    columns: ["id", "userId", "title", "createdAt", "updatedAt"],
    refs: ["users"],
  },
  chat_messages: {
    pk: ["id"],
    columns: ["id", "chatId", "content", "createdAt"],
  },
};

function pkKeyOf(row: Row, table: string): string {
  return TABLE_DEFS[table].pk.map(c => String(row[c])).join("|");
}

class FakeDb {
  tables = new Map<string, Map<string, Row>>();
  journal: Array<{
    seq: number;
    table_name: string;
    op: string;
    pk_json: Row;
    row_json: Row | null;
    changed_at?: string;
  }> = [];
  tombstones: Array<{ table_name: string; pk_json: Row }> = [];
  state = new Map<string, Row>();
  queries: string[] = [];

  constructor(seed: Record<string, Row[]> = {}) {
    for (const [name, rows] of Object.entries(seed)) {
      const map = new Map(rows.map(r => [pkKeyOf(r, name), { ...r }]));
      this.tables.set(name, map);
    }
  }

  seedJournal(entries: Array<Omit<(typeof this.journal)[number], "seq">>) {
    this.journal = entries.map((e, i) => ({ ...e, seq: i + 1 }));
  }

  rows(table: string): Row[] {
    return [...(this.tables.get(table)?.values() ?? [])];
  }

  client(): SyncClient {
    const db = this;
    return {
      async query(text: string, params: unknown[] = []) {
        return db.run(text, params);
      },
    };
  }

  private async run(
    text: string,
    params: unknown[]
  ): Promise<{ rows: Row[] }> {
    const sql = text.trim().replace(/\s+/g, " ");
    this.queries.push(sql);

    if (/FROM information_schema\.tables/i.test(sql)) {
      return {
        rows: Object.keys(TABLE_DEFS).map(name => ({
          name,
          pk: TABLE_DEFS[name].pk,
        })),
      };
    }
    if (/FROM pg_constraint/i.test(sql)) {
      const names = Array.isArray(params[0])
        ? params[0].map(String)
        : [String(params[0] ?? "")];
      return {
        rows: names.flatMap(name => {
          const refs = TABLE_DEFS[name]?.refs ?? [];
          return refs.map(ref_table => ({
            table_name: name,
            ref_table,
            column_name: "userId",
            referenced_column: "id",
          }));
        }),
      };
    }
    if (/FROM information_schema\.columns/i.test(sql)) {
      const names = Array.isArray(params[0])
        ? params[0].map(String)
        : [String(params[0] ?? /table_name = '([^']+)'/.exec(sql)?.[1] ?? "")];
      return {
        rows: names.flatMap(name =>
          (TABLE_DEFS[name]?.columns ?? []).map(column_name => ({
            table_name: name,
            column_name,
          }))
        ),
      };
    }
    if (/CREATE TABLE IF NOT EXISTS "db_sync_journal"/i.test(sql)) return { rows: [] };
    if (/CREATE INDEX IF NOT EXISTS "db_sync_journal_seq_idx"/i.test(sql)) return { rows: [] };
    if (/CREATE TABLE IF NOT EXISTS "db_sync_state"/i.test(sql)) return { rows: [] };
    if (/CREATE TABLE IF NOT EXISTS "db_sync_tombstone"/i.test(sql)) return { rows: [] };
    if (/ALTER TABLE "db_sync_state" ADD COLUMN/i.test(sql)) return { rows: [] };
    if (/set_config\(.nova\.chain_sync_replay./i.test(sql)) return { rows: [] };
    if (/CREATE OR REPLACE FUNCTION/i.test(sql)) return { rows: [] };
    // No trigger exists yet in the fake catalog, so the engine installs one.
    if (/FROM pg_trigger/i.test(sql)) return { rows: [] };
    if (/CREATE TRIGGER/i.test(sql)) return { rows: [] };
    if (/DROP TRIGGER/i.test(sql)) return { rows: [] };

    if (/COALESCE\(max\("seq"\), 0\) AS head FROM "db_sync_journal"/i.test(sql)) {
      const head = this.journal.length ? this.journal[this.journal.length - 1].seq : 0;
      return { rows: [{ head }] };
    }
    if (/min\("seq"\) AS first_lagged/i.test(sql)) {
      const after = Number(params[0]);
      const lagMs = Number(params[1] ?? 5000);
      const cutoff = Date.now() - lagMs;
      let first: number | null = null;
      for (const e of this.journal) {
        if (e.seq <= after) continue;
        const t = e.changed_at ? new Date(e.changed_at).getTime() : NaN;
        // Entries without a timestamp are treated as old (safe), matching
        // the engine's `isWithinReplayLag` fallback.
        if (!Number.isNaN(t) && t > cutoff) { first = e.seq; break; }
      }
      return { rows: [{ first_lagged: first }] };
    }
    if (/COALESCE\(min\("seq"\), 0\) AS min FROM "db_sync_journal"/i.test(sql)) {
      return { rows: [{ min: this.journal.length ? this.journal[0].seq : 0 }] };
    }
    if (/FROM "db_sync_journal" WHERE "seq" > /i.test(sql)) {
      const after = Number(params[0]);
      const limit = Number(params[1]);
      const rows = this.journal
        .filter(e => e.seq > after)
        .slice(0, limit)
        .map(e => ({
          seq: e.seq,
          table_name: e.table_name,
          op: e.op,
          pk_json: e.pk_json,
          row_json: e.row_json,
          changed_at: e.changed_at ?? new Date(Date.now() - 60_000).toISOString(),
        }));
      return { rows };
    }
    if (/FROM "db_sync_tombstone"/i.test(sql)) {
      const table = String(params[0]);
      return {
        rows: this.tombstones
          .filter(t => t.table_name === table)
          .map(t => ({ pk_json: t.pk_json })),
      };
    }
    if (/FROM "db_sync_journal"[\s\S]*"op" = 'DELETE'/i.test(sql)) {
      const table = String(params[0]);
      return {
        rows: this.journal
          .filter(e => e.table_name === table && e.op === "DELETE")
          .map(e => ({ pk_json: e.pk_json })),
      };
    }
    if (/SELECT "last_applied_seq", "origin_backend", "initialized" FROM "db_sync_state"/i.test(sql)) {
      const row = this.state.get(String(params[0]));
      return { rows: row ? [{ last_applied_seq: row.last_applied_seq, origin_backend: row.origin_backend ?? "", initialized: row.initialized ?? false }] : [] };
    }
    if (/SELECT "epoch", "origin_backend", "last_applied_seq", "last_sync_at", "last_error"/i.test(sql)) {
      const row = this.state.get(String(params[0]));
      return { rows: row ? [{ epoch: row.epoch ?? 0, origin_backend: row.origin_backend ?? "", last_applied_seq: row.last_applied_seq ?? 0, last_sync_at: row.last_sync_at ?? null, last_error: row.last_error ?? null }] : [] };
    }
    if (/INSERT INTO "db_sync_state"/i.test(sql)) {
      const [backend, cursor, error, origin, initialized] = params as [string, number, string | null, string?, boolean?];
      const prev = this.state.get(backend) ?? { epoch: 0 };
      this.state.set(backend, {
        ...prev,
        // Monotonic cursor, mirroring the real GREATEST() upsert.
        last_applied_seq: Math.max(Number(prev.last_applied_seq ?? 0), Number(cursor)),
        last_error: error,
        origin_backend: origin ?? prev.origin_backend ?? "",
        initialized: (prev.initialized ?? false) || (initialized ?? false),
        last_sync_at: new Date(),
      });
      return { rows: [] };
    }
    if (/INSERT INTO "db_sync_state"[\s\S]*RETURNING "epoch"/i.test(sql)) {
      const backend = String(params[0]);
      const prev = this.state.get(backend) ?? { epoch: 0 };
      const epoch = Number(prev.epoch ?? 0) + 1;
      this.state.set(backend, { ...prev, epoch });
      return { rows: [{ epoch }] };
    }

    const insertMatch = /INSERT INTO public\."([^"]+)"/i.exec(sql);
    if (insertMatch) {
      const table = insertMatch[1];
      const colsMatch = /\(([^)]+)\) VALUES/i.exec(sql);
      const cols = (colsMatch?.[1] ?? "")
        .split(",")
        .map(c => c.trim().replace(/"/g, ""));
      const row: Row = {};
      cols.forEach((c, i) => { row[c] = params[i]; });
      if (!this.tables.has(table)) this.tables.set(table, new Map());
      this.tables.get(table)!.set(pkKeyOf(row, table), row);
      return { rows: [] };
    }

    const deleteMatch = /DELETE FROM public\."([^"]+)"/i.exec(sql);
    if (deleteMatch) {
      const table = deleteMatch[1];
      const whereCols = [...sql.matchAll(/"([^"]+)" = \$\d+/g)].map(m => m[1]);
      const probe: Row = {};
      whereCols.forEach((c, i) => { probe[c] = params[i]; });
      this.tables.get(table)?.delete(pkKeyOf(probe, table));
      return { rows: [] };
    }

    const selectMatch = /SELECT [\s\S]* FROM public\."([^"]+)"/i.exec(sql);
    if (selectMatch) {
      return { rows: this.rows(selectMatch[1]).map(r => ({ ...r })) };
    }

    if (/pg_get_serial_sequence/i.test(sql)) return { rows: [{ seq: null }] };
    if (/setval/i.test(sql)) return { rows: [{ setval: 1 }] };

    throw new Error(`FakeDb: unhandled SQL: ${sql.slice(0, 160)}`);
  }
}

function hop(backend: string, db: FakeDb): ChainSyncHop {
  return { backend, client: db.client() };
}

const T0 = new Date("2026-12-27T00:00:00Z");
const T1 = new Date("2026-12-28T00:00:00Z");

describe("buildTableMetadata", () => {
  it("associates composite and self-referencing foreign keys with the right table", () => {
    const metadata = buildTableMetadata(
      [
        { name: "folders", pkColumns: ["tenantId", "id"] },
        { name: "users", pkColumns: ["tenantId", "id"] },
        { name: "profiles", pkColumns: ["id"] },
      ],
      [
        { table_name: "folders", column_name: "tenantId" },
        { table_name: "folders", column_name: "id" },
        { table_name: "users", column_name: "tenantId" },
        { table_name: "users", column_name: "id" },
        { table_name: "profiles", column_name: "id" },
      ],
      [
        { table_name: "folders", ref_table: "users", column_name: "ownerTenantId", referenced_column: "tenantId" },
        { table_name: "folders", ref_table: "users", column_name: "ownerId", referenced_column: "id" },
        { table_name: "folders", ref_table: "folders", column_name: "parentTenantId", referenced_column: "tenantId" },
        { table_name: "folders", ref_table: "folders", column_name: "parentId", referenced_column: "id" },
        { table_name: "profiles", ref_table: "users", column_name: "userId", referenced_column: "id" },
      ]
    );

    expect(metadata).toEqual([
      expect.objectContaining({
        name: "folders",
        references: ["users"],
        selfReferences: [
          { column: "parentTenantId", referencedColumn: "tenantId" },
          { column: "parentId", referencedColumn: "id" },
        ],
      }),
      expect.objectContaining({
        name: "profiles",
        references: ["users"],
        selfReferences: [],
      }),
      expect.objectContaining({ name: "users", references: [], selfReferences: [] }),
    ]);
  });
});

describe("chainSyncEnabled", () => {
  it("is on unless explicitly off", () => {
    expect(chainSyncEnabled({} as NodeJS.ProcessEnv)).toBe(true);
    expect(chainSyncEnabled({ NOVA_DB_CHAIN_SYNC: "off" } as NodeJS.ProcessEnv)).toBe(false);
    expect(chainSyncEnabled({ NOVA_DB_CHAIN_SYNC: "ON" } as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe("ensureChainSyncSchema", () => {
  it("creates journal/state tables and installs a trigger per user table", async () => {
    const db = new FakeDb();
    await ensureChainSyncSchema(db.client());
    const joined = db.queries.join("\n");
    expect(joined).toMatch(/CREATE TABLE IF NOT EXISTS "db_sync_journal"/);
    expect(joined).toMatch(/CREATE TABLE IF NOT EXISTS "db_sync_state"/);
    expect(joined).toMatch(/CREATE OR REPLACE FUNCTION public\."nova_sync_journal_fn"/);
    for (const table of Object.keys(TABLE_DEFS)) {
      expect(joined).toContain(`"nova_sync_journal_${table}"`);
    }
  });

  it("batches catalog reads but installs each table trigger atomically", async () => {
    const db = new FakeDb();
    await ensureChainSyncSchema(db.client());

    const columnMetadataReads = db.queries.filter(sql =>
      /FROM information_schema\.columns/i.test(sql)
    );
    expect(columnMetadataReads).toHaveLength(1);

    const foreignKeyMetadataReads = db.queries.filter(sql =>
      /FROM pg_constraint/i.test(sql)
    );
    expect(foreignKeyMetadataReads).toHaveLength(1);
    expect(foreignKeyMetadataReads[0]).toContain(
      "generate_subscripts(fk.conkey, 1)"
    );
    expect(foreignKeyMetadataReads[0]).toContain(
      "fk.conkey[key_positions.idx]"
    );
    expect(foreignKeyMetadataReads[0]).toContain(
      "fk.confkey[key_positions.idx]"
    );

    const triggerChecks = db.queries.filter(sql => /FROM pg_trigger/i.test(sql));
    expect(triggerChecks).toHaveLength(1);

    const triggerInstalls = db.queries.filter(sql => /CREATE TRIGGER/i.test(sql));
    expect(triggerInstalls).toHaveLength(Object.keys(TABLE_DEFS).length);
    for (const table of Object.keys(TABLE_DEFS)) {
      const trigger = `"nova_sync_journal_${table}"`;
      const install = triggerInstalls.find(sql => sql.includes(`CREATE TRIGGER ${trigger}`));
      expect(install).toContain(`DROP TRIGGER IF EXISTS ${trigger}`);
      expect(install).toContain(`CREATE TRIGGER ${trigger}`);
    }
  });

  it("does not recreate a trigger already present on its table", async () => {
    const db = new FakeDb();
    const inner = db.client();
    const client = {
      async query(text: string, params?: unknown[]) {
        const result = await inner.query(text, params);
        if (/FROM pg_trigger/i.test(text)) {
          return { rows: [{ table_name: "users", trigger_name: "nova_sync_journal_users" }] };
        }
        return result;
      },
    };

    await ensureChainSyncSchema(client);

    const triggerInstalls = db.queries.filter(sql => /CREATE TRIGGER/i.test(sql));
    expect(triggerInstalls).toHaveLength(2);
    expect(
      triggerInstalls.some(
        sql =>
          sql.includes('DROP TRIGGER IF EXISTS "nova_sync_journal_chats"') &&
          sql.includes('CREATE TRIGGER "nova_sync_journal_chats"')
      )
    ).toBe(true);
    expect(
      triggerInstalls.some(
        sql =>
          sql.includes('DROP TRIGGER IF EXISTS "nova_sync_journal_chat_messages"') &&
          sql.includes('CREATE TRIGGER "nova_sync_journal_chat_messages"')
      )
    ).toBe(true);
    expect(
      triggerInstalls.some(sql => sql.includes('nova_sync_journal_users'))
    ).toBe(false);
  });
});

describe("ensureChainSyncSchemas", () => {
  it("prepares independent database hops concurrently", async () => {
    const started: string[] = [];
    let releaseFirstQueries!: () => void;
    const firstQueries = new Promise<void>(resolve => { releaseFirstQueries = resolve; });
    const readyFor = new Set<string>();
    const hops = ["primary", "backup"].map(backend => {
      const inner = new FakeDb().client();
      let firstQuery = true;
      return {
        backend,
        client: {
          async query(text: string, params?: unknown[]) {
            if (firstQuery) {
              firstQuery = false;
              started.push(backend);
              if (started.length === 2) releaseFirstQueries();
              await firstQueries;
            }
            return inner.query(text, params);
          },
        },
      };
    });

    await ensureChainSyncSchemas(hops, readyFor, () => undefined);

    expect(started).toEqual(["primary", "backup"]);
    expect(readyFor).toEqual(new Set(["primary", "backup"]));
  });

  it("keeps successful hops available when another hop fails schema setup", async () => {
    const db = new FakeDb();
    const failed = new Error("backup unavailable");
    const readyFor = new Set<string>();
    const errors: Array<[string, unknown]> = [];

    await ensureChainSyncSchemas(
      [
        hop("primary", db),
        {
          backend: "backup",
          client: {
            async query() {
              throw failed;
            },
          },
        },
      ],
      readyFor,
      (backend, error) => errors.push([backend, error])
    );

    expect(readyFor).toEqual(new Set(["primary"]));
    expect(errors).toEqual([["backup", failed]]);
  });

  it("does not mark a hop ready when an individual trigger install fails", async () => {
    const db = new FakeDb();
    const inner = db.client();
    const failed = new Error("chat trigger install failed");
    const client = {
      async query(text: string, params?: unknown[]) {
        const result = await inner.query(text, params);
        if (text.includes('CREATE TRIGGER "nova_sync_journal_chats"')) {
          throw failed;
        }
        return result;
      },
    };
    const readyFor = new Set<string>();
    const errors: Array<[string, unknown]> = [];

    await ensureChainSyncSchemas(
      [{ backend: "backup", client }],
      readyFor,
      (backend, error) => errors.push([backend, error])
    );

    expect(readyFor.has("backup")).toBe(false);
    expect(errors).toEqual([["backup", failed]]);
    expect(
      db.queries.some(sql => sql.includes('CREATE TRIGGER "nova_sync_journal_chat_messages"'))
    ).toBe(true);
    expect(
      db.queries.some(sql => sql.includes('CREATE TRIGGER "nova_sync_journal_chats"'))
    ).toBe(true);
    expect(
      db.queries.some(sql => sql.includes('CREATE TRIGGER "nova_sync_journal_users"'))
    ).toBe(false);
  });
});

describe("syncTarget journal replay", () => {
  it("upserts inserts/updates and deletes in seq order and advances the cursor", async () => {
    const source = new FakeDb({
      users: [{ id: 1, name: "Ada", createdAt: T0, updatedAt: T1 }],
      chats: [{ id: "c1", userId: 1, title: "Hi", createdAt: T1, updatedAt: T1 }],
    });
    source.seedJournal([
      { table_name: "users", op: "INSERT", pk_json: { id: 1 }, row_json: { id: 1, name: "Ada", createdAt: T0, updatedAt: T1 } },
      { table_name: "chats", op: "INSERT", pk_json: { id: "c1" }, row_json: { id: "c1", userId: 1, title: "Hi", createdAt: T1, updatedAt: T1 } },
      { table_name: "chats", op: "DELETE", pk_json: { id: "c-gone" }, row_json: null },
    ]);
    const target = new FakeDb({
      chats: [{ id: "c-gone", userId: 1, title: "Old", createdAt: T0, updatedAt: T0 }],
    });

    const result = await syncTarget(hop("backup6", source), hop("backup7", target));

    // Fresh target (cursor 0) against a non-empty journal sweeps.
    expect(result).toMatchObject({ backend: "backup7", cursor: 3, swept: true });
    expect(target.rows("users")).toEqual([{ id: 1, name: "Ada", createdAt: T0, updatedAt: T1 }]);
    expect(target.rows("chats").map(r => r.id)).toEqual(["c1"]);
    expect(target.state.get("backup7")?.last_applied_seq).toBe(3);
  });

  it("is idempotent: a second tick applies nothing", async () => {
    const source = new FakeDb({
      users: [{ id: 2, name: "Bo", createdAt: T1, updatedAt: T1 }],
    });
    source.seedJournal([
      { table_name: "users", op: "INSERT", pk_json: { id: 2 }, row_json: { id: 2, name: "Bo", createdAt: T1, updatedAt: T1 } },
    ]);
    const target = new FakeDb();
    await syncTarget(hop("backup6", source), hop("backup7", target));
    const again = await syncTarget(hop("backup6", source), hop("backup7", target));
    expect(again.applied).toBe(0);
    expect(target.rows("users")).toHaveLength(1);
  });
});

describe("syncTarget sweep fallback", () => {
  it("sweeps when the target cursor was pruned from the journal", async () => {
    const source = new FakeDb({
      users: [
        { id: 1, name: "Newer", createdAt: T0, updatedAt: T1 },
        { id: 2, name: "Fresh", createdAt: T1, updatedAt: T1 },
      ],
    });
    // Journal head is far ahead; min seq 500 means everything before pruned.
    source.journal = [{ seq: 500, table_name: "users", op: "UPDATE", pk_json: { id: 1 }, row_json: null }];
    const target = new FakeDb({
      users: [
        { id: 1, name: "Stale", createdAt: T0, updatedAt: T0 },
        { id: 3, name: "Ghost", createdAt: T0, updatedAt: T0 },
      ],
    });
    target.state.set("backup7", { last_applied_seq: 10 });

    const result = await syncTarget(hop("backup6", source), hop("backup7", target));

    expect(result.swept).toBe(true);
    expect(result.cursor).toBe(500);
    const names = Object.fromEntries(target.rows("users").map(r => [r.id, r.name]));
    expect(names[1]).toBe("Newer"); // newer source row wins
    expect(names[2]).toBe("Fresh"); // missing row inserted
    expect(names[3]).toBe("Ghost"); // never seen by source: left alone
  });

  it("sweep deletes a target-only row the source journal proves was deleted", async () => {
    const source = new FakeDb({
      users: [{ id: 1, name: "Ada", createdAt: T0, updatedAt: T1 }],
    });
    source.journal = [
      { seq: 900, table_name: "users", op: "DELETE", pk_json: { id: 9 }, row_json: null },
    ];
    const target = new FakeDb({
      users: [
        { id: 1, name: "Ada", createdAt: T0, updatedAt: T1 },
        { id: 9, name: "Deleted", createdAt: T0, updatedAt: T0 },
      ],
    });
    target.state.set("backup7", { last_applied_seq: 5 });

    const result = await syncTarget(hop("backup6", source), hop("backup7", target));

    expect(result.swept).toBe(true);
    expect(target.rows("users").map(r => r.id)).toEqual([1]);
  });
});

describe("runChainSyncTick", () => {
  it("syncs every other hop from the serving hop and isolates per-target failures", async () => {
    const serving = new FakeDb({
      users: [{ id: 7, name: "Cy", createdAt: T1, updatedAt: T1 }],
    });
    serving.seedJournal([
      { table_name: "users", op: "INSERT", pk_json: { id: 7 }, row_json: { id: 7, name: "Cy", createdAt: T1, updatedAt: T1 } },
    ]);
    const ok = new FakeDb();
    const brokenClient: SyncClient = {
      async query() { throw new Error("Your project has exceeded the data transfer quota. Upgrade your plan to increase limits."); },
    };

    const results = await runChainSyncTick(
      [
        hop("backup6", serving),
        hop("backup7", ok),
        { backend: "primary", client: brokenClient },
      ],
      "backup6"
    );

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ backend: "backup7", applied: 1 });
    expect(ok.rows("users")).toHaveLength(1);
  });
});

describe("isPrimaryCaughtUp", () => {
  it("compares the primary cursor against the serving journal head", async () => {
    const serving = new FakeDb();
    serving.journal = [{ seq: 42, table_name: "users", op: "INSERT", pk_json: { id: 1 }, row_json: null }];
    const primary = new FakeDb();

    expect(await isPrimaryCaughtUp(primary.client(), serving.client(), "backup6")).toBe(false);

    primary.state.set("primary", { last_applied_seq: 42, origin_backend: "backup6" });
    expect(await isPrimaryCaughtUp(primary.client(), serving.client(), "backup6")).toBe(true);
  });

  it("is false when the primary cannot answer", async () => {
    const serving = new FakeDb();
    const dead: SyncClient = { async query() { throw new Error("connection refused"); } };
    expect(await isPrimaryCaughtUp(dead, serving.client(), "backup6")).toBe(false);
  });

  it("is false for a cursor advanced against a different serving hop's journal", async () => {
    const serving = new FakeDb();
    serving.journal = [{ seq: 5, table_name: "users", op: "INSERT", pk_json: { id: 1 }, row_json: null }];
    const primary = new FakeDb();
    primary.state.set("primary", { last_applied_seq: 99, origin_backend: "backup9", initialized: true });
    expect(await isPrimaryCaughtUp(primary.client(), serving.client(), "backup6")).toBe(false);
  });

  it("is false when the primary was never initialized, even with an empty journal", async () => {
    const serving = new FakeDb();
    const primary = new FakeDb();
    primary.state.set("primary", { last_applied_seq: 0, origin_backend: "backup6", initialized: false });
    expect(await isPrimaryCaughtUp(primary.client(), serving.client(), "backup6")).toBe(false);
  });
});

describe("syncTarget lag window and sweep edges", () => {
  it("does not replay entries still inside the commit-lag window", async () => {
    const source = new FakeDb({
      users: [{ id: 1, name: "Ada", createdAt: T0, updatedAt: T1 }],
    });
    source.seedJournal([
      { table_name: "users", op: "INSERT", pk_json: { id: 1 }, row_json: { id: 1, name: "Ada", createdAt: T0, updatedAt: T1 } },
    ]);
    // Fresh journal entry: still inside the 5s lag window.
    source.journal[0].changed_at = new Date().toISOString();
    const target = new FakeDb();
    // Pre-initialize the target so this exercises replay, not the sweep.
    target.state.set("backup7", { last_applied_seq: 0, origin_backend: "backup6", initialized: true });

    const result = await syncTarget(hop("backup6", source), hop("backup7", target));
    expect(result.applied).toBe(0);
    expect(result.cursor).toBe(0);
    expect(target.rows("users")).toHaveLength(0);
  });

  it("sweeps a fresh target even when the source journal is empty", async () => {
    const source = new FakeDb({
      users: [{ id: 3, name: "PreTrigger", createdAt: T0, updatedAt: T0 }],
    });
    const target = new FakeDb();

    const result = await syncTarget(hop("backup6", source), hop("backup7", target));
    expect(result.swept).toBe(true);
    expect(target.rows("users").map(r => r.name)).toEqual(["PreTrigger"]);
    expect(target.state.get("backup7")?.initialized).toBe(true);
  });

  it("sweep overwrites a divergent row whose timestamps tie", async () => {
    const source = new FakeDb({
      users: [{ id: 1, name: "SourceWins", createdAt: T0, updatedAt: T1 }],
    });
    source.journal = [{ seq: 900, table_name: "users", op: "UPDATE", pk_json: { id: 1 }, row_json: null }];
    const target = new FakeDb({
      users: [{ id: 1, name: "TargetStale", createdAt: T0, updatedAt: T1 }],
    });
    target.state.set("backup7", { last_applied_seq: 5 });

    await syncTarget(hop("backup6", source), hop("backup7", target));
    expect(target.rows("users")[0].name).toBe("SourceWins");
  });

  it("sweep deletes a target-only row proven deleted by a durable tombstone", async () => {
    const source = new FakeDb({
      users: [{ id: 1, name: "Ada", createdAt: T0, updatedAt: T1 }],
    });
    source.journal = [{ seq: 900, table_name: "users", op: "UPDATE", pk_json: { id: 1 }, row_json: null }];
    source.tombstones = [{ table_name: "users", pk_json: { id: 9 } }];
    const target = new FakeDb({
      users: [
        { id: 1, name: "Ada", createdAt: T0, updatedAt: T1 },
        { id: 9, name: "Deleted", createdAt: T0, updatedAt: T0 },
      ],
    });
    target.state.set("backup7", { last_applied_seq: 5 });

    await syncTarget(hop("backup6", source), hop("backup7", target));
    expect(target.rows("users").map(r => r.id)).toEqual([1]);
  });
});
