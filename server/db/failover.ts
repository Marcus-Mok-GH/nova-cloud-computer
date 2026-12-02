import type pg from "pg";

/**
 * Postgres SQLSTATEs and Node socket errors worth failing over: the
 * connection or its backend went away, the server is starting up /
 * shutting down, or the pooler refused a slot. Anything else (constraint
 * violation, syntax error, permission denied) is a real answer from
 * Postgres and never triggers a failover.
 */
const TRANSIENT_DATABASE_CODES = new Set([
  "08000", // connection_exception
  "08001", // sqlclient_unable_to_establish_sqlconnection
  "08003", // connection_does_not_exist
  "08004", // sqlserver_rejected_establishment_of_sqlconnection
  "08006", // connection_failure
  "08007", // transaction_resolution_unknown
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "53300", // too_many_connections
  "40001", // serialization_failure
  "40P01", // deadlock_detected
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);

/**
 * Neon (and its proxy) refuse connections with a plan-quota message instead of
 * a proper SQLSTATE once the monthly compute-time or data-transfer allowance
 * is exhausted: "Your project has exceeded the data transfer quota. Upgrade
 * your plan to increase limits." The compute is left suspended, so nothing on
 * the primary can answer until the allowance resets - exactly when a hot
 * backup should take over. Match the message, because the error carries no
 * useful `code`: the proxy rejects before the Postgres handshake, so `pg`
 * reports a connection failure without a server-produced SQLSTATE.
 */
const PLAN_QUOTA_EXHAUSTED_PATTERN =
  /has exceeded the [a-z ]{0,32}quota\.?\s*Upgrade your plan/i;

/** True when the error (or anything in its cause chain) is worth failing over. */
export function isTransientDatabaseError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (!(current instanceof Error)) return false;
    const code = (current as Error & { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_DATABASE_CODES.has(code)) {
      return true;
    }
    if (PLAN_QUOTA_EXHAUSTED_PATTERN.test(current.message)) return true;
    current = (current as Error & { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Pool-level failover between a primary database (Neon) and a hot backup.
 *
 * Why this exists: Neon's free plan suspends the compute when the 5 GB/month
 * data-transfer allowance is exhausted, which drops every connection at once
 * until the next billing cycle. With `BACKUP_DATABASE_URL` configured, the
 * app keeps serving reads AND writes from a second database (replicated via
 * logical replication - see `docs/database-failover.md`) instead of going
 * dark for the rest of the month.
 *
 * Routing policy:
 *  - everything goes to the primary while it is healthy;
 *  - the first transient connection error marks the primary down for
 *    `cooldownMs` and the failed query is retried once on the backup;
 *  - after the cooldown the next operation tries the primary again, so a
 *    recovered primary resumes traffic without any manual switch;
 *  - non-transient errors (constraint violations, bad SQL) are real answers
 *    from Postgres - they never trigger a failover, on either side;
 *  - an optional second standby (`BACKUP2_DATABASE_URL`) takes the retry when
 *    the backup itself is down (the backup gets the same cooldown), so a
 *    quota that hits every database in one Neon account cannot go dark;
 *  - with no backup configured the facade wraps only the primary and behaves
 *    exactly like the raw pool.
 *
 * Transactions: `connect()` pins one backend for the whole session, so a
 * transaction runs entirely on whichever side was healthy when it started. A
 * transaction that loses its backend midway fails and must be retried by the
 * caller - the commit outcome is unknowable, so the facade never replays it.
 */

export type FailoverBackend = "primary" | "backup" | "backup2";

/**
 * One hop in the failover chain, as the admin console reports it. `down` is the
 * pool's own view (inside a cooldown window), which is what actually decides
 * where the next query goes; `configured` says whether the hop exists at all.
 */
export type FailoverBackendState = {
  backend: FailoverBackend;
  configured: boolean;
  down: boolean;
  /** Milliseconds left in this hop's cooldown, 0 when it is not cooling down. */
  cooldownRemainingMs: number;
  /** The last transient failure seen on this hop, for the admin console. */
  lastError: string | null;
  lastErrorAt: number | null;
};

/** The sliver of a pooled client the app uses (`query` + `release`). */
type PoolClientLike = {
  query: (...args: unknown[]) => Promise<unknown>;
  release: (destroy?: boolean) => void;
};

/** The sliver of `pg.Pool` the app and Drizzle use (`query`/`connect`/`end`/`on`). */
type PoolLike = {
  query: (text: string, params?: unknown[]) => Promise<unknown>;
  connect: () => Promise<PoolClientLike>;
  end: () => Promise<void>;
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

export type FailoverPoolOptions = {
  primary: pg.Pool | PoolLike;
  /** Lazy factory - the backup pool is not created until the first failover. */
  backup: () => pg.Pool | PoolLike;
  /**
   * Optional second standby (`BACKUP2_DATABASE_URL`): a separately
   * provisioned, cold copy tried when the primary AND the backup are both
   * unreachable - e.g. a quota that takes every database in one account down.
   * Lazy like `backup`.
   */
  backup2?: () => pg.Pool | PoolLike;
  /** How long the primary stays marked down after a transient failure. */
  cooldownMs: number;
  /** Fired once per failover transition (after the failed request has been retried on the backup). */
  onFailover?: () => void;
  /** Fired once when a query/connect succeeds against the primary again after a failover. */
  onPrimaryRecovered?: () => void;
};

export const DEFAULT_FAILOVER_COOLDOWN_MS = 60_000;

export class FailoverPool {
  private readonly primary: PoolLike;
  private readonly backupFactory: () => PoolLike;
  private readonly cooldownMs: number;
  private readonly onFailover?: () => void;
  private readonly onPrimaryRecovered?: () => void;
  private readonly backup2Factory?: () => PoolLike;
  private backupPool: PoolLike | null = null;
  private backup2Pool: PoolLike | null = null;
  private primaryDownUntil = 0;
  private backupDownUntil = 0;
  private backupActive = false;
  /**
   * The last transient failure per hop, kept for the admin console. Only the
   * message text survives - the original error can hold connection details we
   * never want to hand back over an API.
   */
  private readonly lastErrors = new Map<
    FailoverBackend,
    { message: string; at: number }
  >();

  constructor(options: FailoverPoolOptions) {
    // pg.Pool's overloaded `on` never satisfies a structural function-property
    // type, so the boundary casts through unknown; the facade only calls the
    // sliver of the API declared in PoolLike.
    this.primary = options.primary as unknown as PoolLike;
    this.backupFactory = () => options.backup() as unknown as PoolLike;
    if (options.backup2) {
      const factory = options.backup2;
      this.backup2Factory = () => factory() as unknown as PoolLike;
    }
    this.cooldownMs = Math.max(1, options.cooldownMs);
    this.onFailover = options.onFailover;
    this.onPrimaryRecovered = options.onPrimaryRecovered;
  }

  get hasBackup(): boolean {
    return true;
  }

  private get backup(): PoolLike {
    if (!this.backupPool) this.backupPool = this.backupFactory();
    return this.backupPool;
  }

  private get backup2(): PoolLike | null {
    if (!this.backup2Factory) return null;
    if (!this.backup2Pool) this.backup2Pool = this.backup2Factory();
    return this.backup2Pool;
  }

  private backupIsDown(): boolean {
    return Date.now() < this.backupDownUntil;
  }

  private recordError(backend: FailoverBackend, error: unknown) {
    this.lastErrors.set(backend, {
      message: error instanceof Error ? error.message : String(error),
      at: Date.now(),
    });
  }

  private markBackupDown(error: unknown) {
    this.backupDownUntil = Date.now() + this.cooldownMs;
    this.recordError("backup", error);
    console.warn(
      `[Database] Backup unreachable, failing over to the second backup for ~${Math.round(
        this.cooldownMs / 1000
      )}s:`,
      error instanceof Error ? error.message : error
    );
  }

  private markBackupRecovered() {
    this.backupDownUntil = 0;
  }

  private primaryIsDown(): boolean {
    return Date.now() < this.primaryDownUntil;
  }

  private markPrimaryDown(error: unknown) {
    this.primaryDownUntil = Date.now() + this.cooldownMs;
    this.recordError("primary", error);
    console.warn(
      `[Database] Primary unreachable, failing over to the backup for ~${Math.round(
        this.cooldownMs / 1000
      )}s:`,
      error instanceof Error ? error.message : error
    );
    if (!this.backupActive) {
      this.backupActive = true;
      this.onFailover?.();
    }
  }

  private markPrimaryRecovered() {
    this.primaryDownUntil = 0;
    if (this.backupActive) {
      this.backupActive = false;
      this.onPrimaryRecovered?.();
    }
  }

  /** Which backend a query would use right now - reported by /api/health. */
  get activeBackend(): FailoverBackend {
    if (!this.primaryIsDown()) return "primary";
    if (!this.backupIsDown() || !this.backup2Factory) return "backup";
    return "backup2";
  }

  /**
   * Every hop in the chain with its live routing state, for the admin console.
   * Reads only in-memory bookkeeping - it never probes a database, so calling
   * it cannot wake a suspended compute or cost a connection. Whether a hop is
   * actually reachable is the reconciler's job (see `dbStatus.ts`).
   */
  get backendStates(): FailoverBackendState[] {
    const now = Date.now();
    const stateFor = (
      backend: FailoverBackend,
      configured: boolean,
      downUntil: number
    ): FailoverBackendState => {
      const lastError = this.lastErrors.get(backend);
      return {
        backend,
        configured,
        down: now < downUntil,
        cooldownRemainingMs: Math.max(0, downUntil - now),
        lastError: lastError?.message ?? null,
        lastErrorAt: lastError?.at ?? null,
      };
    };
    return [
      stateFor("primary", true, this.primaryDownUntil),
      stateFor("backup", true, this.backupDownUntil),
      stateFor("backup2", Boolean(this.backup2Factory), this.backupDownUntil),
    ];
  }

  /**
   * Runs one operation against the standby chain while the primary is known
   * down: the backup first (unless its own cooldown is still running), then
   * the second backup. Without a second backup the backup answers even while
   * its cooldown runs - two hops must never black-hole availability.
   */
  private async onStandby<T>(operation: (pool: PoolLike) => Promise<T>): Promise<T> {
    if (!this.backupIsDown()) {
      try {
        const result = await operation(this.backup);
        this.markBackupRecovered();
        return result;
      } catch (error) {
        if (!isTransientDatabaseError(error)) throw error;
        this.markBackupDown(error);
        const standby = this.backup2;
        if (standby) return operation(standby);
        throw error;
      }
    }
    const standby = this.backup2;
    // Two hops only: the backup answers even while its own cooldown runs.
    if (!standby) return operation(this.backup);
    return operation(standby);
  }

  async query(text: string, params?: unknown[]): Promise<unknown> {
    if (this.primaryIsDown()) {
      return this.onStandby(pool => pool.query(text, params));
    }
    try {
      const result = await this.primary.query(text, params);
      this.markPrimaryRecovered();
      return result;
    } catch (error) {
      if (!isTransientDatabaseError(error)) throw error;
      this.markPrimaryDown(error);
      return this.onStandby(pool => pool.query(text, params));
    }
  }

  async connect(): Promise<PoolClientLike> {
    if (this.primaryIsDown()) {
      return this.onStandby(pool => pool.connect());
    }
    try {
      const client = await this.primary.connect();
      this.markPrimaryRecovered();
      return client;
    } catch (error) {
      if (!isTransientDatabaseError(error)) throw error;
      this.markPrimaryDown(error);
      return this.onStandby(pool => pool.connect());
    }
  }

  async end(): Promise<void> {
    await Promise.all([
      this.primary.end(),
      this.backupPool?.end(),
      this.backup2Pool?.end(),
    ]);
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    this.primary.on(event, listener);
    this.backupPool?.on(event, listener);
    this.backup2Pool?.on(event, listener);
    return this;
  }
}

/** Reads `NOVA_DB_FAILOVER_COOLDOWN_MS`, falling back to the default. */
export function failoverCooldownMsFromEnv(): number {
  const raw = process.env.NOVA_DB_FAILOVER_COOLDOWN_MS;
  if (!raw) return DEFAULT_FAILOVER_COOLDOWN_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_FAILOVER_COOLDOWN_MS;
}
