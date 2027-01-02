import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import {
  getActiveBackend,
  invalidateChainSyncCapture,
  getDatabaseTimeoutSettings,
  isTransientDatabaseError,
  resolveSsl,
} from "./db/core";
import type { ChainHop } from "./db/chain";
import { configuredChainUrls } from "./db/chain";
import { trackBackgroundWork } from "./backgroundWork";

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
 * heals the serving database. So: try the primary first, then apply the
 * same idempotent migration set to every remaining configured hop (serving
 * standby first). A transient (connection/quota) failure is isolated to
 * that hop and retried automatically after a backoff. A non-transient
 * failure (bad SQL, permission denied) on the primary or serving hop blocks
 * later hops. Idle standby failures are isolated from one another.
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
    if (existsSync(path.join(candidate, "meta", "_journal.json")))
      return candidate;
  }
  return null;
}

type MigrationFile = { sql: string[]; hash: string; folderMillis: number };

const MIGRATION_RETRY_BACKOFF_MS = 5 * 60_000;
type MigrationRunResult = { complete: boolean; retry: boolean };

/** Migrations already checked for this exact URL and migration set. */
const completedMigrationTargets = new Set<string>();
/** Failed targets are retried automatically instead of being dialled per request. */
const migrationRetryAt = new Map<string, number>();
let fatalMigrationBlock:
  | { targetKey: string; fingerprint: string; retryAt: number }
  | undefined;

/** Reads the Drizzle journal exactly as `drizzle-kit migrate` does, so the two
 * agree on which migrations exist and in what order. */
