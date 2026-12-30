import type pg from "pg";

/**
 * Postgres SQLSTATEs and Node socket errors that mean "this backend cannot
 * answer right now": the connection or its backend went away, the server
 * is starting up / shutting down, or the pooler refused a slot. Anything
 * else (constraint violation, syntax error, permission denied) is a real
 * answer from Postgres.
 *
 * `42703` (undefined_column) is deliberately NOT in this set. It is not a
 * transient condition - retrying the same query against the same database
 * will fail identically - so `withDatabaseReadRetry` must not loop on it.
 * But for the failover pool it means "this hop is unusable": a standby
 * provisioned before the newest migration landed answers every Drizzle
 * select with 42703 because the code names columns the standby does not
 * have yet, while the health probe (`select 1`) still passes. Treating
 * that as a final answer would strand the whole chain on the first
 * lagging standby, so `FailoverPool.run` - and only the pool - also fails
 * over on it (see `isFailoverWorthyDatabaseError`). The drift itself is
 * healed by the runtime migrator (see `server/migrate.ts`), which now
 * applies pending migrations to the serving standby as well.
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

function errorChainHasCode(error: unknown, codes: ReadonlySet<string>): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (!(current instanceof Error)) return false;
    const code = (current as Error & { code?: unknown }).code;
    if (typeof code === "string" && codes.has(code)) return true;
    current = (current as Error & { cause?: unknown }).cause;
  }
  return false;
}

/**
 * True when the error (or anything in its cause chain) is a connection /
 * quota failure: the backend cannot answer right now, but the same query
 * may succeed on retry or on another hop. This is the predicate the
 * read-retry helper and the migration fall-through use.
 */
export function isTransientDatabaseError(error: unknown): boolean {
  if (errorChainHasCode(error, TRANSIENT_DATABASE_CODES)) return true;
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (!(current instanceof Error)) return false;
    if (PLAN_QUOTA_EXHAUSTED_PATTERN.test(current.message)) return true;
    current = (current as Error & { cause?: unknown }).cause;
  }
  return false;
}

/** SQLSTATE for "column does not exist" - the signature of a lagging standby. */
const UNDEFINED_COLUMN_CODES = new Set(["42703"]);

/**
 * True when a hop's answer means "do not trust this hop for this query":
 * either it cannot answer at all (transient), or it answered with an
 * undefined-column error because its schema predates the newest
 * migration. Only the failover pool uses this; same-database retry loops
 * keep using `isTransientDatabaseError` so a genuine missing-column bug
 * is reported once, not retried three times.
 */
export function isFailoverWorthyDatabaseError(error: unknown): boolean {
  return (
    isTransientDatabaseError(error) || errorChainHasCode(error, UNDEFINED_COLUMN_CODES)
  );
}

/**
 * True when the error (or anything in its cause chain) is the Neon
 * plan-quota refusal specifically. Unlike a generic connection blip, a
 * quota-dead hop stays dead until the billing cycle rolls over or the
 * plan is upgraded - the failover pool uses this to park the hop with a
 * much longer cooldown instead of re-dialing it every window.
 */
export function isQuotaExhaustionError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (!(current instanceof Error)) return false;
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
 *    from Postgres - they never trigger a failover, on either side. The one
 *    exception is `42703` (undefined column): a standby that predates the
 *    newest migration answers with it while still looking healthy to a
 *    bare `select 1` probe, so it is treated as an unusable hop and the
 *    chain moves on;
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

/** Hop names: `primary`, `backup` (first standby), `backup2`..`backup20`. */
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
  /**
   * How long a hop stays marked down after a plan-quota failure. A quota
   * only resets with the billing cycle (or a plan upgrade), so re-probing
   * every `cooldownMs` just burns a doomed dial on real requests. Defaults
   * to `DEFAULT_QUOTA_COOLDOWN_MS`.
   */
  quotaCooldownMs?: number;
  /** Fired once per failover transition (after the failed request has been retried). */
  onFailover?: () => void;
  /** Fired once when a query/connect succeeds against the primary again after a failover. */
  onPrimaryRecovered?: () => void;
  /**
   * Failback gate: consulted before routing back to a recovered primary
   * after a failover. While it resolves false the primary stays skipped
   * (serving continues on the standby) and the chain-sync worker keeps
   * catching the primary up; once true, the next operation returns to the
   * primary. Never consulted before the first failover, and any error it
   * throws is treated as "not caught up" - traffic stays on the standby
   * rather than risking a stale primary.
   *
   * Receives the confirmed serving standby's backend name so the gate can
   * prove catch-up against that hop's journal directly, instead of
   * guessing from routing-candidate state (which reports "primary" as
   * soon as cooldown expires, before any proof exists).
   */
  primaryCaughtUp?: (servingBackend: FailoverBackend) => Promise<boolean>;
};

