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
 * Pool-level failover between a primary database (Neon) and a chain of hot
 * standbys.
 *
 * Why this exists: Neon's free plan suspends the compute when the monthly
 * compute-time or data-transfer allowance is exhausted, which drops every
 * connection at once until the next billing cycle. With `BACKUP_DATABASE_URL`
 * (and optionally `BACKUP2_DATABASE_URL`, `BACKUP3_DATABASE_URL`, ...)
 * configured, the app keeps serving reads AND writes from the next healthy
 * database (replicated via logical replication - see
 * `docs/database-failover.md`) instead of going dark for the rest of the
 * month. A quota that hits one Neon account can take every database in it
 * down at once, so several standbys, spread across projects, are what keep
 * the app up.
 *
 * Routing policy:
 *  - everything goes to the primary while it is healthy;
 *  - the first transient connection error marks a hop down for `cooldownMs`
 *    and the failed query is retried on the next hop, and so on down the
 *    chain;
 *  - after the cooldown the next operation tries the primary again, so a
 *    recovered primary resumes traffic without any manual switch;
 *  - non-transient errors (constraint violations, bad SQL) are real answers
 *    from Postgres - they never trigger a failover, on either side;
 *  - hops are tried in order (primary, backup, backup2, backup3, ...); a hop
 *    that is cooling down is skipped, but the LAST configured hop always
 *    answers even while cooling, so the chain can never black-hole
 *    availability;
 *  - with no standby configured the facade wraps only the primary and
 *    behaves exactly like the raw pool.
 *
 * Transactions: `connect()` pins one backend for the whole session, so a
 * transaction runs entirely on whichever side was healthy when it started. A
 * transaction that loses its backend midway fails and must be retried by the
 * caller - the commit outcome is unknowable, so the facade never replays it.
 */

/** Hop names: `primary`, `backup` (first standby), `backup2`..`backup10`. */
export type FailoverBackend = "primary" | "backup" | `backup${number}`;

