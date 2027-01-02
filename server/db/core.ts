import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { trackBackgroundWork } from "../backgroundWork";
import { configuredChainUrls, configuredStandbyUrls } from "./chain";
import { FailoverPool, failoverCooldownMsFromEnv, isTransientDatabaseError, type FailoverBackend, type FailoverBackendState } from "./failover";
import { ensureReconciliationState, reconcileDatabases, verifyReconciliation } from "./reconciliation";
import {
  chainSyncEnabled,
  chainSyncIntervalMsFromEnv,
  ensureChainSyncSchemas,
  getChainSyncStatus,
  isPrimaryCaughtUp,
  pruneServingJournal,
  recordServingEpoch,
  runChainSyncTick,
  type ChainSyncHop,
  type ChainSyncStatus,
  type SyncTransactionalClient,
} from "./chainSync";

export { isTransientDatabaseError };

/**
 * The workspace database connection layer.
 *
 * Every query runs through one shared `pg.Pool` instead of a stateless HTTP
 * driver. Connections are reused across requests, a transaction pins one
 * backend for its whole lifetime, and a connection that dies is replaced by
 * the pool instead of failing the request that happened to be in flight.
 *
 * Two details matter for reliability and are easy to get wrong:
 *  - an idle client that emits `error` (server restart, network blip, pooler
 *    eviction) crashes Node unless a listener is attached. The pool-level
 *    handler below swallows and logs it so the process survives.
 *  - application traffic prefers `DATABASE_URL`, which is the managed pooler
 *    URL in this deployment. The migration runner separately prefers
 *    `DATABASE_URL_UNPOOLED` because DDL needs a direct session.
 */

export type Database = NodePgDatabase<Record<string, never>>;

const DEFAULT_POOL_MAX = 5;
const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

let _db: Database | null = null;
let _pool: pg.Pool | null = null;
let _reconciliationRun: Promise<void> | null = null;
let _reconciliationReady = false;

/**
 * Neon (and most managed Postgres) require TLS for remote hosts but accept
 * plaintext on loopback. Honour an explicit `sslmode` first, then fall back to
 * "TLS unless the host is local" so a connection string without `sslmode`
 * still connects securely instead of failing the handshake.
 */
export function resolveSsl(connectionString: string): pg.PoolConfig["ssl"] {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return { rejectUnauthorized: true };
  }
  const mode = url.searchParams.get("sslmode");
  if (mode === "disable") return false;
  if (mode) return { rejectUnauthorized: true };
  const host = url.hostname;
  const isLocal =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal");
  return isLocal ? false : { rejectUnauthorized: true };
}

function readPositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getDatabaseTimeoutSettings(): Pick<
  pg.PoolConfig,
  "connectionTimeoutMillis" | "statement_timeout"
> {
  return {
    connectionTimeoutMillis: readPositiveInt(
      process.env.NOVA_DB_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECTION_TIMEOUT_MS
    ),
    statement_timeout: readPositiveInt(
      process.env.NOVA_DB_STATEMENT_TIMEOUT_MS,
      DEFAULT_STATEMENT_TIMEOUT_MS
    ),
  };
}

function buildPoolConfig(connectionString: string): pg.PoolConfig {
  return {
    connectionString,
    ssl: resolveSsl(connectionString),
    max: readPositiveInt(process.env.NOVA_DB_POOL_MAX, DEFAULT_POOL_MAX),
    idleTimeoutMillis: readPositiveInt(
      process.env.NOVA_DB_IDLE_TIMEOUT_MS,
      DEFAULT_IDLE_TIMEOUT_MS
    ),
    // Bounds a runaway query instead of letting it hold a pooled connection
    // until the request times out somewhere further up the stack.
    ...getDatabaseTimeoutSettings(),
    keepAlive: true,
    application_name: "nova-cloud-computer",
    // Serverless instances should not pin the event loop open once work drains.
    allowExitOnIdle: Boolean(process.env.VERCEL),
  };
}

function createPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool(buildPoolConfig(connectionString));
  pool.on("error", error => {
    // Idle-client failures are expected in any long-lived pool. Log and move
    // on; the pool discards the broken client and dials a fresh one.
    console.warn(
      "[Database] Pooled connection error:",
      error instanceof Error ? error.message : error
    );
  });
  return pool;
}

export function resolveDirectUrls(): { primary: string | null; backup: string | null } {
  const [primary, backup] = configuredChainUrls();
  return { primary: primary?.directUrl ?? null, backup: backup?.directUrl ?? null };
}

export function reconciliationEnabled(): boolean {
  // Chain sync supersedes the legacy two-way reconciler for data movement:
  // running both would let the reconciler write rows the journal has not
  // seen (and vice versa). When chain sync is on (the default), the
  // reconciler stays off even if NOVA_DB_RECONCILE=on was left in the
  // environment; set NOVA_DB_CHAIN_SYNC=off to fall back to it.
  if (chainSyncEnabled()) return false;
  return (process.env.NOVA_DB_RECONCILE ?? "").trim().toLowerCase() === "on";
}

// ---------------------------------------------------------------------------
// Chain-wide runtime sync worker.
//
// The serving database (whichever hop the pool routes to) is the source of
// truth; this worker replays its change journal to every other reachable
// hop so all fallbacks always hold a serving-capable copy. It runs on an
// interval in the long-running server and opportunistically (throttled)
// from request traffic on serverless instances, where no process lives
// long enough for a pure timer loop. The failback gate below keeps the
// pool on the standby until the primary has caught up, which is what
// makes the monthly cycle safe: last month's serving database syncs
// everyone, then the primary resumes.
// ---------------------------------------------------------------------------

let _chainSyncTimer: ReturnType<typeof setInterval> | null = null;
let _chainSyncInitialTimer: ReturnType<typeof setTimeout> | null = null;
let _chainSyncRun: Promise<void> | null = null;
/** Backends whose journal schema is installed in this process (per-hop: a
 * hop that was down at first tick must still get its schema later). */
const _chainSyncSchemaReadyFor = new Set<string>();
const _chainSyncSchemaGeneration = new Map<string, number>();

/** A committed migration can add tables after capture was installed. */
export function invalidateChainSyncCapture(backend: string): void {
  _chainSyncSchemaReadyFor.delete(backend);
  _chainSyncSchemaGeneration.set(backend, (_chainSyncSchemaGeneration.get(backend) ?? 0) + 1);
}
let _chainSyncEpochBackend: string | null = null;
let _chainSyncLastTickAt = 0;
/**
 * Per-hop connect backoff: a quota-suspended hop must not be dialed on
 * every 15s tick (each attempt wakes/bills a Neon compute). A hop that
 * fails to connect is skipped until its backoff expires; the pool's own
 * cooldown view is honoured too via `getBackendStates`.
 */
const _chainSyncConnectBackoffUntil = new Map<string, number>();
const CHAIN_SYNC_CONNECT_BACKOFF_MS = 5 * 60_000;

function chainSyncClient(url: string, backend: string): pg.Client & SyncTransactionalClient {
  const client = new pg.Client({
    connectionString: url,
    ssl: resolveSsl(url),
    ...getDatabaseTimeoutSettings(),
    application_name: `nova-chain-sync-${backend}`,
  });
  // A dropped connection emits `error` on the client after connect()
  // resolves (Neon failover, quota suspend, proxy idle-kill). Without a
  // listener Node throws it as an unhandled error and can terminate the
  // process mid-tick; the tick's try/catch cannot catch an event. Log it
  // here - the in-flight statement still rejects through its own promise
  // and the client is discarded by `client.end()` in the finally block.
  client.on("error", error => {
    console.warn(
      `[Database] Chain sync connection error on ${backend}:`,
      error instanceof Error ? error.message : error
    );
  });
  const transactional = client as pg.Client & SyncTransactionalClient;
  transactional.begin = async () => { await client.query("BEGIN"); };
  transactional.commit = async () => { await client.query("COMMIT"); };
  transactional.rollback = async () => { await client.query("ROLLBACK"); };
  return transactional;
}