export const DEFAULT_FAILOVER_COOLDOWN_MS = 60_000;

/**
 * Cooldown for a hop whose Neon plan quota is exhausted. The allowance only
 * comes back with the next billing cycle or a plan upgrade - minutes-scale
 * re-probes cannot help, and each one lands on an unlucky request. Half an
 * hour keeps recovery automatic while keeping the doomed dial rare.
 */
export const DEFAULT_QUOTA_COOLDOWN_MS = 30 * 60 * 1000;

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
  private readonly quotaCooldownMs: number;
  private readonly onFailover?: () => void;
  private readonly onPrimaryRecovered?: () => void;
  private readonly primaryCaughtUp?: (servingBackend: FailoverBackend) => Promise<boolean>;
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
    this.quotaCooldownMs = Math.max(this.cooldownMs, options.quotaCooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS);
    this.onFailover = options.onFailover;
    this.onPrimaryRecovered = options.onPrimaryRecovered;
    this.primaryCaughtUp = options.primaryCaughtUp;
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

  /**
   * The hop the next operation would actually start from, gate included.
   * Synchronous and cache-only (never dials): while a failback is gated,
   * this reports the serving standby, so `/api/health` and the admin
   * console keep naming the database that holds the newest data instead
   * of a primary that is still catching up.
   */
  get gatedActiveBackend(): FailoverBackend {
    const now = Date.now();
    const candidate = this.firstAvailableIndex(now);
    if (!this.failoverActive || candidate !== 0 || !this.primaryCaughtUp) {
      return this.hops[candidate].backend;
    }
    // A failback is pending (primary is a routing candidate again) but
    // catch-up has NOT been positively proven yet: either the gate has
    // never run, or its last verdict was false and is still fresh.
    // Reporting "primary" here would present an unchecked candidate as
    // the serving database - and callers (the old gate fast path, the
    // sync worker's source selection, /api/health) trusted that name as
    // proof. Report the confirmed serving standby until the gate has
    // actually passed within the current cooldown window.
    if (this.gateVerdict !== true) {
      return this.hops[this.firstAvailableIndexAfter(0, now)].backend;
    }
    if (now - this.gateCheckedAt >= this.cooldownMs) {
      // Stale positive verdict: proof expired with the cooldown window.
      // Until the gate re-proves catch-up, the standby is still serving.
      return this.hops[this.firstAvailableIndexAfter(0, now)].backend;
    }
    return "primary";
  }

  /**
   * The index a new operation should start from, honouring the failback
   * gate: after a failover, a recovered primary is only handed traffic
   * again once `primaryCaughtUp` proves it holds every change the serving
   * standby accepted. Until then the operation starts at the serving hop.
   * The gate is awaited at most once per operation and its verdict is
   * cached for the cooldown window so a burst of requests does not stamp
   * the gate (which dials databases) on every query.
   */
  private gateCheckedAt = 0;
  private gateVerdict = true;
  /** The single in-flight gate proof, shared by concurrent operations. */
  private gateInFlight: Promise<boolean> | null = null;

  private async firstAvailableIndexGated(): Promise<number> {
    const now = Date.now();
    const candidate = this.firstAvailableIndex(now);
    if (!this.failoverActive || candidate !== 0 || !this.primaryCaughtUp) {
      return candidate;
    }
    // Serialize the gate check: concurrent operations must share ONE
    // in-flight proof per cooldown window. Without this, two operations
    // both pass the cache test, both dial the gate, and whichever settles
    // LAST wins - a slow stale "not caught up" can overwrite a fresh
    // "caught up" (or the reverse: an older in-flight proof landing after
    // a newer one, routing traffic to a primary an even newer check just
    // rejected). The second caller waits for the first verdict and then
    // re-evaluates against the updated cache.
    if (this.gateInFlight) {
      await this.gateInFlight.catch(() => undefined);
      // The shared proof just landed: honor a fresh positive verdict
      // directly instead of re-running the gate (which would dial again
      // and could flip the answer under this operation).
      if (this.gateVerdict && Date.now() - this.gateCheckedAt < this.cooldownMs) {
        return 0;
      }
      return this.firstAvailableIndexGated();
    }
    if (now - this.gateCheckedAt < this.cooldownMs && !this.gateVerdict) {
      // Still gated: start at the serving standby instead of the primary.
      return this.firstAvailableIndexAfter(0, now);
    }
    // Fence standby writes at the handoff boundary: once the gate proves
    // catch-up against the standby journal head sampled inside the gate,
    // any standby write that commits afterwards would be stranded (new
    // traffic goes to primary; sync then sources from primary). There is
    // no cross-connection fence available to this in-process pool, so
    // the gate callback is responsible for sampling the head as its LAST
    // proof step and the pool re-checks immediately after it returns:
    // if the serving hop changed under us, stay gated. A write racing
    // inside that final re-check remains a documented residual risk
    // (see docs/database-failover.md) - closing it fully needs a
    // standby-side write fence, which is tracked as future work.
    const servingIndexBefore = this.firstAvailableIndexAfter(0, now);
    const servingBackend = this.hops[servingIndexBefore].backend;
    this.gateCheckedAt = now;
    const check = (async () => {
      let caughtUp = false;
      try {
        caughtUp = await this.primaryCaughtUp!(servingBackend);
      } catch {
        caughtUp = false;
      }
      if (caughtUp && this.firstAvailableIndexAfter(0, Date.now()) !== servingIndexBefore) {
        caughtUp = false;
      }
      this.gateVerdict = caughtUp;
      this.gateCheckedAt = Date.now();
      return caughtUp;
    })();
    this.gateInFlight = check;
    try {
      const caughtUp = await check;
      if (caughtUp) return 0;
      return this.firstAvailableIndexAfter(0, now);
    } finally {
      if (this.gateInFlight === check) this.gateInFlight = null;
    }
  }

  /** First available hop strictly after `index`, or the last hop. */
  private firstAvailableIndexAfter(index: number, now: number = Date.now()): number {
    for (let i = index + 1; i < this.hops.length; i += 1) {
      if (this.hops[i].factory !== null && now >= this.hops[i].downUntil) return i;
    }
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
    // A quota-dead hop cannot recover until the allowance resets, so park it
    // far longer than a plain connection blip - the short re-probe otherwise
    // lands a doomed dial on a real request every cooldown window.
    const cooldownMs = isQuotaExhaustionError(error) ? this.quotaCooldownMs : this.cooldownMs;
    hop.downUntil = Date.now() + cooldownMs;
    this.recordError(hop.backend, error);
    const hasNext = this.hops.slice(index + 1).some(next => next.factory !== null);
    const label = hop.backend === "primary" ? "Primary" : `Standby ${hop.backend}`;
    const action = hasNext ? "trying the next hop" : "no hop left after it";
    console.warn(
      `[Database] ${label} unreachable, ${action} for ~${Math.round(
        cooldownMs / 1000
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
    return this.gatedActiveBackend;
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
   * the answer and is thrown straight away. A lagging standby's
   * undefined-column error (42703) counts as transient here (see the code
   * list above), so a schema-drifted hop is skipped - and marked down for
   * the cooldown - instead of poisoning every query that reaches it.
   */
  private async run<T>(operation: (pool: PoolLike) => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let index = await this.firstAvailableIndexGated(); index < this.hops.length; index += 1) {
      if (!this.hops[index].factory) continue;
      try {
        const result = await operation(this.poolAt(index));
        this.markUp(index);
        return result;
      } catch (error) {
        if (!isFailoverWorthyDatabaseError(error)) throw error;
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