/** One standby in the chain, in failover order. Pools are created lazily. */
export type FailoverStandby = {
  backend: Exclude<FailoverBackend, "primary">;
  create: () => pg.Pool | PoolLike;
};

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
export type PoolLike = {
  query: (text: string, params?: unknown[]) => Promise<unknown>;
  connect: () => Promise<PoolClientLike>;
  end: () => Promise<void>;
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

export type FailoverPoolOptions = {
  primary: pg.Pool | PoolLike;
  /** The standby chain, in failover order (`backup`, `backup2`, ...). */
  standbys?: FailoverStandby[];
  /**
   * Legacy single-standby options, kept for callers (and tests) that predate
   * the chain. Used only when `standbys` is not given.
   */
  backup?: () => pg.Pool | PoolLike;
  backup2?: () => pg.Pool | PoolLike;
  /** How long a hop stays marked down after a transient failure. */
  cooldownMs: number;
  /** Fired once per failover transition (after the failed request has been retried). */
  onFailover?: () => void;
  /** Fired once when a query/connect succeeds against the primary again after a failover. */
  onPrimaryRecovered?: () => void;
};

export const DEFAULT_FAILOVER_COOLDOWN_MS = 60_000;

/** One hop: the primary, or a standby whose pool is created on first use. */
type Hop = {
  backend: FailoverBackend;
  /** null only for the legacy "unconfigured backup2" placeholder. */
  factory: (() => PoolLike) | null;
  pool: PoolLike | null;
  downUntil: number;
};

export class FailoverPool {
  private readonly hops: Hop[];
  private readonly cooldownMs: number;
  private readonly onFailover?: () => void;
  private readonly onPrimaryRecovered?: () => void;
  private failoverActive = false;
  private readonly poolListeners: Array<[string, (...args: unknown[]) => void]> = [];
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
    const standbys: Hop[] = options.standbys
      ? options.standbys.map(standby => ({
          backend: standby.backend,
          factory: () => standby.create() as unknown as PoolLike,
          pool: null,
          downUntil: 0,
        }))
      : legacyHops(options);
    // pg.Pool's overloaded `on` never satisfies a structural function-property
    // type, so the boundary casts through unknown; the facade only calls the
    // sliver of the API declared in PoolLike.
    this.hops = [
      {
        backend: "primary",
        factory: () => options.primary as unknown as PoolLike,
        pool: options.primary as unknown as PoolLike,
        downUntil: 0,
      },
      ...standbys,
    ];
    this.cooldownMs = Math.max(1, options.cooldownMs);
    this.onFailover = options.onFailover;
    this.onPrimaryRecovered = options.onPrimaryRecovered;
  }

  /** True when at least one standby hop exists. */
  get hasBackup(): boolean {
    return this.hops.length > 1;
  }

  private poolAt(index: number): PoolLike {
    const hop = this.hops[index];
    if (!hop.factory) throw new Error(`Failover hop ${hop.backend} is not configured.`);
    if (!hop.pool) {
      hop.pool = hop.factory();
      for (const [event, listener] of this.poolListeners) hop.pool.on(event, listener);
    }
    return hop.pool;
  }

  /**
   * Index of the first hop that would answer right now: the first configured
   * hop whose cooldown has expired, or the LAST configured hop when every hop
   * is cooling down (the last hop always answers).
   */
  private firstAvailableIndex(now: number = Date.now()): number {
    const index = this.hops.findIndex(
      hop => hop.factory !== null && now >= hop.downUntil
    );
    if (index !== -1) return index;
    for (let i = this.hops.length - 1; i >= 0; i -= 1) {
      if (this.hops[i].factory !== null) return i;
    }
    return 0;
  }

  private recordError(backend: FailoverBackend, error: unknown) {
    this.lastErrors.set(backend, {
      message: error instanceof Error ? error.message : String(error),
      at: Date.now(),
    });
  }

  private markDown(index: number, error: unknown) {
    const hop = this.hops[index];
    hop.downUntil = Date.now() + this.cooldownMs;
    this.recordError(hop.backend, error);
    const hasNext = this.hops.slice(index + 1).some(next => next.factory !== null);
    const label = hop.backend === "primary" ? "Primary" : `Standby ${hop.backend}`;
    const action = hasNext ? "trying the next hop" : "no hop left after it";
    console.warn(
      `[Database] ${label} unreachable, ${action} for ~${Math.round(
        this.cooldownMs / 1000
      )}s:`,
      error instanceof Error ? error.message : error
    );
    if (index === 0 && !this.failoverActive) {
      this.failoverActive = true;
      this.onFailover?.();
    }
  }

  private markUp(index: number) {
    this.hops[index].downUntil = 0;
    if (index === 0 && this.failoverActive) {
      this.failoverActive = false;
      this.onPrimaryRecovered?.();
    }
  }

  /** Which backend a query would use right now - reported by /api/health. */
  get activeBackend(): FailoverBackend {
    return this.hops[this.firstAvailableIndex()].backend;
  }

  /**
   * Every hop in the chain with its live routing state, for the admin console.
   * Reads only in-memory bookkeeping - it never probes a database, so calling
   * it cannot wake a suspended compute or cost a connection. Whether a hop is
   * actually reachable is the reconciler's job (see `dbStatus.ts`).
   */
  get backendStates(): FailoverBackendState[] {
    const now = Date.now();
    return this.hops.map(hop => {
      const lastError = this.lastErrors.get(hop.backend);
      return {
        backend: hop.backend,
        configured: hop.factory !== null,
        down: now < hop.downUntil,
        cooldownRemainingMs: Math.max(0, hop.downUntil - now),
        lastError: lastError?.message ?? null,
        lastErrorAt: lastError?.at ?? null,
      };
    });
  }

  /**
   * Runs one operation down the chain: from the first available hop, each
   * transient failure moves on to the next hop, and a non-transient error is
   * the answer and is thrown straight away.
   */
  private async run<T>(operation: (pool: PoolLike) => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let index = this.firstAvailableIndex(); index < this.hops.length; index += 1) {
      if (!this.hops[index].factory) continue;
      try {
        const result = await operation(this.poolAt(index));
        this.markUp(index);
        return result;
      } catch (error) {
        if (!isTransientDatabaseError(error)) throw error;
        this.markDown(index, error);
        lastError = error;
      }
    }
    // Unreachable while at least the primary hop exists, but keeps the type
    // honest instead of returning undefined.
    throw lastError ?? new Error("No database hop is configured.");
  }

  async query(text: string, params?: unknown[]): Promise<unknown> {
    return this.run(pool => pool.query(text, params));
  }

  async connect(): Promise<PoolClientLike> {
    return this.run(pool => pool.connect());
  }

  async end(): Promise<void> {
    await Promise.all(
      this.hops.filter(hop => hop.pool).map(hop => hop.pool?.end())
    );
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    this.poolListeners.push([event, listener]);
    for (const hop of this.hops) hop.pool?.on(event, listener);
    return this;
  }
}

/** Standbys from the legacy single/double-standby options. */
function legacyHops(options: FailoverPoolOptions): Hop[] {
  const hops: Hop[] = [];
  if (options.backup) {
    hops.push({ backend: "backup", factory: options.backup as unknown as () => PoolLike, pool: null, downUntil: 0 });
  }
  hops.push(
    options.backup2
      ? { backend: "backup2", factory: options.backup2 as unknown as () => PoolLike, pool: null, downUntil: 0 }
      : { backend: "backup2", factory: null, pool: null, downUntil: 0 }
  );
  return hops;
}

/** Reads `NOVA_DB_FAILOVER_COOLDOWN_MS`, falling back to the default. */
export function failoverCooldownMsFromEnv(): number {
  const raw = process.env.NOVA_DB_FAILOVER_COOLDOWN_MS;
  if (!raw) return DEFAULT_FAILOVER_COOLDOWN_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_FAILOVER_COOLDOWN_MS;
}
