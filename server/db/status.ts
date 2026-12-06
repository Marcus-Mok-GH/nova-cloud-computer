/**
 * Database status for the admin console.
 *
 * `/api/health` answers "is the app serving?" for the world, which means it
 * only names the backend a request would land on. The operator needs the whole
 * chain: which database is serving, which configured hops are down (and why),
 * and whether the reconciliation state between the primary and the standby is
 * still fresh. That detail is admin-only, because the hostnames in it describe
 * the infrastructure.
 *
 * Two layers, deliberately separate:
 *  - the ROUTING view comes from the pool's in-memory bookkeeping, read with no
 *    I/O at all, so rendering the admin page cannot wake a suspended Neon
 *    compute or spend a connection;
 *  - the REACHABILITY view is an explicit `probe` request that dials each
 *    configured hop once. Suspended free-plan computes count as downtime
 *    spend, so it never happens implicitly on a page load.
 */

import pg from "pg";
import { getActiveBackend, getBackendStates, resolveSsl } from "./core";
import type { FailoverBackend, FailoverBackendState } from "./failover";

const PROBE_TIMEOUT_MS = 4_000;

export type DatabaseBackendStatus = FailoverBackendState & {
  /** Whether the pool currently routes new work to this hop. */
  active: boolean;
  /** Host only - never the full connection string, which carries credentials. */
  host: string | null;
  /** Filled in only for an explicit probe request. */
  probe: {
    reachable: boolean;
    latencyMs: number;
    error: string | null;
  } | null;
};

export type DatabaseReconciliationStatus = {
  /** `NOVA_DB_RECONCILE=on` - without it nothing reconciles after a failback. */
  enabled: boolean;
  /** Every `db_reconciliation_state` row visible from the active database. */
  roles: Array<{ role: string; epoch: number; lastVerifiedAt: string }>;
  readError: string | null;
};

export type DatabaseStatus = {
  activeBackend: FailoverBackend;
  /** True when more than one hop is configured, i.e. failover can actually happen. */
  failoverAvailable: boolean;
  backends: DatabaseBackendStatus[];
  reconciliation: DatabaseReconciliationStatus;
};

/** Connection strings for the configured chain, in failover order. */
function configuredUrls(): Array<{ backend: FailoverBackend; url: string }> {
  const entries: Array<{ backend: FailoverBackend; url: string | undefined }> = [
    {
      backend: "primary",
      url: process.env.DATABASE_URL?.trim() || process.env.DATABASE_URL_UNPOOLED?.trim(),
    },
    { backend: "backup", url: process.env.BACKUP_DATABASE_URL?.trim() },
    { backend: "backup2", url: process.env.BACKUP2_DATABASE_URL?.trim() },
  ];
  return entries.filter(
    (entry): entry is { backend: FailoverBackend; url: string } =>
      Boolean(entry.url)
  );
}

/** The host of a connection string, with no user, password or database name. */
export function hostOf(connectionString: string): string | null {
  try {
    const url = new URL(connectionString);
    return url.hostname || null;
  } catch {
    return null;
  }
}

