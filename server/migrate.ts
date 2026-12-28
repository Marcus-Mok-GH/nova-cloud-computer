import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import {
  getActiveBackend,
  getDatabaseTimeoutSettings,
  isTransientDatabaseError,
  resolveSsl,
} from "./db/core";
import type { ChainHop } from "./db/chain";
import { configuredChainUrls } from "./db/chain";

/**
 * Automatic schema bootstrap.
 *
 * Production (Vercel) applies migrations during the deploy build, so every
 * table normally exists before a function ever runs. The long-running server
 * (`pnpm start`), the local dev server, and the Vercel function itself also run
 * the pending migrations here, so a skipped or failed build-time migration can
 * never leave a first request hitting a missing table. Every path is
 * idempotent: applied migrations are recorded in `drizzle.__drizzle_migrations`
 * exactly as `drizzle-kit migrate` records them, and only pending ones run.
 *
 * The SQL runs over a dedicated `pg.Client` (the same driver and TLS rules as
 * the application pool) instead of `drizzle-orm/neon-http/migrator`, which
 * maps every result with `rows.map(...)` and throws on DDL statements that
 * return no rows.
 *
 * Failover awareness: when the primary is quota-exhausted or otherwise
 * unreachable and a standby is serving traffic, migrations must land on
 * that standby. Standbys are provisioned from a snapshot (or restored
 * data) and routinely lag the newest migrations - e.g. `backup6` created
 * after the primary died, restored from an older backup, is missing the
 * columns migrations 0078/0079 added, so every Drizzle select that names
 * them fails with `42703` while a bare `select 1` health probe still
 * passes. Migrating only the primary in that state just logs
 * "[Database] Automatic migration failed" on every request and never
 * heals the serving database. So: try the primary first; on a transient
 * (connection/quota) failure, apply the same idempotent migration set to
 * the currently active standby (and, if it is also unreachable, walk the
 * remaining configured hops in failover order). A non-transient failure
 * (bad SQL, permission denied) is never masked by trying another hop.
 */

const MIGRATIONS_SCHEMA = "drizzle";
const MIGRATIONS_TABLE = "__drizzle_migrations";

/** The migration folder sitting beside the CommonJS server bundle. `__dirname`
 * only exists in a CommonJS build (the Vercel function / `dist/server/app.cjs`);
 * the ESM build falls back to the cwd candidates. */
function bundledMigrationsFolder(): string | undefined {
  if (typeof __dirname === "undefined") return undefined;
  return path.join(__dirname, "drizzle");
}

/** Candidate locations of the committed Drizzle migration folder across the
 * dev checkout, the standalone server bundle, and a self-hosted deployment. */
function migrationFolderCandidates(): string[] {
  return [
    process.env.NOVA_MIGRATIONS_DIR,
    bundledMigrationsFolder(),
    path.resolve(process.cwd(), "drizzle/neon"),
    path.resolve(process.cwd(), "dist/server/drizzle"),
    path.resolve(process.cwd(), "dist/drizzle"),
  ].filter((value): value is string => Boolean(value));
}

/** The first candidate that actually holds a Drizzle journal, or null. */
export function resolveMigrationsFolder(): string | null {
  for (const candidate of migrationFolderCandidates()) {
    if (existsSync(path.join(candidate, "meta", "_journal.json"))) return candidate;
  }
  return null;
}

type MigrationFile = { sql: string[]; hash: string; folderMillis: number };

/** Reads the Drizzle journal exactly as `drizzle-kit migrate` does, so the two
 * agree on which migrations exist and in what order. */
function readMigrationFiles(migrationsFolder: string): MigrationFile[] {
  const journal = JSON.parse(
    readFileSync(path.join(migrationsFolder, "meta", "_journal.json"), "utf8")
  ) as { entries: Array<{ tag: string; when: number }> };
  return journal.entries.map(entry => {
    const query = readFileSync(path.join(migrationsFolder, `${entry.tag}.sql`), "utf8");
    return {
      sql: query
        .split("--> statement-breakpoint")
        .map(statement => statement.trim())
        .filter(Boolean),
      hash: createHash("sha256").update(query).digest("hex"),
      folderMillis: entry.when,
    };
  });
}

/** The subset of the pooled query function the migrator needs. */
type MigrationQuery = (
  query: string,
  params?: unknown[]
) => Promise<pg.QueryResult<Record<string, unknown>>>;

/**
 * The ordered, de-duplicated list of migration targets (direct,
 * DDL-capable URLs, each tagged with its hop name for logging), best
 * first: the primary, then the standby the failover pool is currently
 * routing to, then every remaining configured hop in chain order. Pure
 * and injectable so the ordering policy is unit-testable without a
 * database.
 */
export type MigrationTarget = { backend: string; url: string };

