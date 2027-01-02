import {
  existsSync,
  readFileSync,
  readdirSync,
  mkdtempSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const { querySpy, clientConfigSpy, clientStatements } = vi.hoisted(() => ({
  querySpy: vi.fn(async (_statement: string, _params?: unknown[]) => ({
    rows: [] as unknown[],
  })),
  clientConfigSpy: vi.fn(),
  // Every statement tagged with the connection string of the client that
  // issued it, so a test can prove WHICH database received the DDL - not
  // just that some client did. The mock class below records into this.
  clientStatements: [] as Array<{
    connectionString: string;
    statement: string;
  }>,
}));

// The migrator builds its own `pg.Client`; intercept that class so every
// statement it issues is observable (tagged by client) while `connect`/`end`
// stay inert.
vi.mock("pg", () => {
  class Client {
    private readonly connectionString: string;

    constructor(config: unknown) {
      clientConfigSpy(config);
      this.connectionString =
        (config as { connectionString?: string })?.connectionString ?? "";
    }

    query = (statement: string, params?: unknown[]) => {
      clientStatements.push({
        connectionString: this.connectionString,
        statement: String(statement),
      });
      return querySpy(statement, params);
    };
    connect = async () => undefined;
    end = async () => undefined;
  }
  return { default: { Client }, Client };
});

const {
  ensureDatabaseSchema,
  ensureServingDatabaseSchema,
  migrationTargetUrls,
  resetSchemaBootstrapForTests,
  resolveMigrationsFolder,
} = await import("./migrate");

const runtime = vi.hoisted(() => ({ active: "primary", invalidate: vi.fn() }));
vi.mock("./db/core", async importOriginal => ({
  ...(await importOriginal<typeof import("./db/core")>()),
  getActiveBackend: () => runtime.active,
  invalidateChainSyncCapture: runtime.invalidate,
}));

function journalEntryCount(): number {
  const folder = resolveMigrationsFolder();
  if (!folder) return 0;
  return JSON.parse(
    readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")
  ).entries.length;
}

function statements() {
  return querySpy.mock.calls.map(call => String(call[0]));
}

/** Statements issued to clients whose connection string contains `needle`. */
function statementsFor(needle: string) {
  return clientStatements
    .filter(entry => entry.connectionString.includes(needle))
    .map(entry => entry.statement);
}

describe("automatic database schema bootstrap", () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalUnpooledUrl = process.env.DATABASE_URL_UNPOOLED;
  const originalAutoMigrate = process.env.NOVA_AUTO_MIGRATE;
  // Every chain variable the migrator reads. Tests that configure a standby
  // must not leak it into later tests (or into other suites sharing the
  // worker), so each test starts and ends with the whole set cleared.
  const chainEnvKeys = [
    "BACKUP_DATABASE_URL",
    "BACKUP_DATABASE_URL_UNPOOLED",
    "BACKUP2_DATABASE_URL",
    "BACKUP2_DATABASE_URL_UNPOOLED",
    "BACKUP3_DATABASE_URL",
    "BACKUP3_DATABASE_URL_UNPOOLED",
    "BACKUP4_DATABASE_URL",
    "BACKUP4_DATABASE_URL_UNPOOLED",
    "BACKUP5_DATABASE_URL",
    "BACKUP5_DATABASE_URL_UNPOOLED",
    "BACKUP6_DATABASE_URL",
    "BACKUP6_DATABASE_URL_UNPOOLED",
    "BACKUP7_DATABASE_URL",
    "BACKUP7_DATABASE_URL_UNPOOLED",
    "BACKUP8_DATABASE_URL",
    "BACKUP8_DATABASE_URL_UNPOOLED",
    "BACKUP9_DATABASE_URL",
    "BACKUP9_DATABASE_URL_UNPOOLED",
    "BACKUP10_DATABASE_URL",
    "BACKUP10_DATABASE_URL_UNPOOLED",
    "BACKUP11_DATABASE_URL",
    "BACKUP11_DATABASE_URL_UNPOOLED",
    "BACKUP12_DATABASE_URL",
    "BACKUP12_DATABASE_URL_UNPOOLED",
    "BACKUP13_DATABASE_URL",
    "BACKUP13_DATABASE_URL_UNPOOLED",
    "BACKUP14_DATABASE_URL",
    "BACKUP14_DATABASE_URL_UNPOOLED",
    "BACKUP15_DATABASE_URL",
    "BACKUP15_DATABASE_URL_UNPOOLED",
    "BACKUP16_DATABASE_URL",
    "BACKUP16_DATABASE_URL_UNPOOLED",
    "BACKUP17_DATABASE_URL",
    "BACKUP17_DATABASE_URL_UNPOOLED",
    "BACKUP18_DATABASE_URL",
    "BACKUP18_DATABASE_URL_UNPOOLED",
    "BACKUP19_DATABASE_URL",
    "BACKUP19_DATABASE_URL_UNPOOLED",
    "BACKUP20_DATABASE_URL",
    "BACKUP20_DATABASE_URL_UNPOOLED",
  ];
  const originalChainEnv = Object.fromEntries(
    chainEnvKeys.map(key => [key, process.env[key]])
  );

  beforeEach(() => {
    runtime.active = "primary";
    runtime.invalidate.mockClear();
    querySpy.mockClear();
    clientConfigSpy.mockClear();
    clientStatements.length = 0;
    querySpy.mockResolvedValue({ rows: [] });
    resetSchemaBootstrapForTests();
    delete process.env.DATABASE_URL;
    delete process.env.DATABASE_URL_UNPOOLED;
    delete process.env.NOVA_AUTO_MIGRATE;
    for (const key of chainEnvKeys) delete process.env[key];
  });

  afterEach(() => {
    resetSchemaBootstrapForTests();
    vi.useRealTimers();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalUnpooledUrl === undefined)
      delete process.env.DATABASE_URL_UNPOOLED;
    else process.env.DATABASE_URL_UNPOOLED = originalUnpooledUrl;
    if (originalAutoMigrate === undefined) delete process.env.NOVA_AUTO_MIGRATE;
    else process.env.NOVA_AUTO_MIGRATE = originalAutoMigrate;
    for (const key of chainEnvKeys) {
      const value = originalChainEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("finds the committed migration folder from the project root", () => {
    const folder = resolveMigrationsFolder();
    expect(folder).toBeTruthy();
    expect(existsSync(path.join(folder!, "meta", "_journal.json"))).toBe(true);
  });

  it("applies pending migrations when a database URL is configured", async () => {
    process.env.DATABASE_URL = "postgresql://user:password@localhost:5432/nova";
    await expect(ensureDatabaseSchema()).resolves.toBe(true);

    const ran = statements();
    expect(ran).toContain('CREATE SCHEMA IF NOT EXISTS "drizzle"');
    expect(
      ran.some(statement =>
        statement.startsWith(
          'CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations"'
        )
      )
    ).toBe(true);
    // A real DDL statement from the committed journal runs (the old drizzle
    // session threw on exactly these because Neon returns null rows for DDL).
    expect(
      ran.some(statement =>
        /CREATE TABLE (IF NOT EXISTS )?"users"/.test(statement)
      )
    ).toBe(true);
    // Each applied migration is recorded once, so later boots skip it.
    expect(
      ran.filter(statement =>
        statement.startsWith('INSERT INTO "drizzle"."__drizzle_migrations"')
      )
    ).toHaveLength(journalEntryCount());
    expect(clientConfigSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionTimeoutMillis: 10_000,
        statement_timeout: 30_000,
      })
    );
  });

  it("applies migrations to every configured database hop, including all 20 backups", async () => {
    process.env.DATABASE_URL =
      "postgresql://user:password@localhost:5432/nova-primary";
    for (let index = 1; index <= 20; index += 1) {
      process.env[`BACKUP${index === 1 ? "" : index}_DATABASE_URL`] =
        `postgresql://user:password@localhost:5432/nova-backup${index}`;
      process.env[`BACKUP${index === 1 ? "" : index}_DATABASE_URL_UNPOOLED`] =
        `postgresql://user:password@localhost:5432/nova-backup${index}-direct`;
    }

    await expect(ensureDatabaseSchema()).resolves.toBe(true);
    expect(clientConfigSpy).toHaveBeenCalledTimes(21);
    for (let index = 1; index <= 20; index += 1) {
      const targetStatements = statementsFor(`nova-backup${index}-direct`);
      expect(targetStatements.length).toBeGreaterThan(0);
      expect(
        targetStatements.filter(statement =>
          statement.startsWith('INSERT INTO "drizzle"."__drizzle_migrations"')
        )
      ).toHaveLength(journalEntryCount());
    }
  });

  it("uses each database's own migration watermark", async () => {
    process.env.DATABASE_URL =
      "postgresql://user:password@localhost:5432/nova-primary";
    process.env.BACKUP_DATABASE_URL =
      "postgresql://user:password@localhost:5432/nova-backup";
    process.env.BACKUP_DATABASE_URL_UNPOOLED =
      "postgresql://user:password@localhost:5432/nova-backup-direct";
    querySpy.mockImplementation(async (statement: string) => {
      const current = clientStatements[clientStatements.length - 1];
      if (!statement.startsWith("SELECT created_at")) return { rows: [] };
      return {
        rows: current?.connectionString.includes("nova-primary")
          ? [{ created_at: Number.MAX_SAFE_INTEGER }]
          : [{ created_at: 0 }],
      };
    });

    await expect(ensureDatabaseSchema()).resolves.toBe(true);
    expect(
      statementsFor("nova-primary").filter(statement =>
        statement.startsWith('INSERT INTO "drizzle"."__drizzle_migrations"')
      )
    ).toHaveLength(0);
    expect(
      statementsFor("nova-backup-direct").filter(statement =>
        statement.startsWith('INSERT INTO "drizzle"."__drizzle_migrations"')
      )
    ).toHaveLength(journalEntryCount());
  });

  it("keeps the newest migration safe to re-run", () => {
    // A migration that was applied out-of-band (or whose bookkeeping was not
    // recorded) must be able to run again: a bare CREATE TABLE / ADD COLUMN
    // stops the deploy build at "already exists" and leaves the rest of the
    // schema uncreated. New migrations are hand-hardened to match the
    // idempotent style of the earlier ones.
    const folder = resolveMigrationsFolder();
    const journal = JSON.parse(
      readFileSync(path.join(folder!, "meta", "_journal.json"), "utf8")
    ) as {
      entries: Array<{ tag: string }>;
    };
    const newest = journal.entries[journal.entries.length - 1];
    const sql = readFileSync(path.join(folder!, `${newest.tag}.sql`), "utf8");
    const unguarded = sql
      .split("--> statement-breakpoint")
      .map(statement => statement.trim())
      .filter(Boolean)
      .filter(
        statement =>
          /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|CREATE TYPE|ALTER TABLE .* ADD COLUMN|ALTER TABLE .* ADD CONSTRAINT)\b/i.test(
            statement
          ) &&
          !/IF NOT EXISTS|EXCEPTION WHEN duplicate_object|IF to_regclass/i.test(
            statement
          )
      );
    expect(unguarded).toEqual([]);
  });

  it("creates every table declared in the Drizzle schema", () => {
    // The crash this prevents: a table added to drizzle/schema.ts without a
    // committed migration. The runtime bootstrap only replays the migration
    // folder, so a schema-only table is never created and the first query
    // against it fails with `relation ... does not exist` in production. This
    // replays the migration SQL (honoring CREATE / RENAME / DROP) and asserts
    // every declared table ends up live.
    const folder = resolveMigrationsFolder();
    const schema = readFileSync(path.resolve(folder!, "../schema.ts"), "utf8");
    const declared = [...schema.matchAll(/pgTable\(\s*"([a-zA-Z0-9_]+)"/g)].map(
      match => match[1]
    );
    expect(declared.length).toBeGreaterThan(0);

    const journal = JSON.parse(
      readFileSync(path.join(folder!, "meta", "_journal.json"), "utf8")
    ) as {
      entries: Array<{ tag: string }>;
    };
    const live = new Set<string>();
    for (const entry of journal.entries) {
      const sql = readFileSync(path.join(folder!, `${entry.tag}.sql`), "utf8");
      for (const match of sql.matchAll(
        /CREATE TABLE (?:IF NOT EXISTS )?"?(?:public\.)?([a-zA-Z0-9_]+)"?/gi
      ))
        live.add(match[1]);
      for (const match of sql.matchAll(
        /ALTER TABLE "([a-zA-Z0-9_]+)" RENAME TO "([a-zA-Z0-9_]+)"/gi
      )) {
        live.delete(match[1]);
        live.add(match[2]);
      }
      for (const match of sql.matchAll(
        /DROP TABLE (?:IF EXISTS )?"?(?:public\.)?([a-zA-Z0-9_]+)"?/gi
      ))
        live.delete(match[1]);
    }

    const uncreated = declared.filter(table => !live.has(table));
    expect(uncreated).toEqual([]);
  });

  it("creates every column declared in the Drizzle schema", () => {
    // The crash this prevents: a column added to drizzle/schema.ts without a
    // committed migration. The table-level guard above cannot see it, and the
    // first insert/select against the column fails with `column ... does not
    // exist` in production. Replays the migration SQL (CREATE TABLE bodies,
    // ADD/DROP COLUMN, renames, drops) and asserts every declared column ends
    // up live.
    const folder = resolveMigrationsFolder();
    const schema = readFileSync(path.resolve(folder!, "../schema.ts"), "utf8");

    const declared = new Map<string, Set<string>>();
    for (const match of schema.matchAll(
      /pgTable\(\s*"([a-zA-Z0-9_]+)",\s*\{([\s\S]*?)\}\s*(?:,\s*table\s*=>|\))/g
    )) {
      const columns = new Set<string>();
      for (const column of match[2].matchAll(
        /[a-zA-Z_][a-zA-Z0-9_]*\s*\(\s*"([a-zA-Z0-9_]+)"/g
      ))
        columns.add(column[1]);
      declared.set(match[1], columns);
    }
    expect(declared.size).toBeGreaterThan(0);

    const journal = JSON.parse(
      readFileSync(path.join(folder!, "meta", "_journal.json"), "utf8")
    ) as {
      entries: Array<{ tag: string }>;
    };
    const live = new Map<string, Set<string>>();
    for (const entry of journal.entries) {
      const sql = readFileSync(path.join(folder!, `${entry.tag}.sql`), "utf8");
      for (const match of sql.matchAll(
        /CREATE TABLE (?:IF NOT EXISTS )?"([a-zA-Z0-9_]+)"\s*\(([\s\S]*?)\)\s*;/gi
      )) {
        const columns = live.get(match[1]) ?? new Set<string>();
        for (const line of match[2].split("\n")) {
          const column = line
            .trim()
            .replace(/,$/, "")
            .match(/^"([a-zA-Z0-9_]+)"/);
          if (column) columns.add(column[1]);
        }
        live.set(match[1], columns);
      }
      for (const match of sql.matchAll(
        /ALTER TABLE "([a-zA-Z0-9_]+)"\s+ADD COLUMN (?:IF NOT EXISTS )?"([a-zA-Z0-9_]+)"/gi
      )) {
        const columns = live.get(match[1]) ?? new Set<string>();
        columns.add(match[2]);
        live.set(match[1], columns);
      }
      for (const match of sql.matchAll(
        /ALTER TABLE "([a-zA-Z0-9_]+)"\s+DROP COLUMN (?:IF EXISTS )?"([a-zA-Z0-9_]+)"/gi
      )) {
        live.get(match[1])?.delete(match[2]);
      }
      for (const match of sql.matchAll(
        /ALTER TABLE "([a-zA-Z0-9_]+)" RENAME TO "([a-zA-Z0-9_]+)"/gi
      )) {
        const columns = live.get(match[1]);
        if (columns) {
          live.delete(match[1]);
          live.set(match[2], columns);
        }
      }
      for (const match of sql.matchAll(
        /DROP TABLE (?:IF EXISTS )?"([a-zA-Z0-9_]+)"/gi
      ))
        live.delete(match[1]);
    }

    const missing: string[] = [];
    for (const [table, columns] of declared) {
      const liveColumns = live.get(table);
      if (!liveColumns) continue; // the table-level guard above covers this
      for (const column of columns)
        if (!liveColumns.has(column)) missing.push(`${table}.${column}`);
    }
    expect(missing).toEqual([]);
  });

  it("creates every enum declared in the Drizzle schema", () => {
    // The same crash class as the table/column guards: a pgEnum added to
    // drizzle/schema.ts without a committed CREATE TYPE makes every write to
    // a column of that type fail in production.
    const folder = resolveMigrationsFolder();
    const schema = readFileSync(path.resolve(folder!, "../schema.ts"), "utf8");
    const declared = new Set(
      [...schema.matchAll(/pgEnum\(\s*"([a-zA-Z0-9_]+)"/g)].map(
        match => match[1]
      )
    );
    expect(declared.size).toBeGreaterThan(0);

    const journal = JSON.parse(
      readFileSync(path.join(folder!, "meta", "_journal.json"), "utf8")
    ) as {
      entries: Array<{ tag: string }>;
    };
    const live = new Set<string>();
    for (const entry of journal.entries) {
      const sql = readFileSync(path.join(folder!, `${entry.tag}.sql`), "utf8");
      for (const match of sql.matchAll(
        /CREATE TYPE\s+(?:"public"\."([a-zA-Z0-9_]+)"|"([a-zA-Z0-9_]+)")\s+AS ENUM/gi
      )) {
        live.add(match[1] ?? match[2]);
      }
    }
    expect([...declared].filter(enumName => !live.has(enumName))).toEqual([]);
  });

  it("keeps the journal, its migration files, and the schema in lockstep", () => {
    // A journal entry whose .sql file is missing (or a stray .sql not in the
    // journal) means the bootstrap would silently skip that migration's
    // statements on a fresh database.
    const folder = resolveMigrationsFolder();
    const journal = JSON.parse(
      readFileSync(path.join(folder!, "meta", "_journal.json"), "utf8")
    ) as {
      entries: Array<{ tag: string }>;
    };
    const tags = new Set(journal.entries.map(entry => entry.tag));
    const files = readdirSync(folder!)
      .filter(file => file.endsWith(".sql"))
      .map(file => file.replace(/\.sql$/, ""));

    expect(files.filter(file => !tags.has(file))).toEqual([]);
    expect(
      journal.entries
        .filter(entry => !files.includes(entry.tag))
        .map(entry => entry.tag)
    ).toEqual([]);

    // The journal's `when` stamps must ascend, or the runner's
    // last-applied watermark could skip a migration that was never applied.
    const whens = journal.entries.map(entry => Number(entry.when));
    expect([...whens].sort((a, b) => a - b)).toEqual(whens);
  });

  it("skips migrations already recorded by a prior run", async () => {
    process.env.DATABASE_URL = "postgresql://user:password@localhost:5432/nova";
    querySpy.mockImplementation(async (statement: string) => ({
      rows: statement.startsWith("SELECT created_at")
        ? [{ created_at: Number.MAX_SAFE_INTEGER }]
        : [],
    }));
    await expect(ensureDatabaseSchema()).resolves.toBe(true);
    expect(
      statements().filter(statement => statement.startsWith("INSERT INTO"))
    ).toHaveLength(0);
  });

  it("skips cleanly when no database URL is configured", async () => {
    await expect(ensureDatabaseSchema()).resolves.toBe(false);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it("honors the automatic-migration kill switch", async () => {
    process.env.DATABASE_URL = "postgresql://user:password@localhost:5432/nova";
    process.env.NOVA_AUTO_MIGRATE = "off";
    await expect(ensureDatabaseSchema()).resolves.toBe(false);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it("runs at most once per process even when called repeatedly", async () => {
    process.env.DATABASE_URL = "postgresql://user:password@localhost:5432/nova";
    const first = ensureDatabaseSchema();
    const second = ensureDatabaseSchema();
    expect(first).toBe(second);
    await first;
    expect(
      statements().filter(statement => statement.startsWith("CREATE SCHEMA"))
    ).toHaveLength(1);
  });

  it("never rejects when a migration fails", async () => {
    process.env.DATABASE_URL = "postgresql://user:password@localhost:5432/nova";
    querySpy.mockRejectedValueOnce(new Error("database unreachable"));
    await expect(ensureDatabaseSchema()).resolves.toBe(false);
  });

  it("orders migration targets primary-first, then the serving standby, then the rest of the chain", () => {
    const chain = [
      {
        backend: "primary" as const,
        url: "pool-primary",
        directUrl: "direct-primary",
      },
      {
        backend: "backup" as const,
        url: "pool-backup",
        directUrl: "direct-backup",
      },
      {
        backend: "backup6" as const,
        url: "pool-backup6",
        directUrl: "direct-backup6",
      },
      {
        backend: "backup7" as const,
        url: "pool-backup7",
        directUrl: "direct-backup7",
      },
    ];
    const env = {
      DATABASE_URL: "pool-primary",
      DATABASE_URL_UNPOOLED: "direct-primary",
    } as NodeJS.ProcessEnv;

    // The pool is serving from backup6: it must be migrated right after
    // the (unreachable) primary, ahead of the untouched hops.
    expect(migrationTargetUrls(chain, "backup6", env)).toEqual([
      { backend: "primary", url: "direct-primary" },
      { backend: "backup6", url: "direct-backup6" },
      { backend: "backup", url: "direct-backup" },
      { backend: "backup7", url: "direct-backup7" },
    ]);
    // Healthy primary: chain order, de-duplicated.
    expect(migrationTargetUrls(chain, "primary", env)).toEqual([
      { backend: "primary", url: "direct-primary" },
      { backend: "backup", url: "direct-backup" },
      { backend: "backup6", url: "direct-backup6" },
      { backend: "backup7", url: "direct-backup7" },
    ]);
    // No chain configured at all: just the primary URL.
    expect(migrationTargetUrls([], "primary", env)).toEqual([
      { backend: "primary", url: "direct-primary" },
    ]);
    expect(migrationTargetUrls([], "primary", {} as NodeJS.ProcessEnv)).toEqual(
      []
    );
  });

  it("migrates every reachable hop and automatically catches up the primary after recovery", async () => {
    vi.useFakeTimers();
    process.env.DATABASE_URL =
      "postgresql://user:password@localhost:5432/nova-primary";
    process.env.BACKUP_DATABASE_URL =
      "postgresql://user:password@localhost:5432/nova-backup";
    process.env.BACKUP_DATABASE_URL_UNPOOLED =
      "postgresql://user:password@localhost:5432/nova-backup-direct";
    process.env.BACKUP2_DATABASE_URL =
      "postgresql://user:password@localhost:5432/nova-backup2";
    process.env.BACKUP2_DATABASE_URL_UNPOOLED =
      "postgresql://user:password@localhost:5432/nova-backup2-direct";

    const quotaError = new Error(
      "Your account or project has exceeded the quota. Upgrade your plan to increase limits."
    );
    let primaryUnavailable = true;
    querySpy.mockImplementation(async (statement: string) => ({
      rows: statement.startsWith("SELECT created_at")
        ? [{ created_at: 0 }]
        : [],
    }));
    const innerQuery = querySpy.getMockImplementation();
    querySpy.mockImplementation(
      async (statement: string, params?: unknown[]) => {
        const current = clientStatements[clientStatements.length - 1];
        if (
          primaryUnavailable &&
          current?.connectionString.includes("nova-primary")
        ) {
          throw quotaError;
        }
        return innerQuery ? innerQuery(statement, params) : { rows: [] };
      }
    );

    // Backups are caught up, but the full configured chain is not complete
    // until the primary is reachable again.
    await expect(ensureDatabaseSchema()).resolves.toBe(false);
    const backupInsertCounts = [
      "nova-backup-direct",
      "nova-backup2-direct",
    ].map(
      backup =>
        statementsFor(backup).filter(statement =>
          statement.startsWith('INSERT INTO "drizzle"."__drizzle_migrations"')
        ).length
    );
    expect(backupInsertCounts).toEqual([
      journalEntryCount(),
      journalEntryCount(),
    ]);

    primaryUnavailable = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(
      statementsFor("nova-primary").filter(statement =>
        statement.startsWith('INSERT INTO "drizzle"."__drizzle_migrations"')
      )
    ).toHaveLength(journalEntryCount());
    const countAfterTimer = clientStatements.length;
    await expect(ensureDatabaseSchema()).resolves.toBe(true);
    expect(clientStatements).toHaveLength(countAfterTimer);
    expect(
      ["nova-backup-direct", "nova-backup2-direct"].map(
        backup =>
          statementsFor(backup).filter(statement =>
            statement.startsWith('INSERT INTO "drizzle"."__drizzle_migrations"')
          ).length
      )
    ).toEqual(backupInsertCounts);
  });

  it("does not spray migrations at standbys after a non-transient primary failure", async () => {
    process.env.DATABASE_URL =
      "postgresql://user:password@localhost:5432/nova-primary";
    process.env.BACKUP_DATABASE_URL =
      "postgresql://user:password@localhost:5432/nova-backup";
    const permissionError = Object.assign(
      new Error("permission denied for schema drizzle"),
      {
        code: "42501",
      }
    );
    querySpy.mockRejectedValue(permissionError);

    await expect(ensureDatabaseSchema()).resolves.toBe(false);
    const attemptsAfterFailure = clientStatements.length;
    await expect(ensureDatabaseSchema()).resolves.toBe(false);
    // The standby is not dialled even on subsequent requests while the
    // non-transient primary failure is being retried.
    expect(clientStatements.length).toBe(attemptsAfterFailure);
    expect(statementsFor("nova-backup")).toEqual([]);
    const clients = clientConfigSpy.mock.calls.map(
      call => (call[0] as { connectionString?: string })?.connectionString ?? ""
    );
    expect(clients.some(url => url.includes("nova-backup"))).toBe(false);
  });

  it("automatically retries a transiently unavailable target after the backoff", async () => {
    vi.useFakeTimers();
    process.env.DATABASE_URL = "postgresql://user:password@localhost:5432/nova";
    const connectionError = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    querySpy.mockRejectedValueOnce(connectionError);

    await expect(ensureDatabaseSchema()).resolves.toBe(false);
    const firstAttemptCount = clientStatements.length;
    await expect(ensureDatabaseSchema()).resolves.toBe(false);
    expect(clientStatements.length).toBe(firstAttemptCount);

    // The process-level timer retries without a new user request.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(clientStatements.length).toBeGreaterThan(firstAttemptCount);
    expect(statements()).toContain("COMMIT");
    const countAfterTimer = clientStatements.length;
    await expect(ensureDatabaseSchema()).resolves.toBe(true);
    expect(clientStatements).toHaveLength(countAfterTimer);
  });

  it("isolates permission errors on idle standbys and tries later hops", async () => {
    process.env.DATABASE_URL = "postgres://localhost/primary";
    process.env.BACKUP_DATABASE_URL = "postgres://localhost/backup";
    process.env.BACKUP2_DATABASE_URL = "postgres://localhost/backup2";
    querySpy.mockImplementation(async () => {
      if (clientStatements.at(-1)?.connectionString.endsWith("/backup")) {
        throw Object.assign(new Error("permission denied"), { code: "42501" });
      }
      return { rows: [] };
    });
    await expect(ensureServingDatabaseSchema()).resolves.toBe(true);
    await expect(ensureDatabaseSchema()).resolves.toBe(false);
    expect(statementsFor("/backup2")).toContain("COMMIT");
  });

  it("waits for fallback migrations when the initial serving primary is quota-unavailable", async () => {
    process.env.DATABASE_URL = "postgres://localhost/primary";
    process.env.BACKUP_DATABASE_URL = "postgres://localhost/backup";
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    querySpy.mockImplementation(async () => {
      if (clientStatements.at(-1)?.connectionString.endsWith("/primary")) {
        throw new Error(
          "Your account or project has exceeded the quota. Upgrade your plan to increase limits."
        );
      }
      await blocked;
      return { rows: [] };
    });
    let settled = false;
    const serving = ensureServingDatabaseSchema().then(ready => {
      settled = true;
      return ready;
    });
    const work = ensureDatabaseSchema();
    try {
      // Drain the primary failure and start the delayed backup attempt.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(statementsFor("/backup")).toContain(
        'CREATE SCHEMA IF NOT EXISTS "drizzle"'
      );
      expect(statementsFor("/backup")).not.toContain("COMMIT");
      expect(settled).toBe(false);
      release();
      await expect(serving).resolves.toBe(false);
      expect(statementsFor("/backup")).toContain("COMMIT");
    } finally {
      release();
      await work;
      await serving;
    }
  });

  it("releases serving waiters for an unattempted standby after a fatal primary failure", async () => {
    runtime.active = "backup";
    process.env.DATABASE_URL = "postgres://localhost/primary";
    process.env.BACKUP_DATABASE_URL = "postgres://localhost/backup";
    querySpy.mockRejectedValue(
      Object.assign(new Error("permission denied"), { code: "42501" })
    );

    await expect(ensureServingDatabaseSchema()).resolves.toBe(false);
    await expect(ensureServingDatabaseSchema()).resolves.toBe(false);
    expect(statementsFor("/backup")).toEqual([]);
  });

  it("blocks later hops on a permission error on the active standby", async () => {
    runtime.active = "backup";
    process.env.DATABASE_URL = "postgres://localhost/primary";
    process.env.BACKUP_DATABASE_URL = "postgres://localhost/backup";
    process.env.BACKUP2_DATABASE_URL = "postgres://localhost/backup2";
    querySpy.mockImplementation(async () => {
      if (clientStatements.at(-1)?.connectionString.endsWith("/backup")) {
        throw Object.assign(new Error("permission denied"), { code: "42501" });
      }
      return { rows: [] };
    });
    await expect(ensureServingDatabaseSchema()).resolves.toBe(false);
    await expect(ensureDatabaseSchema()).resolves.toBe(false);
    expect(statementsFor("/backup2")).toEqual([]);
  });

  it.each(["primary", "backup"])(
    "serves from %s while retaining slow idle work for each invocation",
    async active => {
      runtime.active = active;
      process.env.DATABASE_URL = "postgres://localhost/primary";
      process.env.BACKUP_DATABASE_URL = "postgres://localhost/backup";
      process.env.BACKUP2_DATABASE_URL = "postgres://localhost/backup2";
      let release!: () => void;
      const blocked = new Promise<void>(resolve => {
        release = resolve;
      });
      querySpy.mockImplementation(async () => {
        if (clientStatements.at(-1)?.connectionString.endsWith("/backup2"))
          await blocked;
        return { rows: [] };
      });
      const waitUntil = vi.fn();
      const symbol = Symbol.for("@vercel/request-context");
      const previous = Reflect.get(globalThis, symbol);
      Reflect.set(globalThis, symbol, { get: () => ({ waitUntil }) });
      try {
        await expect(ensureServingDatabaseSchema()).resolves.toBe(true);
        let complete = false;
        const work = ensureDatabaseSchema().then(() => {
          complete = true;
        });
        await expect(ensureServingDatabaseSchema()).resolves.toBe(true);
        expect(complete).toBe(false);
        expect(waitUntil).toHaveBeenCalledTimes(2);
        expect(waitUntil.mock.calls[0][0]).toBe(waitUntil.mock.calls[1][0]);
        release();
        await work;
        expect(statementsFor("/backup2")).toContain("COMMIT");
      } finally {
        release();
        if (previous === undefined) Reflect.deleteProperty(globalThis, symbol);
        else Reflect.set(globalThis, symbol, previous);
        await ensureDatabaseSchema();
      }
    }
  );

  it.each([false, true])(
    "rolls back SQL and journal together, then retries (journal failure: %s)",
    async journalFailure => {
      vi.useFakeTimers();
      const folder = mkdtempSync(path.join(tmpdir(), "nova-migration-"));
      mkdirSync(path.join(folder, "meta"));
      writeFileSync(
        path.join(folder, "meta/_journal.json"),
        JSON.stringify({
          entries: [
            { tag: "one", when: 1 },
            { tag: "two", when: 2 },
          ],
        })
      );
      writeFileSync(
        path.join(folder, "one.sql"),
        "first; --> statement-breakpoint second;"
      );
      writeFileSync(path.join(folder, "two.sql"), "third;");
      vi.stubEnv("NOVA_MIGRATIONS_DIR", folder);
      process.env.DATABASE_URL = "postgres://localhost/primary";
      const committed: string[] = [];
      let staged: string[] = [];
      let fail = true;
      querySpy.mockImplementation(async statement => {
        if (statement === "BEGIN") staged = [];
        if (statement === "ROLLBACK") staged = [];
        if (statement === "COMMIT") committed.push(...staged);
        if (
          ["first;", "second;", "third;"].includes(statement) ||
          statement.startsWith("INSERT INTO")
        ) {
          if (
            fail &&
            (journalFailure
              ? statement.startsWith("INSERT INTO")
              : statement === "second;")
          ) {
            fail = false;
            throw Object.assign(new Error("connection lost"), {
              code: "ECONNRESET",
            });
          }
          staged.push(statement);
        }
        return { rows: [] };
      });
      try {
        await expect(ensureDatabaseSchema()).resolves.toBe(false);
        expect(committed).toEqual([]);
        expect(statements()).toContain("ROLLBACK");
        expect(runtime.invalidate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(
          committed.filter(sql => sql.startsWith("INSERT INTO"))
        ).toHaveLength(2);
        expect(committed.filter(sql => !sql.startsWith("INSERT INTO"))).toEqual(
          ["first;", "second;", "third;"]
        );
        expect(statements().filter(sql => sql === "COMMIT")).toHaveLength(2);
        expect(runtime.invalidate).toHaveBeenCalledTimes(2);
        expect(runtime.invalidate).toHaveBeenCalledWith("primary");
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it("backs off filesystem reads on repeated requests during a database outage", async () => {
    vi.useFakeTimers();
    process.env.DATABASE_URL = "postgres://localhost/primary";
    const read = vi.mocked(readFileSync);
    read.mockClear();
    querySpy.mockRejectedValue(
      Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" })
    );
    try {
      await ensureDatabaseSchema();
      const reads = read.mock.calls.length;
      expect(reads).toBeGreaterThan(0);
      await ensureDatabaseSchema();
      await ensureDatabaseSchema();
      expect(read.mock.calls).toHaveLength(reads);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(read.mock.calls.length).toBeGreaterThan(reads);
    } finally {
      read.mockClear();
    }
  });

  it("backs off malformed migration files and retries disk reads on the timer", async () => {
    vi.useFakeTimers();
    const folder = mkdtempSync(path.join(tmpdir(), "nova-bad-migration-"));
    mkdirSync(path.join(folder, "meta"));
    writeFileSync(path.join(folder, "meta/_journal.json"), "{");
    vi.stubEnv("NOVA_MIGRATIONS_DIR", folder);
    process.env.DATABASE_URL = "postgres://localhost/primary";
    const read = vi.mocked(readFileSync);
    read.mockClear();
    try {
      await expect(ensureDatabaseSchema()).resolves.toBe(false);
      expect(read).toHaveBeenCalledOnce();
      writeFileSync(
        path.join(folder, "meta/_journal.json"),
        JSON.stringify({ entries: [] })
      );
      await expect(ensureDatabaseSchema()).resolves.toBe(false);
      expect(read).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(read).toHaveBeenCalledTimes(2);
      expect(statements()).toContain('CREATE SCHEMA IF NOT EXISTS "drizzle"');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("invalidates capture for committed schema changes even if a later migration fails", async () => {
    process.env.DATABASE_URL = "postgres://localhost/primary";
    let committed = false;
    querySpy.mockImplementation(async statement => {
      if (statement === "BEGIN" && committed) {
        throw Object.assign(new Error("connection lost"), {
          code: "ECONNRESET",
        });
      }
      if (statement === "COMMIT") committed = true;
      return { rows: [] };
    });
    await expect(ensureDatabaseSchema()).resolves.toBe(false);
    expect(runtime.invalidate).toHaveBeenCalledTimes(1);
    expect(runtime.invalidate).toHaveBeenCalledWith("primary");
    expect(statements().filter(sql => sql === "COMMIT")).toHaveLength(1);
  });
});