async function probeConnection(
  url: string
): Promise<{ reachable: boolean; latencyMs: number; error: string | null }> {
  const startedAt = Date.now();
  if (!url) {
    // No connection string means there is nothing to dial - and an empty one
    // would silently point `pg` at localhost, which is never the answer.
    return { reachable: false, latencyMs: 0, error: "No connection string configured." };
  }
  if (hostOf(url) === null) {
    // A malformed URL would make `pg` fall back to its own defaults (localhost),
    // so "unknowable" must be reported as unreachable rather than as success.
    return { reachable: false, latencyMs: 0, error: "Invalid connection string." };
  }
  const client = new pg.Client({
    connectionString: url,
    ssl: resolveSsl(url),
    // A one-shot `select 1` needs only a connect bound; a session-level
    // statement timeout from the app pool would just be dead weight here.
    connectionTimeoutMillis: PROBE_TIMEOUT_MS,
    application_name: "nova-cloud-computer-admin-probe",
  });
  try {
    await client.connect();
    await client.query("select 1");
    return { reachable: true, latencyMs: Date.now() - startedAt, error: null };
  } catch (error) {
    return {
      reachable: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function readReconciliation(): Promise<DatabaseReconciliationStatus> {
  const enabled = (process.env.NOVA_DB_RECONCILE ?? "").trim().toLowerCase() === "on";
  // Imported lazily so this module stays usable (and testable) without a
  // configured database - the `../db` barrel opens its pool on first use.
  const { getDb } = await import("../db");
  const db = await getDb().catch(() => null);
  if (!db) {
    return { enabled, roles: [], readError: "No database configured." };
  }
  try {
    const { sql } = await import("drizzle-orm");
    const result = (await db.execute(
      sql`select database_role, epoch, last_verified_at from db_reconciliation_state`
    )) as unknown as {
      rows?: Array<{
        database_role: string;
        epoch: number;
        last_verified_at: string | Date;
      }>;
    };
    const rows = result.rows ?? [];
    return {
      enabled,
      roles: rows.map(row => ({
        role: row.database_role,
        epoch: Number(row.epoch),
        lastVerifiedAt: new Date(row.last_verified_at).toISOString(),
      })),
      readError: null,
    };
  } catch (error) {
    // A missing relation (an instance that never reconciled) is a normal state,
    // not an outage - report it as a note rather than failing the whole panel.
    return {
      enabled,
      roles: [],
      readError: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Full database status for the admin console.
 *
 * `probe` dials every configured hop; leave it off for the cheap routing view.
 */
export async function getDatabaseStatus(
  options: { probe?: boolean } = {}
): Promise<DatabaseStatus> {
  const urls = configuredUrls();
  const hostFor = (backend: FailoverBackend) =>
    hostOf(urls.find(entry => entry.backend === backend)?.url ?? "");
  const states = getBackendStates();
  const activeBackend = getActiveBackend();

  const backends: DatabaseBackendStatus[] = await Promise.all(
    states.map(async state => ({
      ...state,
      active: state.backend === activeBackend,
      host: hostFor(state.backend),
      probe: options.probe
        ? await probeConnection(
            urls.find(entry => entry.backend === state.backend)?.url ?? ""
          )
        : null,
    }))
  );

  return {
    activeBackend,
    failoverAvailable: urls.length > 1,
    backends,
    reconciliation: await readReconciliation(),
  };
}

export type ReplicationStream = {
  /** Slot name, e.g. `nova_neon_slot`. */
  slot: string;
  /** The subscription's `application_name`; null when nothing is attached. */
  applicationName: string | null;
  /** walsender state (`streaming`, `idle`, `catchup`, ...); null when the slot is inactive. */
  state: string | null;
  /** Whether a walsender is currently attached to the slot. */
  active: boolean;
  /** `pg_stat_replication.replay_lag` as text; null when not streaming. */
  lag: string | null;
};

export type ReplicationStatus = {
  streams: ReplicationStream[];
  readError: string | null;
};

/**
 * Logical-replication streams visible from the ACTIVE database: which standbys
 * are attached, their walsender state, and how far behind each one replays.
 * This is what the developer-only Dev menu in the top bar reads.
 *
 * Neon's own slots (`wal_proposer_slot`, `wal_retention_slot`) are provider
 * plumbing rather than our main-to-standby replication, so they are filtered
 * out - otherwise every render would report two streams nobody created.
 * Catalog reads only, but still lazily imported like `readReconciliation`
 * so tests can stub `../db`.
 */
export async function getReplicationStatus(): Promise<ReplicationStatus> {
  const { getDb } = await import("../db");
  const db = await getDb().catch(() => null);
  if (!db) {
    return { streams: [], readError: "No database configured." };
  }
  try {
    const { sql } = await import("drizzle-orm");
    const result = (await db.execute(sql`
      select s.slot_name as slot,
             s.active as active,
             r.application_name as "applicationName",
             r.state as state,
             r.replay_lag::text as lag
      from pg_replication_slots s
      left join pg_stat_replication r on r.pid = s.active_pid
      where s.slot_name not in ('wal_proposer_slot', 'wal_retention_slot')
      order by s.slot_name
    `)) as unknown as {
      rows?: Array<{
        slot: string;
        active: boolean;
        applicationName: string | null;
        state: string | null;
        lag: string | null;
      }>;
    };
    return {
      streams: (result.rows ?? []).map(row => ({
        slot: row.slot,
        applicationName: row.applicationName ?? null,
        state: row.state ?? null,
        active: Boolean(row.active),
        lag: row.lag ?? null,
      })),
      readError: null,
    };
  } catch (error) {
    // A permission or relation failure is reported as data, matching
    // `readReconciliation`: the menu should say WHY it is empty, not throw.
    return {
      streams: [],
      readError: error instanceof Error ? error.message : String(error),
    };
  }
}