function readMigrationFiles(migrationsFolder: string): MigrationFile[] {
  const journal = JSON.parse(
    readFileSync(path.join(migrationsFolder, "meta", "_journal.json"), "utf8")
  ) as { entries: Array<{ tag: string; when: number }> };
  return journal.entries.map(entry => {
    const query = readFileSync(
      path.join(migrationsFolder, `${entry.tag}.sql`),
      "utf8"
    );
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
  if (active && active.backend !== "primary")
    push(active.backend, active.directUrl);
  for (const hop of chain) push(hop.backend, hop.directUrl);

  return ordered;
}

async function applyMigrations(
  query: MigrationQuery,
  migrations: MigrationFile[],
  onSchemaChanged: () => void
): Promise<void> {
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
    await query("BEGIN");
    try {
      for (const statement of migration.sql) await query(statement);
      await query(
        `INSERT INTO "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ("hash", "created_at") VALUES ($1, $2)`,
        [migration.hash, migration.folderMillis]
      );
      await query("COMMIT");
      onSchemaChanged();
    } catch (error) {
      await query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }
}

// Disk reads, including read failures, share the DDL retry window.
let migrationFilesCache:
  | {
      until: number;
      migrations?: MigrationFile[];
      error?: unknown;
    }
  | undefined;

function cachedMigrationFiles(): MigrationFile[] | undefined {
  if (!migrationFilesCache || Date.now() >= migrationFilesCache.until) {
    migrationFilesCache = { until: Date.now() + MIGRATION_RETRY_BACKOFF_MS };
    try {
      const folder = resolveMigrationsFolder();
      if (folder) migrationFilesCache.migrations = readMigrationFiles(folder);
    } catch (error) {
      migrationFilesCache.error = error;
    }
  }
  if (migrationFilesCache.error) throw migrationFilesCache.error;
  return migrationFilesCache.migrations;
}

const targetReadiness = new Map<string, Promise<boolean>>();
let schemaBootstrap: Promise<boolean> | undefined;
let schemaRetryTimer: ReturnType<typeof setTimeout> | undefined;

function clearSchemaRetryTimer(): void {
  if (schemaRetryTimer) clearTimeout(schemaRetryTimer);
  schemaRetryTimer = undefined;
}

function scheduleSchemaRetry(): void {
  if (schemaRetryTimer) return;
  schemaRetryTimer = setTimeout(() => {
    schemaRetryTimer = undefined;
    void ensureDatabaseSchema();
  }, MIGRATION_RETRY_BACKOFF_MS);
  schemaRetryTimer.unref?.();
}

/**
 * Applies the committed migrations to every configured database hop. A
 * temporarily unavailable hop is retried on a timer in long-running servers
 * and on the next request in serverless runtimes; successful hops are not
 * redialled while that process is running. Concurrent callers share one run.
 */
export function ensureDatabaseSchema(): Promise<boolean> {
  if (!schemaBootstrap) {
    targetReadiness.clear();
    schemaBootstrap = runMigrations()
      .then(result => {
        if (result.complete) clearSchemaRetryTimer();
        else if (result.retry) {
          schemaBootstrap = undefined;
          scheduleSchemaRetry();
        }
        return result.complete;
      })
      .catch(error => {
        console.error(
          "[Database] Automatic migration failed:",
          error instanceof Error ? error.message : error
        );
        schemaBootstrap = undefined;
        scheduleSchemaRetry();
        return false;
      });
  }
  return schemaBootstrap;
}

/** Return early for a ready serving schema; otherwise await fallback attempts. */
export function ensureServingDatabaseSchema(): Promise<boolean> {
  const work = ensureDatabaseSchema();
  trackBackgroundWork(work);
  const active = getActiveBackend();
  const target = migrationTargetUrls(configuredChainUrls(), active).find(
    target => target.backend === active
  );
  const ready = target && targetReadiness.get(target.url);
  // A critical failure must also release waiters for unattempted hops.
  return ready
    ? Promise.race([ready, work.then(() => false)]).then(ready =>
        ready ? true : work
      )
    : work;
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
    await applyMigrations(
      (query, params) => client.query(query, params),
      migrations,
      () => {
        for (const hop of configuredChainUrls()) {
          if (hop.directUrl === databaseUrl)
            invalidateChainSyncCapture(hop.backend);
        }
      }
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function runMigrations(): Promise<MigrationRunResult> {
  if ((process.env.NOVA_AUTO_MIGRATE ?? "").trim().toLowerCase() === "off") {
    console.log(
      "[Database] Automatic migrations disabled (NOVA_AUTO_MIGRATE=off)."
    );
    return { complete: false, retry: false };
  }
  const chain = configuredChainUrls();
  const activeBackend = getActiveBackend();
  const targets = migrationTargetUrls(chain, activeBackend);
  if (targets.length === 0) {
    console.log(
      "[Database] Skipping automatic migrations: no database URL configured."
    );
    return { complete: false, retry: false };
  }
  const migrations = cachedMigrationFiles();
  if (!migrations) {
    console.log(
      "[Database] Skipping automatic migrations: no migration files found."
    );
    return { complete: false, retry: false };
  }
  const readinessResolvers = new Map<string, (ready: boolean) => void>();
  for (const target of targets) {
    targetReadiness.set(
      target.url,
      new Promise(resolve => {
        readinessResolvers.set(target.url, resolve);
      })
    );
  }
  const fingerprint = createHash("sha256")
    .update(
      migrations
        .map(migration => `${migration.folderMillis}:${migration.hash}`)
        .join("\n")
    )
    .digest("hex");
  const targetKey = (url: string) => `${fingerprint}\0${url}`;
  const now = Date.now();

  if (fatalMigrationBlock) {
    const stillConfigured = targets.some(
      target => targetKey(target.url) === fatalMigrationBlock?.targetKey
    );
    if (fatalMigrationBlock.fingerprint !== fingerprint || !stillConfigured) {
      fatalMigrationBlock = undefined;
    } else if (now < fatalMigrationBlock.retryAt) {
      return { complete: false, retry: true };
    }
  }

  const pending: string[] = [];
  const migrated = new Set<string>();
  const migrateTarget = async (
    target: MigrationTarget,
    blockOnNonTransientFailure: boolean
  ): Promise<{ fatal: false } | { fatal: true; error: unknown }> => {
    const key = targetKey(target.url);
    if (completedMigrationTargets.has(key)) return { fatal: false };
    if ((migrationRetryAt.get(key) ?? 0) > Date.now()) {
      pending.push(target.backend);
      return { fatal: false };
    }

    try {
      await applyMigrationsToUrl(target.url, migrations);
      completedMigrationTargets.add(key);
      migrationRetryAt.delete(key);
      migrated.add(target.backend);
      if (fatalMigrationBlock?.targetKey === key)
        fatalMigrationBlock = undefined;
      return { fatal: false };
    } catch (error) {
      migrationRetryAt.set(key, Date.now() + MIGRATION_RETRY_BACKOFF_MS);
      if (!isTransientDatabaseError(error) && blockOnNonTransientFailure) {
        // A schema/permission error on the primary or serving standby is not
        // a failover signal. Do not send the same DDL to later targets.
        fatalMigrationBlock = {
          targetKey: key,
          fingerprint,
          retryAt: migrationRetryAt.get(key)!,
        };
        return { fatal: true, error };
      }
      // Each remaining standby is independent. A failed one must not delay
      // or prevent the other configured hops from catching up.
      pending.push(target.backend);
      return { fatal: false };
    }
  };

  // Keep the primary and active serving hop first, but do not make every
  // unreachable standby add a full connection timeout to startup. Once the
  // critical hops have been tried, attempt the remaining URLs together.
  const attemptTarget = async (target: MigrationTarget, critical: boolean) => {
    const result = await migrateTarget(target, critical);
    readinessResolvers.get(target.url)?.(
      completedMigrationTargets.has(targetKey(target.url))
    );
    return result;
  };
  const critical = (target: MigrationTarget) =>
    target.backend === "primary" || target.backend === activeBackend;
  for (const target of targets.filter(critical)) {
    const result = await attemptTarget(target, true);
    if (result.fatal) throw result.error;
  }
  await Promise.all(
    targets
      .filter(target => !critical(target))
      .map(target => attemptTarget(target, false))
  );

  if (pending.length > 0) {
    console.warn(
      `[Database] Schema migrations remain pending on ${pending.join(", ")}; ` +
        `automatic retry is scheduled in ${MIGRATION_RETRY_BACKOFF_MS / 1000} seconds.`
    );
    return { complete: false, retry: true };
  }

  console.log(
    `[Database] Schema is up to date on all ${targets.length} configured database target(s)` +
      (migrated.size ? ` (${Array.from(migrated).sort().join(", ")}).` : ".")
  );
  return { complete: true, retry: false };
}

/** Clears in-process migration state so tests can exercise each branch. */
export function resetSchemaBootstrapForTests(): void {
  schemaBootstrap = undefined;
  clearSchemaRetryTimer();
  completedMigrationTargets.clear();
  migrationRetryAt.clear();
  fatalMigrationBlock = undefined;
  migrationFilesCache = undefined;
  targetReadiness.clear();
}