/**
 * Opens one dedicated client per configured hop and hands the connected
 * subset to `fn`. Dead hops (quota-suspended primary, say) are skipped,
 * never fatal: syncing the reachable fallbacks during an outage is the
 * whole point. Hops inside the pool's cooldown, or inside this worker's
 * own connect backoff after a failed dial, are not dialed at all.
 */
async function withChainSyncClients<T>(
  fn: (hops: ChainSyncHop[]) => Promise<T>
): Promise<T> {
  const chain = configuredChainUrls();
  const now = Date.now();
  const routingDown = new Set(
    getBackendStates().filter(s => s.down).map(s => s.backend)
  );
  const dialable = chain.filter(hop => {
    if (routingDown.has(hop.backend)) return false;
    const until = _chainSyncConnectBackoffUntil.get(hop.backend) ?? 0;
    return now >= until;
  });
  const pairs = dialable.map(hop => ({
    backend: hop.backend,
    client: chainSyncClient(hop.directUrl, hop.backend),
  }));
  const settled = await Promise.allSettled(pairs.map(p => p.client.connect()));
  pairs.forEach((pair, i) => {
    if (settled[i].status === "fulfilled") {
      _chainSyncConnectBackoffUntil.delete(pair.backend);
    } else {
      _chainSyncConnectBackoffUntil.set(pair.backend, Date.now() + CHAIN_SYNC_CONNECT_BACKOFF_MS);
      // Close the half-open client now: the finally below ends only the
      // settled set, and a failed-connect client left open leaks its
      // socket (and its error listener) for the life of the process.
      void pair.client.end().catch(() => undefined);
    }
  });
  const hops: ChainSyncHop[] = pairs
    .filter((_, i) => settled[i].status === "fulfilled")
    .map(p => ({ backend: p.backend, client: p.client }));
  try {
    return await fn(hops);
  } finally {
    await Promise.allSettled(pairs.map(p => p.client.end()));
  }
}

async function ensureChainSyncSchemasOnHops(hops: ChainSyncHop[]): Promise<void> {
  const readyFor = new Set(_chainSyncSchemaReadyFor);
  const generations = new Map(
    hops.map(hop => [hop.backend, _chainSyncSchemaGeneration.get(hop.backend) ?? 0])
  );
  await ensureChainSyncSchemas(
    hops,
    readyFor,
    (backend, error) => {
      // A hop that cannot take the journal schema (unreachable, quota-dead)
      // must not block syncing the reachable ones.
      console.warn(
        `[Database] Chain sync schema not installed on ${backend}:`,
        error instanceof Error ? error.message : error
      );
    }
  );
  for (const { backend } of hops) {
    // A batch begun before a migration cannot certify that backend's new tables,
    // including when it was already ready in the snapshot and skipped by the batch.
    if (
      readyFor.has(backend) &&
      generations.get(backend) === (_chainSyncSchemaGeneration.get(backend) ?? 0)
    ) {
      _chainSyncSchemaReadyFor.add(backend);
    }
  }
}