export function migrationTargetUrls(
  chain: ChainHop[],
  activeBackend: string,
  env: NodeJS.ProcessEnv = process.env
): MigrationTarget[] {
  const primaryUrl =
    env.DATABASE_URL_UNPOOLED?.trim() || env.DATABASE_URL?.trim() || undefined;
  const ordered: MigrationTarget[] = [];
  const seen = new Set<string>();
  const push = (backend: string, url: string | undefined) => {
    const trimmed = url?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push({ backend, url: trimmed });
  };

  push("primary", primaryUrl);
  // The serving standby next: it is the database the app is actually
  // reading and writing right now, so it is the one that must not lag.
  const active = chain.find(hop => hop.backend === activeBackend);
  if (active && active.backend !== "primary") push(active.backend, active.directUrl);
  for (const hop of chain) push(hop.backend, hop.directUrl);

  return ordered;
}

async function applyMigrations(query: MigrationQuery, migrations: MigrationFile[]): Promise<void> {
  await query(`CREATE SCHEMA IF NOT EXISTS "${MIGRATIONS_SCHEMA}"`);
  await query(
    `CREATE TABLE IF NOT EXISTS "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" (` +
      `id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`
  );
  const applied = await query(
    `SELECT created_at FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ` +
      `ORDER BY created_at DESC LIMIT 1`
  );
  const lastApplied = applied.rows[0] as
    | { created_at: string | number }
    | undefined;
  const lastAppliedMillis = lastApplied
    ? Number(lastApplied.created_at)
    : undefined;
  for (const migration of migrations) {
    if (
      lastAppliedMillis !== undefined &&
      Number.isFinite(lastAppliedMillis) &&
      lastAppliedMillis >= migration.folderMillis
    ) {
      continue;
    }
    for (const statement of migration.sql) await query(statement);
    await query(
      `INSERT INTO "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ("hash", "created_at") VALUES ($1, $2)`,
      [migration.hash, migration.folderMillis]
    );
  }
}

let schemaBootstrap: Promise<boolean> | undefined;

/** Runs once per process on success. Every failure is logged and swallowed: a
 * transient database outage must not stop the server from starting, and the
 * deploy build remains the authoritative migration path. A *failed* attempt is
 * deliberately not cached - a warm serverless instance that hit a momentary
 * outage would otherwise keep serving requests against a missing schema until
 * it recycled, so the next request retries instead. Concurrent callers still
 * share one in-flight run. */
export function ensureDatabaseSchema(): Promise<boolean> {
  if (!schemaBootstrap) {
    schemaBootstrap = runMigrations().catch(error => {
      console.error(
        "[Database] Automatic migration failed:",
        error instanceof Error ? error.message : error
      );
      schemaBootstrap = undefined;
      return false;
    });
  }
  return schemaBootstrap;
}

async function applyMigrationsToUrl(
  databaseUrl: string,
  migrations: MigrationFile[]
): Promise<void> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    ssl: resolveSsl(databaseUrl),
    ...getDatabaseTimeoutSettings(),
  });
  try {
    await client.connect();
    await applyMigrations((query, params) => client.query(query, params), migrations);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function runMigrations(): Promise<boolean> {
  if ((process.env.NOVA_AUTO_MIGRATE ?? "").trim().toLowerCase() === "off") {
    console.log("[Database] Automatic migrations disabled (NOVA_AUTO_MIGRATE=off).");
    return false;
  }
  const chain = configuredChainUrls();
  const targets = migrationTargetUrls(chain, getActiveBackend());
  if (targets.length === 0) {
    console.log("[Database] Skipping automatic migrations: no database URL configured.");
    return false;
  }
  const migrationsFolder = resolveMigrationsFolder();
  if (!migrationsFolder) {
    console.log("[Database] Skipping automatic migrations: no migration files found.");
    return false;
  }
  const migrations = readMigrationFiles(migrationsFolder);

  let lastError: unknown;
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    try {
      await applyMigrationsToUrl(target.url, migrations);
      if (index > 0) {
        console.log(
          `[Database] Primary unreachable for migrations; applied schema to ${target.backend} instead.`
        );
      } else {
        console.log("[Database] Schema is up to date.");
      }
      return true;
    } catch (error) {
      lastError = error;
      // Only connection / quota failures (the primary is down) fall
      // through to the next hop. Any other error - bad SQL, permission
      // denied - is a real defect: stop and surface it instead of
      // spraying the same broken DDL at every database.
      if (!isTransientDatabaseError(error)) throw error;
    }
  }
  // Every configured hop is transiently unreachable: preserve the
  // historical behaviour (log once via the caller, retry next request).
  throw lastError ?? new Error("No database hop is configured.");
}

/** Clears the once-per-process cache so tests can exercise each branch. */
export function resetSchemaBootstrapForTests(): void {
  schemaBootstrap = undefined;
}