/** Runs one sync tick now (shared by the timer and request-path kicks). */
export async function tickChainSync(): Promise<void> {
  if (!chainSyncEnabled()) return;
  if (_chainSyncRun) return _chainSyncRun;
  // Record admission BEFORE dialing: ticks that return early (single hop
  // configured, serving hop unreachable) must still throttle kicks,
  // otherwise every sequential API request opens fresh sync clients.
  _chainSyncLastTickAt = Date.now();
  _chainSyncRun = (async () => {
    try {
      await withChainSyncClients(async hops => {
        // Install capture triggers even on a single connected hop: a hop
        // that only ever serves alone must still journal its writes, or
        // deletes made in that window are invisible to a later sweep
        // (which needs journal/tombstone proof) and the row resurrects
        // when a standby rejoins.
        await ensureChainSyncSchemasOnHops(hops);
        if (hops.length < 2) return;
        const serving = getActiveBackend();
        const servingHop = hops.find(h => h.backend === serving);
        // The serving hop is the only legitimate source. If it did not
        // answer this tick (brief blip, or the pool's gated view lags the
        // direct clients), skip the tick entirely rather than electing a
        // fallback as source - replaying a stale hop over fresher ones
        // would silently roll data back.
        if (!servingHop) return;
        // Epoch marks a serving-role change, not every tick: bump only when
        // the serving hop actually moved, so epochs stay comparable across
        // hops (a stale process can tell it is no longer the source).
        if (_chainSyncEpochBackend !== servingHop.backend) {
          _chainSyncEpochBackend = servingHop.backend;
          await recordServingEpoch(servingHop.client, servingHop.backend).catch(() => undefined);
        }
        const results = await runChainSyncTick(hops, servingHop.backend);
        const applied = results.reduce((sum, r) => sum + r.applied, 0);
        if (applied > 0) {
          console.log(
            `[Database] Chain sync: replayed ${applied} change(s) from ${servingHop.backend} ` +
              results.map(r => `${r.backend}=${r.applied}${r.swept ? " (sweep)" : ""}`).join(", ")
          );
        }
        await pruneServingJournal(servingHop.client, servingHop.backend, hops).catch(() => undefined);
      });
    } catch (error) {
      console.warn(
        "[Database] Chain sync tick failed:",
        error instanceof Error ? error.message : error
      );
    } finally {
      _chainSyncRun = null;
    }
  })();
  return _chainSyncRun;
}

/**
 * Throttled opportunistic tick for request paths (serverless instances have
 * no long-lived loop). At most one tick per interval; never blocks the
 * caller - fire and forget with errors swallowed into the tick itself.
 */
export function kickChainSync(): void {
  if (!chainSyncEnabled()) return;
  // With fewer than two configured hops there is nothing to sync between;
  // don't dial a lone client on request traffic just to install triggers
  // (bootstrap paths install those explicitly before serving writes).
  if (configuredChainUrls().length < 2) return;
  const now = Date.now();
  if (now - _chainSyncLastTickAt < chainSyncIntervalMsFromEnv()) return;
  // Bind the tick to the invocation: a short request must not let Vercel
  // freeze the function while connection setup or replay is pending.
  trackBackgroundWork(tickChainSync());
}

/** Starts the interval loop (long-running server). Returns a stop function. */
export function startChainSync(): () => void {
  if (!chainSyncEnabled()) return () => undefined;
  if (_chainSyncTimer) return stopChainSync;
  _chainSyncTimer = setInterval(() => { void tickChainSync(); }, chainSyncIntervalMsFromEnv());
  if (typeof _chainSyncTimer.unref === "function") _chainSyncTimer.unref();
  // First tick shortly after boot so a warm standby is current before the
  // first outage, not one interval later.
  _chainSyncInitialTimer = setTimeout(() => { void tickChainSync(); }, 1_000);
  _chainSyncInitialTimer.unref?.();
  return stopChainSync;
}

export function stopChainSync(): void {
  if (_chainSyncTimer) clearInterval(_chainSyncTimer);
  _chainSyncTimer = null;
  if (_chainSyncInitialTimer) clearTimeout(_chainSyncInitialTimer);
  _chainSyncInitialTimer = null;
}

/**
 * Failback gate for the pool: true only when the primary's cursor covers
 * the serving standby's journal head. The pool caches the verdict per
 * cooldown window (see FailoverPool), and this gate itself first checks
 * the pool's own routing view: while the primary is still inside its
 * cooldown (i.e. the pool has not even considered it a recovery
 * candidate), the answer is false without dialing anything - a suspended
 * primary must not be woken (or billed a connection) on every request.
 */
async function primaryCaughtUpGate(servingBackend?: FailoverBackend): Promise<boolean> {
  const primaryState = getBackendStates().find(s => s.backend === "primary");
  if (primaryState?.down) return false;
  // NOTE: no optimistic fast path here. `getActiveBackend()` reports the
  // pool's routing CANDIDATE (primary once cooldown expires), which is
  // not evidence the primary holds the standby's writes. Treating it as
  // caught-up proof routed the first post-cooldown operation to a stale
  // primary without ever consulting the cursor. The only fast path left
  // is `primaryState.down` above: inside cooldown we never dial.
  // The pool only consults this gate after a failover (failoverActive),
  // so the dial below happens at most once per cooldown window.
  // `servingBackend` is supplied by the pool (the confirmed serving
  // standby). `gatedActiveBackend` also reports that standby while
  // gated, so the fallback below agrees with it; the explicit argument
  // removes any doubt about which journal the proof targets.
  return withChainSyncClients(async hops => {
    const servingName = servingBackend ?? getActiveBackend();
    const serving = hops.find(h => h.backend === servingName);
    const primary = hops.find(h => h.backend === "primary");
    // Cannot prove catch-up when either side will not answer: keep serving
    // from the standby. The pool re-asks after its cooldown window.
    if (!primary || !serving) return false;
    await ensureChainSyncSchemasOnHops(hops);
    return isPrimaryCaughtUp(primary.client, serving.client, serving.backend);
  });
}

/**
 * Installs journal capture on every reachable hop and awaits it. Called
 * from bootstrap paths BEFORE the first application write is accepted
 * (long-running server start, serverless pre-request bootstrap), closing
 * the cold-start window where writes committed before any trigger existed
 * left no journal entries. Best-effort per hop: an unreachable hop must
 * not block serving, and its triggers install on a later tick/bootstrap.
 * Safe to call repeatedly; per-hop completion is cached per process.
 */
export async function ensureChainSyncCaptureReady(): Promise<void> {
  if (!chainSyncEnabled()) return;
  if (configuredChainUrls().length < 2) return;
  await withChainSyncClients(async hops => {
    await ensureChainSyncSchemasOnHops(hops);
  }).catch(() => undefined);
}

/**
 * Admin status: per-hop lag against the serving database's journal.
 * Reads only the serving hop directly (one short-lived client) plus the
 * pool's in-memory routing view for the rest - dialing every configured
 * hop on a page load would wake suspended computes, which the status
 * module's routing view is explicitly designed never to do. Targets the
 * serving hop cannot name a cursor for report zeros (not yet synced, or
 * schema not installed there yet).
 */
export async function getChainSyncAdminStatus(): Promise<ChainSyncStatus> {
  const serving = getActiveBackend();
  if (!chainSyncEnabled()) return { enabled: false, serving, targets: [] };
  const chain = configuredChainUrls();
  if (chain.length < 2) return { enabled: true, serving, targets: [] };
  const servingHop = chain.find(h => h.backend === serving) ?? chain[0];
  const client = chainSyncClient(servingHop.directUrl, servingHop.backend);
  try {
    await client.connect();
    // Read-only: never DDL on an admin status request. If the schema is
    // not installed yet the queries below fail soft to zeros.
    return await getChainSyncStatus(client, chain.map(h => h.backend), serving);
  } catch {
    return { enabled: true, serving, targets: [] };
  } finally {
    await client.end().catch(() => undefined);
  }
}

function scheduleReconciliation(reason: "failover" | "failback"): void {
  if (!reconciliationEnabled()) return;
  if (_reconciliationRun) return;
  const urls = resolveDirectUrls();
  if (!urls.primary || !urls.backup) return;
  const primaryUrl = urls.primary;
  const backupUrl = urls.backup;
  _reconciliationRun = (async () => {
    const primaryClient = new pg.Client({ connectionString: primaryUrl, ssl: resolveSsl(primaryUrl), ...getDatabaseTimeoutSettings() });
    const backupClient = new pg.Client({ connectionString: backupUrl, ssl: resolveSsl(backupUrl), ...getDatabaseTimeoutSettings() });
    try {
      await Promise.all([primaryClient.connect(), backupClient.connect()]);
      await ensureReconciliationState(primaryClient as unknown as import("./reconciliation").ReconcilerPool);
      await ensureReconciliationState(backupClient as unknown as import("./reconciliation").ReconcilerPool);
      const primary: import("./reconciliation").ReconcilerPool = {
        query: (text: string, params?: unknown[]) => primaryClient.query(text, params as never[]).then(r => ({ rows: r.rows as Record<string, unknown>[] })),
        end: () => primaryClient.end(),
        on: () => undefined,
      };
      const backup: import("./reconciliation").ReconcilerPool = {
        query: (text: string, params?: unknown[]) => backupClient.query(text, params as never[]).then(r => ({ rows: r.rows as Record<string, unknown>[] })),
        end: () => backupClient.end(),
        on: () => undefined,
      };
      const src: FailoverBackend = reason === "failover" ? "primary" : "backup";
      const result = await reconcileDatabases(primary, backup, { source: src });
      const verify = await verifyReconciliation(primary, backup);
      if (verify.ok) _reconciliationReady = true;
      console.log(`[Database] Reconciliation (${reason}) source=${result.source} verified=${verify.ok}`);
    } catch (error) {
      console.warn("[Database] Reconciliation failed:", error instanceof Error ? error.message : error);
    } finally {
      await Promise.allSettled([primaryClient.end(), backupClient.end()]);
      _reconciliationRun = null;
    }
  })();
  void _reconciliationRun;
}

/**
 * Returns the shared Drizzle client, creating the pool on first use. Returns
 * `null` when no database is configured so callers can degrade instead of
 * throwing at import time (tests and preview environments run without one).
 */
export async function getDb(): Promise<Database | null> {
  if (!_db) {
    const connectionString = process.env.DATABASE_URL?.trim() || process.env.DATABASE_URL_UNPOOLED?.trim();
    if (!connectionString) return null;
    try {
      const primaryPool = createPool(connectionString);
      const standbys = configuredStandbyUrls();
      const useReconcile = Boolean(standbys.length && reconciliationEnabled());
      _pool = standbys.length
        ? (new FailoverPool({
            primary: primaryPool,
            standbys: standbys.map(standby => ({
              backend: standby.backend as Exclude<FailoverBackend, "primary">,
              create: () => createPool(standby.url),
            })),
            cooldownMs: failoverCooldownMsFromEnv(),
            onFailover: useReconcile ? () => scheduleReconciliation("failover") : undefined,
            onPrimaryRecovered: useReconcile ? () => scheduleReconciliation("failback") : undefined,
            // Failback gate: a recovered primary only resumes serving once
            // chain sync has replayed the standby's journal onto it.
            primaryCaughtUp: chainSyncEnabled() ? primaryCaughtUpGate : undefined,
          }) as unknown as pg.Pool)
        : primaryPool;
      _db = drizzle(_pool);
    } catch (error) {
      console.warn(
        "[Database] Failed to initialise the connection pool:",
        error instanceof Error ? error.message : error
      );
      _pool = null;
      _db = null;
    }
  }
  return _db;
}

export async function requireDb(): Promise<Database> {
  const db = await getDb();
  if (!db) throw new Error("Nova can't reach your workspace data right now. Please try again shortly.");
  return db;
}

export function getDatabasePool(): pg.Pool | null {
  return _pool;
}

/** Which database backend the shared pool would route to right now. */
export function getActiveBackend(): FailoverBackend {
  return _pool instanceof FailoverPool ? _pool.activeBackend : "primary";
}

/**
 * The failover chain as the running process sees it: every hop the environment
 * configures, plus each hop's live routing state from the pool. Reads only
 * in-memory bookkeeping (no probe, no extra connection), so it is safe to call
 * on a request path - reachability itself comes from `dbStatus.ts`.
 */
export function getBackendStates(): FailoverBackendState[] {
  const configured = configuredChainUrls().map(hop => hop.backend);
  const live = _pool instanceof FailoverPool ? _pool.backendStates : [];
  return configured.map(backend => {
    const state = live.find(entry => entry.backend === backend);
    return (
      state ?? {
        backend,
        configured: true,
        down: false,
        cooldownRemainingMs: 0,
        lastError: null,
        lastErrorAt: null,
      }
    );
  });
}

export async function withDatabaseReadRetry<T>(operation: () => Promise<T>, options: { attempts?: number; baseDelayMs?: number } = {}): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 100);
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !isTransientDatabaseError(error)) break;
      const delay = baseDelayMs * 2 ** (attempt - 1);
      const jitter = Math.random() * delay * 0.25;
      await new Promise(resolve => setTimeout(resolve, delay + jitter));
    }
  }
  throw lastError;
}

export type DatabaseHealth = {
  ok: boolean;
  latencyMs: number;
  error?: string;
  backend?: FailoverBackend;
};

export async function pingDatabase(timeoutMs: number = DEFAULT_CONNECTION_TIMEOUT_MS): Promise<DatabaseHealth> {
  const startedAt = Date.now();
  const pool = _pool ?? (await getDb(), _pool);
  if (!pool) return { ok: false, latencyMs: 0, error: "No database configured" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let client: pg.PoolClient | undefined;
  let timedOut = false;
  const timeoutError = new Error(`Database probe timed out after ${timeoutMs}ms`);
  try {
    const connection = pool.connect().then(async checkedOut => {
      if (timedOut) {
        checkedOut.release(true);
        throw timeoutError;
      }
      client = checkedOut;
      await checkedOut.query("select 1");
    });
    await Promise.race([
      connection,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          client?.release(true);
          client = undefined;
          reject(timeoutError);
        }, timeoutMs);
      }),
    ]);
    return { ok: true, latencyMs: Date.now() - startedAt, ...(pool instanceof FailoverPool ? { backend: pool.activeBackend } : {}) };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (timer) clearTimeout(timer);
    if (client && !timedOut) client.release();
  }
}

export async function closeDatabase(): Promise<void> {
  const pool = _pool;
  _pool = null;
  _db = null;
  _reconciliationRun = null;
  _reconciliationReady = false;
  _chainSyncSchemaReadyFor.clear();
  _chainSyncSchemaGeneration.clear();
  _chainSyncEpochBackend = null;
  _chainSyncLastTickAt = 0;
  stopChainSync();
  if (!pool) return;
  await pool.end().catch(error => {
    console.warn(
      "[Database] Error while closing the pool:",
      error instanceof Error ? error.message : error
    );
  });
}

/** Postgres error predicates - re-exported here so the existing `./core`
 * importers keep one path to them; the implementation lives in the
 * import-free `./pgErrors`. */
export { isForeignKeyViolation, isUniqueViolation } from "./pgErrors";

/** Current database server time - used so stop requests and run starts are compared on one clock. */
export async function getDatabaseTime(): Promise<Date> {
  const db = await requireDb();
  const result = (await withDatabaseReadRetry(() =>
    db.execute(sql`select now() as now`)
  )) as unknown as
    | { rows?: Array<{ now: string | Date }> }
    | Array<{ now: string | Date }>;
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  const value = rows[0]?.now;
  if (!value) return new Date();
  return value instanceof Date ? value : new Date(value);
}
