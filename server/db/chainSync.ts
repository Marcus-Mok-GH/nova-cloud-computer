import { isTransientDatabaseError } from "./failover";
import { isUniqueViolation } from "./pgErrors";

/**
 * Chain-wide runtime sync: the serving database is the source of truth, and
 * every other reachable hop is kept current with it while the app runs.
 *
 * How it works:
 *  - Every hop carries a change journal (`db_sync_journal`). AFTER-row
 *    triggers on every user table append one entry per row change, in the
 *    same transaction as the change itself, so the journal can never miss
 *    or reorder a committed write. The triggers are installed by
 *    `ensureChainSyncSchema` (idempotent) and are deliberately dumb: they
 *    fire on whichever database is serving, and on no other.
 *  - A sync worker (started from `core.ts`) periodically replays the
 *    serving database's journal to each other reachable hop, in seq order,
 *    grouped so parent rows land before child rows. Each target records
 *    its cursor (`db_sync_state.last_applied_seq`) in the same transaction
 *    as the replayed batch, so a crash mid-batch replays idempotently
 *    (upserts by primary key) instead of losing rows.
 *  - When a hop comes back after being unreachable (quota reset, outage),
 *    its journal cursor is behind - or the serving journal has been pruned
 *    past it - so the worker falls back to a full catch-up sweep for that
 *    hop: every table is reconciled value-by-value (newer row wins by
 *    updatedAt/createdAt, missing rows inserted, rows the source deleted
 *    removed once the source's delete is known - see `sweepTable`), then
 *    sequences are reset and the cursor is pinned to the serving
 *    journal's head.
 *  - Failback gating: the failover pool asks `isPrimaryCaughtUp` before
 *    routing back to a recovered primary. While the primary is behind the
 *    serving standby (journal lag or an unfinished sweep), the pool keeps
 *    serving from the standby and the worker catches the primary up; only
 *    then does traffic return. After the monthly cycle resets quotas the
 *    previous month's serving database therefore syncs itself to every
 *    other database first, and the primary resumes serving last - with no
 *    data loss and no manual dump/load.
 *
 * Deletes: the journal records DELETEs with their primary key, so deletes
 * made on the serving database propagate during replay. During a sweep,
 * a row present only on the target is deleted when the source provably
 * once had it (its journal contains the key) or when the source table is
 * empty; otherwise it is left alone - a sweep never destroys a row the
 * source merely has not seen yet (e.g. written on the target while it was
 * briefly serving, which the epoch rules in `reconciliation.ts` govern).
 *
 * Excluded from journaling: `db_sync_journal` / `db_sync_state` themselves
 * (sync bookkeeping must not replicate as user data), the migration ledger
 * schema, and the legacy `db_reconciliation_state` (kept for the admin
 * console; chain sync supersedes it for data movement).
 */

export type SyncClient = {
  query: (
    text: string,
    params?: unknown[]
  ) => Promise<{ rows: Record<string, unknown>[] }>;
};

/**
 * A sync client that can pin one connection for a transaction. The worker
 * checks out a dedicated `pg.Client` per target per tick so batch replay
 * is atomic; plain query-only clients (tests, read paths) simply run
 * statement-by-statement.
 */
export type SyncTransactionalClient = SyncClient & {
  begin: () => Promise<void>;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
};

export type ChainSyncHop = {
  backend: string;
  client: SyncClient;
};

export type ReplayResult = {
  backend: string;
  applied: number;
  cursor: number;
  /** True when the target needed a full sweep instead of journal replay. */
  swept: boolean;
};

export type ChainSyncStatus = {
  enabled: boolean;
  serving: string | null;
  targets: Array<{
    backend: string;
    epoch: number;
    /** Which serving hop this target's cursor was advanced against. */
    originBackend: string;
    lastAppliedSeq: number;
    journalHead: number | null;
    lag: number | null;
    lastSyncAt: string | null;
    lastError: string | null;
    caughtUp: boolean;
  }>;
};

const JOURNAL_TABLE = "db_sync_journal";
const STATE_TABLE = "db_sync_state";
const TRIGGER_PREFIX = "nova_sync_journal_";
const JOURNAL_FUNCTION = "nova_sync_journal_fn";

/** Tables that never journal: sync bookkeeping and legacy role state. */
const EXCLUDED_TABLES = new Set([
  JOURNAL_TABLE,
  STATE_TABLE,
  "db_sync_tombstone",
  "db_reconciliation_state",
]);

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** `NOVA_DB_CHAIN_SYNC=off` disables the worker; anything else leaves it on. */
export function chainSyncEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (env.NOVA_DB_CHAIN_SYNC ?? "").trim().toLowerCase() !== "off";
}

/** Replay cadence for the long-running server loop. */
export function chainSyncIntervalMsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): number {
  const parsed = Number.parseInt(env.NOVA_DB_SYNC_INTERVAL_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 15_000;
}

/** Journal rows replayed per batch (one transaction per target per batch). */
const REPLAY_BATCH_SIZE = 500;

/**
 * Batches replayed per target per tick. Bounding the work keeps one busy
 * target from starving the rest of the chain when writes arrive faster
 * than replay applies them; the next tick picks up where this one stopped.
 */
export const MAX_REPLAY_BATCHES_PER_TARGET = 4;

/**
 * Commit-order safety lag. Journal `seq` values are identity allocations
 * made when the trigger fires, NOT at commit: transaction A can allocate
 * seq 11 and stay open while transaction B allocates seq 12 and commits.
 * Replaying B and advancing the cursor to 12 would permanently skip A
 * when it commits. Holding back entries whose `changed_at` is younger
 * than this lag (writer-transaction start time) makes that window
 * vanishingly small for Nova's short app transactions - by the next tick
 * the older transaction has committed and both entries replay in order.
 * A transaction held open longer than the lag remains a known residual
 * risk (see docs/database-failover.md); no identity-ordered journal can
 * fully close it without commit-ordered sequencing.
 */
export const JOURNAL_REPLAY_LAG_MS = 5_000;

/** Journal rows kept on the serving database before pruning kicks in. */
const JOURNAL_RETENTION_ROWS = 200_000;

type TableMeta = {
  name: string;
  pkColumns: string[];
  columns: string[];
  timestampColumns: string[];
  /** Tables this table's foreign keys point at (parents), for ordering. */
  references: string[];
  /** FK columns pointing at this same table (parentId -> id style). */
  selfReferences: Array<{ column: string; referencedColumn: string }>;
};

async function listUserTables(client: SyncClient): Promise<TableMeta[]> {
  const tables = await client.query(
    `SELECT t.table_name AS name,
            COALESCE(array_agg(k.column_name ORDER BY k.ordinal_position)
                     FILTER (WHERE k.column_name IS NOT NULL), '{}') AS pk
     FROM information_schema.tables t
     LEFT JOIN information_schema.key_column_usage k
       ON k.table_name = t.table_name
      AND k.table_schema = 'public'
      AND k.constraint_name IN (
        SELECT tc.constraint_name
        FROM information_schema.table_constraints tc
        WHERE tc.table_name = t.table_name
          AND tc.table_schema = 'public'
          AND tc.constraint_type = 'PRIMARY KEY'
      )
     WHERE t.table_schema = 'public'
       AND t.table_type = 'BASE TABLE'
     GROUP BY t.table_name`
  );
  const tableKeys = tables.rows
    .map(row => ({
      name: String(row.name),
      // `pg` returns text[] aggregates as Postgres literals unless a custom
      // parser is registered; parse both array shapes before testing PKs.
      pkColumns: parseTextArray(row.pk),
    }))
    .filter(table => !EXCLUDED_TABLES.has(table.name) && table.pkColumns.length > 0);
  if (tableKeys.length === 0) return [];

  const tableNames = tableKeys.map(table => table.name);
  // Pull all column and FK metadata in two set-based reads rather than three
  // sequential queries per table. Cold Vercel instances used to pay hundreds
  // of serial catalog round trips before the first API handler could run.
  const [columnsResult, foreignKeysResult] = await Promise.all([
    client.query(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])
       ORDER BY table_name, ordinal_position`,
      [tableNames]
    ),
    client.query(
      `SELECT child.relname AS table_name,
              parent.relname AS ref_table,
              child_column.attname AS column_name,
              parent_column.attname AS referenced_column
       FROM pg_constraint AS fk
       JOIN pg_class AS child ON child.oid = fk.conrelid
       JOIN pg_namespace AS child_namespace ON child_namespace.oid = child.relnamespace
       JOIN pg_class AS parent ON parent.oid = fk.confrelid
       CROSS JOIN LATERAL generate_subscripts(fk.conkey, 1) AS key_positions(idx)
       JOIN pg_attribute AS child_column
         ON child_column.attrelid = fk.conrelid
        AND child_column.attnum = fk.conkey[key_positions.idx]
       JOIN pg_attribute AS parent_column
         ON parent_column.attrelid = fk.confrelid
        AND parent_column.attnum = fk.confkey[key_positions.idx]
       WHERE fk.contype = 'f'
         AND child_namespace.nspname = 'public'
         AND child.relname = ANY($1::text[])`,
      [tableNames]
    ),
  ]);

  return buildTableMetadata(
    tableKeys,
    columnsResult.rows,
    foreignKeysResult.rows
  );
}

export function buildTableMetadata(
  tableKeys: Array<{ name: string; pkColumns: string[] }>,
  columnRows: Array<Record<string, unknown>>,
  foreignKeyRows: Array<Record<string, unknown>>
): TableMeta[] {
  const tableNames = tableKeys.map(table => table.name);
  const columnsByTable = new Map(tableNames.map(name => [name, [] as string[]]));
  for (const row of columnRows) {
    columnsByTable.get(String(row.table_name))?.push(String(row.column_name));
  }
  const referencesByTable = new Map(
    tableNames.map(name => [name, new Set<string>()])
  );
  const selfReferencesByTable = new Map(
    tableNames.map(name => [name, [] as TableMeta["selfReferences"]])
  );
  for (const row of foreignKeyRows) {
    const name = String(row.table_name);
    const refTable = String(row.ref_table);
    if (refTable === name) {
      selfReferencesByTable.get(name)?.push({
        column: String(row.column_name),
        referencedColumn: String(row.referenced_column),
      });
    } else {
      referencesByTable.get(name)?.add(refTable);
    }
  }

  return tableKeys
    .map(({ name, pkColumns }) => {
      const columns = columnsByTable.get(name) ?? [];
      return {
        name,
        pkColumns,
        columns,
        timestampColumns: columns.filter(
          column => column === "updatedAt" || column === "createdAt" || column === "receivedAt"
        ),
        references: Array.from(
          referencesByTable.get(name) ?? new Set<string>()
        ),
        selfReferences: selfReferencesByTable.get(name) ?? [],
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Parses a Postgres text[] value in either JS-array or literal form. */
function parseTextArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  // Split on top-level commas, honouring double-quoted elements.
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quoted) {
      if (ch === "\\" && i + 1 < inner.length) { current += inner[i + 1]; i += 1; }
      else if (ch === '"') quoted = false;
      else current += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      out.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

/**
 * Topological order over the FK graph: parents before children. Tables in a
 * reference cycle (or self-referencing) keep alphabetical order relative to
 * each other - Postgres FKs between them are the app's problem, exactly as
 * they are for a fresh restore.
 */
function fkOrder(metas: TableMeta[]): TableMeta[] {
  const byName = new Map(metas.map(m => [m.name, m]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (name: string): number => {
    const cached = depth.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) return 0; // cycle: break arbitrarily
    visiting.add(name);
    const meta = byName.get(name);
    let value = 0;
    if (meta) {
      for (const ref of meta.references) {
        if (ref === name || !byName.has(ref)) continue;
        value = Math.max(value, depthOf(ref) + 1);
      }
    }
    visiting.delete(name);
    depth.set(name, value);
    return value;
  };
  return [...metas].sort((a, b) => depthOf(a.name) - depthOf(b.name) || a.name.localeCompare(b.name));
}

/** Reverse of `fkOrder` (children first) - the safe order for deletes. */
function fkReverseOrder(metas: TableMeta[]): TableMeta[] {
  return [...fkOrder(metas)].reverse();
}

/**
 * Orders rows of ONE self-referencing table so parents land before their
 * children. Table-level FK rank cannot express this: coalescing keeps a
 * parent's FINAL journal sequence, so "insert parent, insert child, update
 * parent" would sort the child first and trip the immediate FK on a
 * target that has neither row. Rows whose parent is not in the batch (or
 * already on the target) keep their relative order; cycles fall back to
 * input order so a genuinely cyclic batch still attempts (and fails
 * atomically) instead of looping here.
 */
function orderBySelfDependency<T extends Record<string, unknown>>(
  rows: T[],
  meta: TableMeta,
  keyOf: (row: T) => string
): T[] {
  if (!meta.selfReferences.length || rows.length < 2) return rows;
  const present = new Map(rows.map(r => [keyOf(r), r]));
  const ordered: T[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();
  const visit = (row: T) => {
    const key = keyOf(row);
    if (done.has(key) || visiting.has(key)) return;
    visiting.add(key);
    for (const ref of meta.selfReferences) {
      const parentVal = row[ref.column];
      if (parentVal === null || parentVal === undefined) continue;
      const parentProbe: Record<string, unknown> = {
        [ref.referencedColumn]: parentVal,
      };
      // The referenced column is part of this table's key in every
      // self-referencing shape Nova has (parentId -> id); match parents by
      // their full key when the probe can build one, else by the single
      // referenced value.
      const parentKey =
        meta.pkColumns.length === 1 && meta.pkColumns[0] === ref.referencedColumn
          ? keyOf(parentProbe as T)
          : null;
      const parent =
        parentKey !== null
          ? present.get(parentKey)
          : rows.find(r => String(r[ref.referencedColumn]) === String(parentVal));
      if (parent && parent !== row) visit(parent);
    }
    visiting.delete(key);
    done.add(key);
    ordered.push(row);
  };
  for (const row of rows) visit(row);
  return ordered.length === rows.length ? ordered : rows;
}

/**
 * Value equality for sweep comparisons. Timestamps are NOT a content
 * version: several app updates change columns without touching updatedAt
 * (workspace sandbox refs), and agent_emails updates claim fields while
 * createdAt stays fixed. Comparing normalized values column-by-column is
 * the only sweep skip that cannot silently strand a divergent row.
 */
function rowsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  columns: string[]
): boolean {
  for (const col of columns) {
    if (!valuesEqual(a[col], b[col])) return false;
  }
  return true;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null);
  }
  if (a instanceof Date || b instanceof Date) {
    const ta = a instanceof Date ? a.getTime() : new Date(String(a)).getTime();
    const tb = b instanceof Date ? b.getTime() : new Date(String(b)).getTime();
    return !Number.isNaN(ta) && ta === tb;
  }
  if (typeof a === "object" || typeof b === "object") {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  // JSONB round-trips numbers as numbers but drivers may hand back numeric
  // strings for bigint columns; compare those numerically when both parse.
  if (typeof a === "string" && typeof b === "string") return a === b;
  return String(a) === String(b);
}

/**
 * Creates the journal/state tables and (re)installs the capture triggers on
 * one hop. Idempotent and safe to run on every boot and every tick: trigger
 * DDL is skipped when the trigger already exists with the right shape.
 * Must run before that hop can serve writes, so the journal never gaps.
 */
export async function ensureChainSyncSchema(
  client: SyncClient
): Promise<void> {
  await client.query(
    `CREATE TABLE IF NOT EXISTS "${JOURNAL_TABLE}" (
       "seq" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       "table_name" varchar(128) NOT NULL,
       "op" varchar(8) NOT NULL,
       "pk_json" jsonb NOT NULL,
       "row_json" jsonb,
       "changed_at" timestamp with time zone NOT NULL DEFAULT now()
     )`
  );
  await client.query(
    `CREATE INDEX IF NOT EXISTS "db_sync_journal_seq_idx" ON "${JOURNAL_TABLE}" ("seq")`
  );
  await client.query(
    `CREATE TABLE IF NOT EXISTS "${STATE_TABLE}" (
       "backend" varchar(32) PRIMARY KEY,
       "epoch" integer NOT NULL DEFAULT 0,
       "origin_backend" varchar(32) NOT NULL DEFAULT '',
       "last_applied_seq" bigint NOT NULL DEFAULT 0,
       "last_sync_at" timestamp with time zone,
       "last_error" text,
       "updated_at" timestamp with time zone NOT NULL DEFAULT now()
     )`
  );
  // Older installs (pre-origin column) gain the column in place.
  await client.query(
    `ALTER TABLE "${STATE_TABLE}" ADD COLUMN IF NOT EXISTS "origin_backend" varchar(32) NOT NULL DEFAULT ''`
  );
  // `initialized` distinguishes "target has completed a sweep (or a replay
  // from a journal that provably started at seq 1)" from "cursor happens
  // to be 0 because nothing has ever synced". Without it, a fresh target
  // against a serving hop whose journal is still empty would be recorded
  // as caught up at cursor 0 while holding none of the source's rows -
  // and rows written before triggers existed would never be copied.
  await client.query(
    `ALTER TABLE "${STATE_TABLE}" ADD COLUMN IF NOT EXISTS "initialized" boolean NOT NULL DEFAULT false`
  );
  // Durable deletion tombstones: one row per (table, pk) ever deleted on
  // this hop. Journal pruning must never discard the only proof a later
  // sweep needs to remove a deleted row from a lagging target, so DELETE
  // proof lives here independently of the replay window.
  await client.query(
    `CREATE TABLE IF NOT EXISTS "db_sync_tombstone" (
       "table_name" varchar(128) NOT NULL,
       "pk_json" jsonb NOT NULL,
       "deleted_at" timestamp with time zone NOT NULL DEFAULT now(),
       PRIMARY KEY ("table_name", "pk_json")
     )`
  );
  await client.query(`
    CREATE OR REPLACE FUNCTION public.${quoteIdent(JOURNAL_FUNCTION)}()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $fn$
    DECLARE
      pk jsonb := '{}'::jsonb;
      col text;
      pkcols text[];
      rec record;
    BEGIN
      -- TG_ARGV arrives as text arguments; a single comma-joined argument
      -- is the installed shape, but accept a pre-split array too so an
      -- older trigger definition cannot break capture.
      IF TG_NARGS = 1 AND TG_ARGV[0] LIKE '%,%' THEN
        pkcols := string_to_array(TG_ARGV[0], ',');
      ELSE
        SELECT array_agg(a ORDER BY ord) INTO pkcols
        FROM unnest(TG_ARGV) WITH ORDINALITY AS t(a, ord);
      END IF;
      -- Replay suppression: the sync worker sets this transaction-local
      -- flag while applying replicated rows, so a target's journal only
      -- ever records changes that originated on that target while it was
      -- serving. Without this, replay would journal itself on every hop
      -- and the chain would echo changes forever.
      IF current_setting('nova.chain_sync_replay', true) = 'on' THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
      END IF;
      rec := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
      FOREACH col IN ARRAY pkcols LOOP
        pk := pk || jsonb_build_object(col, (to_jsonb(rec) -> col));
      END LOOP;
      INSERT INTO public.${quoteIdent(JOURNAL_TABLE)}
        ("table_name", "op", "pk_json", "row_json")
      VALUES (
        TG_TABLE_NAME,
        TG_OP,
        pk,
        CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END
      );
      IF TG_OP = 'DELETE' THEN
        INSERT INTO public."db_sync_tombstone" ("table_name", "pk_json")
        VALUES (TG_TABLE_NAME, pk)
        ON CONFLICT DO NOTHING;
      END IF;
      RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END;
    $fn$`);
  const tables = await listUserTables(client);
  if (tables.length === 0) return;

  // Read the installed triggers in one catalog round trip. The previous
  // per-table lookup added a network RTT for every public table on cold start.
  const existing = await client.query(
    `SELECT c.relname AS table_name, t.tgname AS trigger_name
     FROM pg_trigger AS t
     JOIN pg_class AS c ON c.oid = t.tgrelid
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = ANY($1::text[])
       AND t.tgname = ANY($2::text[])`,
    [tables.map(table => table.name), tables.map(table => TRIGGER_PREFIX + table.name)]
  );
  const existingTriggers = new Set(
    existing.rows.map(row => `${String(row.table_name)}\u0000${String(row.trigger_name)}`)
  );
  const triggerDdl: string[] = [];
  for (const table of tables) {
    const trigger = TRIGGER_PREFIX + table.name;
    if (existingTriggers.has(`${table.name}\u0000${trigger}`)) continue;
    const pkArg = quoteLiteral(table.pkColumns.join(","));
    triggerDdl.push(
      `DROP TRIGGER IF EXISTS ${quoteIdent(trigger)} ON public.${quoteIdent(table.name)}`,
      `CREATE TRIGGER ${quoteIdent(trigger)}
       AFTER INSERT OR UPDATE OR DELETE ON public.${quoteIdent(table.name)}
       FOR EACH ROW EXECUTE FUNCTION public.${quoteIdent(JOURNAL_FUNCTION)}(${pkArg})`
    );
  }
  // With no parameter array, node-postgres uses simple-query mode, allowing
  // the independent idempotent trigger statements to share one round trip.
  if (triggerDdl.length > 0) await client.query(triggerDdl.join(";\n"));
}

/** Installs capture across independent connected hops without serial RTTs. */
export async function ensureChainSyncSchemas(
  hops: ChainSyncHop[],
  schemaReadyFor: Set<string>,
  onHopError: (backend: string, error: unknown) => void
): Promise<void> {
  await Promise.all(hops.map(async hop => {
    if (schemaReadyFor.has(hop.backend)) return;
    try {
      await ensureChainSyncSchema(hop.client);
      schemaReadyFor.add(hop.backend);
    } catch (error) {
      onHopError(hop.backend, error);
    }
  }));
}

type JournalEntry = {
  seq: number;
  tableName: string;
  op: string;
  pk: Record<string, unknown>;
  row: Record<string, unknown> | null;
  changedAt: string | null;
};

async function readJournal(
  source: SyncClient,
  afterSeq: number,
  limit: number
): Promise<JournalEntry[]> {
  const result = await source.query(
    `SELECT "seq", "table_name", "op", "pk_json", "row_json", "changed_at"
     FROM "${JOURNAL_TABLE}" WHERE "seq" > $1 ORDER BY "seq" ASC LIMIT $2`,
    [afterSeq, limit]
  );
  return result.rows.map(row => ({
    seq: Number(row.seq),
    tableName: String(row.table_name),
    op: String(row.op),
    pk: parseJson(row.pk_json),
    row: row.row_json == null ? null : parseJson(row.row_json),
    changedAt: row.changed_at == null ? null : String(row.changed_at),
  }));
}

/**
 * Highest journal seq that is safe to treat as a commit boundary: the
 * largest seq whose entry (and everything before it) is older than the
 * replay lag. Entries inside the lag window may belong to transactions
 * that allocated earlier seqs but have not committed yet, so neither
 * replay nor the failback gate may advance past them this tick.
 * Returns null when the oldest pending entry is still inside the lag
 * window (nothing is provably safe beyond the caller's cursor).
 */
async function journalSafeHead(
  source: SyncClient,
  afterSeq: number,
  lagMs: number = JOURNAL_REPLAY_LAG_MS
): Promise<number | null> {
  // Contiguity is essential: seqs are allocated at INSERT time inside the
  // writing transaction, so a later seq can be OLDER (already committed)
  // while an earlier seq is still in flight. `max(seq) WHERE old` would
  // jump over that in-flight entry and permanently skip it. Instead find
  // the FIRST entry still inside the lag window and stop before it.
  const result = await source.query(
    `SELECT min("seq") AS first_lagged FROM "${JOURNAL_TABLE}"
     WHERE "seq" > $1
       AND "changed_at" > now() - ($2::double precision * interval '1 millisecond')`,
    [afterSeq, lagMs]
  );
  const firstLagged = result.rows[0]?.first_lagged;
  if (firstLagged !== null && firstLagged !== undefined) {
    return Number(firstLagged) - 1;
  }
  // Nothing is lagged: every entry after `afterSeq` is safe. Return the
  // journal head so callers can bound their prefix by it.
  return journalHead(source);
}

function parseJson(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object") return value as Record<string, unknown>;
  return JSON.parse(String(value)) as Record<string, unknown>;
}

async function journalHead(client: SyncClient): Promise<number> {
  const result = await client.query(
    `SELECT COALESCE(max("seq"), 0) AS head FROM "${JOURNAL_TABLE}"`
  );
  return Number(result.rows[0]?.head ?? 0);
}

async function journalMinSeq(client: SyncClient): Promise<number> {
  const result = await client.query(
    `SELECT COALESCE(min("seq"), 0) AS min FROM "${JOURNAL_TABLE}"`
  );
  return Number(result.rows[0]?.min ?? 0);
}

type CursorState = { cursor: number; originBackend: string; initialized: boolean };

async function readCursorState(
  client: SyncClient,
  backend: string
): Promise<CursorState> {
  const result = await client.query(
    `SELECT "last_applied_seq", "origin_backend", "initialized" FROM "${STATE_TABLE}" WHERE "backend" = $1`,
    [backend]
  );
  const row = result.rows[0];
  return row
    ? {
        cursor: Number(row.last_applied_seq),
        originBackend: String(row.origin_backend ?? ""),
        initialized: row.initialized === true || row.initialized === "t",
      }
    : { cursor: 0, originBackend: "", initialized: false };
}

async function readCursor(client: SyncClient, backend: string): Promise<number> {
  return (await readCursorState(client, backend)).cursor;
}

/**
 * Mirrors a target's cursor onto the SERVING hop's state table (keyed by
 * the target's backend name), so the admin status can be rendered from
 * the serving database alone without dialing suspended fallbacks. The
 * mirror is advisory only: authoritative cursors live on each target,
 * and the failback gate never trusts the mirror.
 */
async function recordCursorMirror(
  serving: SyncClient,
  targetBackend: string,
  cursor: number,
  error: string | null,
  originBackend: string
): Promise<void> {
  await recordCursor(serving, targetBackend, cursor, error, originBackend);
}

async function recordCursor(
  client: SyncClient,
  backend: string,
  cursor: number,
  error: string | null,
  originBackend = "",
  initializedFlag?: boolean
): Promise<void> {
  // Monotonic cursor: a stale process/instance must never lower a cursor
  // another instance already advanced. `initialized` is set ONLY by a
  // completed sweep or a replay that provably started at the journal's
  // first seq (callers pass `initializedFlag` explicitly); an ordinary
  // replay batch or an error record must never flip it, or a target that
  // was seeded with a bare cursor row could certify itself caught up
  // without ever holding a sweep of the source's rows.
  const initialized = initializedFlag ?? false;
  await client.query(
    `INSERT INTO "${STATE_TABLE}" ("backend", "origin_backend", "last_applied_seq", "initialized", "last_sync_at", "last_error", "updated_at")
     VALUES ($1, $4, $2, COALESCE($5, false), now(), $3, now())
     ON CONFLICT ("backend") DO UPDATE SET
       "origin_backend" = EXCLUDED."origin_backend",
       "last_applied_seq" = GREATEST("${STATE_TABLE}"."last_applied_seq", EXCLUDED."last_applied_seq"),
       "initialized" = "${STATE_TABLE}"."initialized" OR EXCLUDED."initialized",
       "last_sync_at" = now(),
       "last_error" = EXCLUDED."last_error",
       "updated_at" = now()`,
    [backend, cursor, error, originBackend, initialized]
  );
}

/** Bumps a hop's serving epoch; the newest epoch is the legitimate source. */
export async function recordServingEpoch(
  client: SyncClient,
  backend: string
): Promise<number> {
  const result = await client.query(
    `INSERT INTO "${STATE_TABLE}" ("backend", "epoch", "updated_at")
     VALUES ($1, 1, now())
     ON CONFLICT ("backend") DO UPDATE SET
       "epoch" = "${STATE_TABLE}"."epoch" + 1,
       "updated_at" = now()
     RETURNING "epoch"`,
    [backend]
  );
  return Number(result.rows[0]?.epoch ?? 1);
}

async function upsertJournalRow(
  target: SyncClient,
  meta: TableMeta,
  values: Record<string, unknown>
): Promise<void> {
  const cols = meta.columns.filter(c => c in values);
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
  const colList = cols.map(quoteIdent).join(", ");
  const setClause = cols
    .filter(c => !meta.pkColumns.includes(c))
    .map(c => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`)
    .join(", ");
  const conflict = meta.pkColumns.map(quoteIdent).join(", ");
  const sql = setClause
    ? `INSERT INTO public.${quoteIdent(meta.name)} (${colList}) VALUES (${placeholders})
       ON CONFLICT (${conflict}) DO UPDATE SET ${setClause}`
    : `INSERT INTO public.${quoteIdent(meta.name)} (${colList}) VALUES (${placeholders})
       ON CONFLICT (${conflict}) DO NOTHING`;
  await target.query(sql, cols.map(c => normalizeValue(values[c])));
}

async function deleteJournalRow(
  target: SyncClient,
  meta: TableMeta,
  pk: Record<string, unknown>
): Promise<void> {
  const where = meta.pkColumns
    .map((c, i) => `${quoteIdent(c)} = $${i + 1}`)
    .join(" AND ");
  await target.query(
    `DELETE FROM public.${quoteIdent(meta.name)} WHERE ${where}`,
    meta.pkColumns.map(c => normalizeValue(pk[c]))
  );
}

/**
 * JSONB round-trips values through text: numbers stay numbers, timestamps
 * become ISO strings (Postgres casts them back), bytea arrives base64-ish.
 * Buffer/bytea columns are the one lossy corner; the sweep compares with
 * the same normalization on both sides so it cannot diverge silently.
 */
function normalizeValue(value: unknown): unknown {
  if (value === undefined) return null;
  return value;
}

function pkKeyOf(pk: Record<string, unknown>, pkColumns: string[]): string {
  return pkColumns
    .map(c => {
      const v = pk[c];
      return v === null || v === undefined ? "\x00null" : `${typeof v}:${String(v)}`;
    })
    .join("\x01");
}

function rowTimeOf(values: Record<string, unknown>): number {
  let best = 0;
  for (const col of ["updatedAt", "createdAt", "receivedAt"]) {
    const v = values[col];
    if (v instanceof Date) best = Math.max(best, v.getTime());
    else if (typeof v === "string" || typeof v === "number") {
      const t = new Date(v).getTime();
      if (!Number.isNaN(t)) best = Math.max(best, t);
    }
  }
  return best;
}

/**
 * Applies one journal batch to a target inside a single transaction.
 * Ordering is FK-safe for the common shapes: inserts/updates run
 * parents-first (topological order over the FK graph, seq order within a
 * table), then deletes run children-first. A batch that still violates an
 * FK (e.g. a self-referencing cycle) rolls back whole - the cursor does
 * not advance - and the next tick retries; `syncTarget` then falls back
 * to a sweep after repeated failures instead of wedging forever.
 * Journal capture is suppressed for the batch transaction (see the
 * trigger function) so replay never echoes into the target's own journal.
 */
async function applyBatch(
  target: SyncClient & Partial<SyncTransactionalClient>,
  backend: string,
  originBackend: string,
  entries: JournalEntry[],
  metas: Map<string, TableMeta>
): Promise<void> {
  const transactional = typeof target.begin === "function";
  // Attempt 0 is the FK-safe order (upserts parents-first, then deletes
  // children-first). Attempt 1 flips to deletes-first and only runs when
  // attempt 0 failed with a unique violation: the delete-then-recreate
  // shape (delete file A, create file B reusing A's folder+name) cannot
  // be detected from journal payloads (DELETE carries no row image), but
  // a real 23505 against a row this batch deletes is exact evidence.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await applyBatchOnce(target, backend, originBackend, entries, metas, attempt === 1);
      return;
    } catch (error) {
      if (attempt === 0 && isUniqueViolation(error)) continue;
      throw error;
    }
  }
}

async function applyBatchOnce(
  target: SyncClient & Partial<SyncTransactionalClient>,
  backend: string,
  originBackend: string,
  entries: JournalEntry[],
  metas: Map<string, TableMeta>,
  deletesFirst: boolean
): Promise<void> {
  const transactional = typeof target.begin === "function";
  if (transactional) await target.begin!();
  try {
    if (transactional) {
      await target.query("SELECT set_config('nova.chain_sync_replay', 'on', true)");
    }
    const orderedMetas = fkOrder(Array.from(metas.values()));
    const rank = new Map(orderedMetas.map((m, i) => [m.name, i]));
    // Coalesce to the LAST change per (table, primary key): a delete
    // followed by a re-insert of the same key must land as the insert,
    // and an insert followed by a delete must land as the delete -
    // replaying both in any other grouping would resurrect or drop rows.
    // FK safety comes from ordering the surviving entries parents-first
    // for upserts and children-first for deletes.
    const latestByKey = new Map<string, JournalEntry>();
    for (const entry of entries) {
      const meta = metas.get(entry.tableName);
      const key = `${entry.tableName}\x01${meta ? pkKeyOf(entry.pk, meta.pkColumns) : JSON.stringify(entry.pk)}`;
      latestByKey.set(key, entry);
    }
    const effective = Array.from(latestByKey.values());
    let upserts = effective
      .filter(e => e.op !== "DELETE")
      .sort((a, b) => (rank.get(a.tableName) ?? 0) - (rank.get(b.tableName) ?? 0) || a.seq - b.seq);
    let deletes = effective
      .filter(e => e.op === "DELETE")
      .sort((a, b) => (rank.get(b.tableName) ?? 0) - (rank.get(a.tableName) ?? 0) || a.seq - b.seq);
    // Within a self-referencing table, parents must precede children even
    // when coalescing moved the parent's surviving seq after the child's.
    upserts = orderEntriesBySelfDependency(upserts, metas);
    deletes = orderEntriesBySelfDependency(deletes, metas, true);
    const applyUpserts = async () => {
      for (const entry of upserts) {
        const meta = metas.get(entry.tableName);
        if (!meta || !entry.row) continue;
        await upsertJournalRow(target, meta, entry.row);
      }
    };
    const applyDeletes = async () => {
      for (const entry of deletes) {
        const meta = metas.get(entry.tableName);
        if (!meta) continue;
        await deleteJournalRow(target, meta, entry.pk);
      }
    };
    // Default order is upserts (parents first) then deletes (children
    // first) so a delete never orphans a not-yet-replayed child insert.
    // The deletes-first retry (attempt 1) handles the same-batch
    // delete-then-recreate unique collision described on `applyBatch`.
    if (deletesFirst) {
      await applyDeletes();
      await applyUpserts();
    } else {
      await applyUpserts();
      await applyDeletes();
    }
    const cursor = entries.length ? entries[entries.length - 1].seq : 0;
    await recordCursor(target, backend, cursor, null, originBackend);
    // Explicit-PK inserts do not advance the target's sequences; without
    // this the next local insert after a failover can collide with a
    // replicated id. Kept inside the batch transaction.
    await advanceSequencesForEntries(target, upserts, metas);
    if (transactional) await target.commit!();
  } catch (error) {
    if (transactional) await target.rollback!().catch(() => undefined);
    throw error;
  }
}

function orderEntriesBySelfDependency(
  entries: JournalEntry[],
  metas: Map<string, TableMeta>,
  deletes = false
): JournalEntry[] {
  const byTable = new Map<string, JournalEntry[]>();
  for (const entry of entries) {
    const list = byTable.get(entry.tableName) ?? [];
    list.push(entry);
    byTable.set(entry.tableName, list);
  }
  const out: JournalEntry[] = [];
  byTable.forEach((list, table) => {
    const meta = metas.get(table);
    if (!meta || !meta.selfReferences.length) {
      out.push(...list);
      return;
    }
    // Rows/payloads are the same object references the entries carry, so
    // identity mapping back to entries is exact.
    const payloadOf = (e: JournalEntry) => (deletes ? e.pk : (e.row ?? e.pk));
    const ordered = orderBySelfDependency(list.map(payloadOf), meta, r =>
      pkKeyOf(r as Record<string, unknown>, meta.pkColumns)
    );
    const entryByRow = new Map<Record<string, unknown>, JournalEntry>();
    for (const e of list) entryByRow.set(payloadOf(e) as Record<string, unknown>, e);
    for (const row of ordered) {
      const entry = entryByRow.get(row as Record<string, unknown>);
      if (entry) out.push(entry);
    }
  });
  // Preserve the caller's table-rank order: regrouping above iterates in
  // first-seen table order, which matches the rank-sorted input.
  return out.length === entries.length ? out : entries;
}

async function advanceSequencesForEntries(
  target: SyncClient,
  upserts: JournalEntry[],
  metas: Map<string, TableMeta>
): Promise<void> {
  const maxByTableCol = new Map<string, { table: string; col: string; max: number }>();
  for (const entry of upserts) {
    const meta = metas.get(entry.tableName);
    if (!meta || !entry.row) continue;
    for (const col of meta.pkColumns) {
      const v = entry.row[col];
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      const key = `${entry.tableName}\x01${col}`;
      const prev = maxByTableCol.get(key);
      if (!prev || v > prev.max) maxByTableCol.set(key, { table: entry.tableName, col, max: v });
    }
  }
  const seqWork: Array<{ table: string; col: string; max: number }> = [];
  maxByTableCol.forEach(v => seqWork.push(v));
  for (const { table, col, max } of seqWork) {
    try {
      const seqResult = await target.query(
        `SELECT pg_get_serial_sequence($1, $2) AS seq`,
        [`public.${table}`, col]
      );
      const seq = seqResult.rows[0]?.seq;
      if (!seq) continue;
      await target.query(`SELECT setval($1::regclass, $2, true)`, [String(seq), max]);
    } catch {
      // Best-effort per column; a missing sequence (uuid/text PK) is normal.
    }
  }
}

/**
 * Full catch-up for one target: reconcile every table value-by-value
 * (source row wins when strictly newer; missing rows inserted; target-only
 * rows deleted only when the source journal proves the row once existed
 * there or the source table is empty), reset sequences, then pin the
 * target's cursor to the serving journal head. Runs one table per call
 * batch so a tick stays bounded; `sweepTable` is internal - the public
 * entry is `sweepTarget`, which the worker calls when replay cannot cover
 * the gap (cursor pruned) or the target is a fresh hop (cursor 0 with an
 * already-populated journal).
 */
async function sweepTarget(
  source: SyncClient,
  target: ChainSyncHop,
  originBackend: string,
  sourceMetas: TableMeta[]
): Promise<number> {
  // Consistent source boundary: read the journal head FIRST, then copy
  // table contents, then replay every journal entry after that head.
  // A write committed after its table was scanned but before the old
  // code read `head` used to be included in the recorded cursor without
  // ever reaching the target (permanent skip). Pinning the sweep to the
  // opening head and replaying the tail closes that hole: anything the
  // scan missed is in the tail, and the tail replays in seq order.
  const boundary = await journalHead(source);
  const targetMetas = new Map<string, TableMeta>();
  const targetList = await listUserTables(target.client);
  for (const meta of targetList) targetMetas.set(meta.name, meta);
  // A target missing an application table cannot be declared caught up:
  // pinning its cursor would certify a copy that lacks whole tables.
  // Fail the sweep without advancing the cursor; the runtime migrator
  // (not chain sync) owns application-schema repair.
  const missing = sourceMetas
    .map(m => m.name)
    .filter(name => !targetMetas.has(name));
  if (missing.length) {
    throw new Error(
      `Chain sync sweep to ${target.backend} aborted: target is missing table(s) ${missing.join(", ")}`
    );
  }
  let applied = 0;
  // Upserts parents-first, then deletes children-first (two passes over
  // the FK order) so a sweep cannot strand a child on a missing parent or
  // trip an FK by deleting a parent its children still point at.
  for (const meta of fkOrder(sourceMetas)) {
    const targetMeta = targetMetas.get(meta.name);
    if (!targetMeta) throw new Error(`Chain sync sweep: target missing table ${meta.name}`);
    applied += await sweepTableUpserts(source, target.client, meta, targetMeta);
  }
  for (const meta of fkReverseOrder(sourceMetas)) {
    const targetMeta = targetMetas.get(meta.name);
    if (!targetMeta) throw new Error(`Chain sync sweep: target missing table ${meta.name}`);
    applied += await sweepTableDeletes(source, target.client, meta, targetMeta);
  }
  await resetSequences(source, target.client, sourceMetas);
  // Replay everything committed after the boundary so the recorded
  // cursor only ever covers journal entries the target actually holds.
  // Entries still inside the commit-lag window are left for the next
  // tick: pin the cursor to the last entry actually replayed (or the
  // boundary when the tail is entirely inside the lag window).
  const metasByName = new Map(sourceMetas.map(m => [m.name, m]));
  let cursor = boundary;
  let tail: JournalEntry[] = [];
  try {
    tail = await readJournal(source, boundary, REPLAY_BATCH_SIZE);
  } catch {
    tail = [];
  }
  const safeTail = tail.filter(e => !isWithinReplayLag(e));
  if (safeTail.length) {
    // `readJournal` returns a prefix in seq order; `isWithinReplayLag`
    // is monotone in changed_at only approximately (concurrent txns),
    // so replay the contiguous safe prefix and stop at the first lagged
    // entry rather than skipping over it.
    const prefix: JournalEntry[] = [];
    for (const entry of tail) {
      if (isWithinReplayLag(entry)) break;
      prefix.push(entry);
    }
    if (prefix.length) {
      await applyBatch(
        target.client as never,
        target.backend,
        originBackend,
        prefix,
        metasByName
      );
      applied += prefix.length;
      cursor = prefix[prefix.length - 1].seq;
    }
  }
  await recordCursor(target.client, target.backend, cursor, null, originBackend, true);
  return applied;
}

/** True when a journal entry is still inside the commit-order lag window. */
function isWithinReplayLag(entry: JournalEntry): boolean {
  if (!entry.changedAt) return false;
  const t = new Date(entry.changedAt).getTime();
  if (Number.isNaN(t)) return false;
  return Date.now() - t < JOURNAL_REPLAY_LAG_MS;
}

async function sweepTableUpserts(
  source: SyncClient,
  target: SyncClient,
  meta: TableMeta,
  targetMeta: TableMeta
): Promise<number> {
  const sourceRows = await readAllRows(source, meta);
  const targetRows = await readAllRows(target, targetMeta);
  const targetByKey = new Map(targetRows.map(r => [pkKeyOf(r, meta.pkColumns), r]));
  // Source wins when the target row is missing, strictly older, OR when
  // timestamps tie but values differ. Equal timestamps do NOT mean equal
  // contents: workspace sandbox refs update without touching updatedAt,
  // and agent_emails claim fields change while createdAt stays fixed.
  // The old `rowTimeOf(row) > rowTimeOf(existing)` guard skipped exactly
  // those rows and then pinned the cursor past their journal entries.
  const toUpsert = sourceRows.filter(row => {
    const existing = targetByKey.get(pkKeyOf(row, meta.pkColumns));
    if (!existing) return true;
    if (rowsEqual(row, existing, meta.columns)) return false;
    return rowTimeOf(row) >= rowTimeOf(existing);
  });
  const ordered = orderBySelfDependency(toUpsert, meta, r =>
    pkKeyOf(r, meta.pkColumns)
  );
  return applySweepWrites(target, async () => {
    let applied = 0;
    for (const row of ordered) {
      await upsertJournalRow(target, meta, row);
      applied += 1;
    }
    return applied;
  });
}

async function sweepTableDeletes(
  source: SyncClient,
  target: SyncClient,
  meta: TableMeta,
  targetMeta: TableMeta
): Promise<number> {
  const sourceRows = await readAllRows(source, meta);
  const targetRows = await readAllRows(target, targetMeta);
  const sourceKeys = new Set(sourceRows.map(r => pkKeyOf(r, meta.pkColumns)));
  // Deletes require positive proof from the source journal that the row
  // once existed there and was deleted. An empty source table alone is
  // NOT proof: a hop restored from an older snapshot (or a table that
  // simply has not been populated on the source yet) would otherwise
  // wipe every target row. The cost of leaving a later replay/sweep with
  // proof; the cost of a wrongful delete is data loss.
  const deletedKeys = await journalDeletedKeys(source, meta.name, meta.pkColumns);
  const toDelete = targetRows.filter(row => {
    const key = pkKeyOf(row, meta.pkColumns);
    return !sourceKeys.has(key) && deletedKeys.has(key);
  });
  // Children before parents within a self-referencing table.
  const ordered = orderBySelfDependency(
    [...toDelete].reverse(),
    meta,
    r => pkKeyOf(r, meta.pkColumns)
  ).reverse();
  return applySweepWrites(target, async () => {
    let applied = 0;
    for (const row of ordered) {
      await deleteJournalRow(target, meta, row);
      applied += 1;
    }
    return applied;
  });
}

/**
 * Runs one sweep table pass inside a transaction with TRANSACTION-LOCAL
 * replay suppression. Session-level `set_config(..., false)` is unsafe on
 * pooled connections (Neon transaction pooler): writes and the setting
 * can land on different backends, journaling echoes, and a leaked `on`
 * can suppress capture for a later ordinary write sharing the backend.
 * `is_local=true` inside BEGIN..COMMIT ties the setting's lifetime to
 * exactly these writes. Clients without transaction support (unit-test
 * fakes) fall back to statement-by-statement writes.
 */
async function applySweepWrites<T>(
  target: SyncClient,
  writes: () => Promise<T>
): Promise<T> {
  const transactional = target as Partial<SyncTransactionalClient>;
  if (typeof transactional.begin !== "function") return writes();
  await transactional.begin!();
  try {
    await target.query("SELECT set_config('nova.chain_sync_replay', 'on', true)");
    const result = await writes();
    await transactional.commit!();
    return result;
  } catch (error) {
    await transactional.rollback!().catch(() => undefined);
    throw error;
  }
}

async function journalDeletedKeys(
  source: SyncClient,
  table: string,
  pkColumns: string[]
): Promise<Set<string>> {
  const keys = new Set<string>();
  try {
    const result = await source.query(
      `SELECT "pk_json" FROM "${JOURNAL_TABLE}"
       WHERE "table_name" = $1 AND "op" = 'DELETE'`,
      [table]
    );
    for (const row of result.rows) {
      keys.add(pkKeyOf(parseJson(row.pk_json), pkColumns));
    }
  } catch {
    // Journal unreadable: tombstones below still provide proof.
  }
  // Durable tombstones survive journal pruning. Without them, pruning a
  // DELETE entry would strand the deleted row on any target that later
  // has to sweep (it could no longer prove the source deleted it).
  try {
    const tomb = await source.query(
      `SELECT "pk_json" FROM "db_sync_tombstone" WHERE "table_name" = $1`,
      [table]
    );
    for (const row of tomb.rows) {
      keys.add(pkKeyOf(parseJson(row.pk_json), pkColumns));
    }
  } catch {
    // Pre-migration hop without the tombstone table: journal proof only.
  }
  return keys;
}

async function readAllRows(
  client: SyncClient,
  meta: TableMeta
): Promise<Record<string, unknown>[]> {
  const cols = meta.columns.map(quoteIdent).join(", ");
  const result = await client.query(
    `SELECT ${cols} FROM public.${quoteIdent(meta.name)}`
  );
  return result.rows;
}

async function resetSequences(
  source: SyncClient,
  target: SyncClient,
  metas: TableMeta[]
): Promise<void> {
  for (const meta of metas) {
    for (const col of meta.pkColumns) {
      try {
        const seqResult = await source.query(
          `SELECT pg_get_serial_sequence($1, $2) AS seq`,
          [`public.${meta.name}`, col]
        );
        const seq = seqResult.rows[0]?.seq;
        if (!seq) continue;
        // Floor from BOTH sides: the source max, and the target's own max
        // (sweeps deliberately retain target-only rows, whose ids must
        // stay ahead of the next generated value or the next local insert
        // collides with a retained row).
        const sourceMaxResult = await source.query(
          `SELECT max(${quoteIdent(col)}) AS max FROM public.${quoteIdent(meta.name)}`
        );
        const sourceMax = sourceMaxResult.rows[0]?.max;
        let targetMax: unknown = null;
        try {
          const targetMaxResult = await target.query(
            `SELECT max(${quoteIdent(col)}) AS max FROM public.${quoteIdent(meta.name)}`
          );
          targetMax = targetMaxResult.rows[0]?.max;
        } catch {
          targetMax = null;
        }
        const candidates = [sourceMax, targetMax]
          .filter(v => v !== null && v !== undefined)
          .map(Number)
          .filter(v => Number.isFinite(v));
        if (!candidates.length) continue;
        const max = Math.max(...candidates);
        await target.query(`SELECT setval($1::regclass, $2, true)`, [
          String(seq),
          max,
        ]);
      } catch {
        // Best-effort per column, mirroring the legacy reconciler.
      }
    }
  }
}

/**
 * Replays the serving hop's journal into one target. Falls back to a full
 * sweep when the target's cursor has been pruned from the journal or the
 * target has never synced and the journal does not start at the beginning.
 */
export async function syncTarget(
  source: ChainSyncHop,
  target: ChainSyncHop
): Promise<ReplayResult> {
  // Cross-instance serialization per target: the tick mutex in core.ts is
  // process-local, so two instances could otherwise replay overlapping
  // windows and let the older batch commit last (stale values + regressed
  // cursor). A session advisory lock on the target's dedicated client
  // serializes replay+sweep across instances; a second instance skips
  // this tick's target instead of contending. Clients without lock
  // support (test fakes) run unlocked.
  const lockAcquired = await tryAcquireTargetLock(target);
  if (!lockAcquired) {
    const state = await readCursorStateSafe(target.client, target.backend);
    return {
      backend: target.backend,
      applied: 0,
      cursor: state.cursor,
      swept: false,
    };
  }
  try {
    return await syncTargetLocked(source, target);
  } finally {
    await releaseTargetLock(target).catch(() => undefined);
  }
}

const TARGET_LOCK_NAMESPACE = 918_273;

function targetLockKey(backend: string): number {
  let hash = TARGET_LOCK_NAMESPACE;
  for (let i = 0; i < backend.length; i += 1) {
    hash = (hash * 31 + backend.charCodeAt(i)) >>> 0;
  }
  return hash;
}

async function tryAcquireTargetLock(target: ChainSyncHop): Promise<boolean> {
  const client = target.client as Partial<SyncTransactionalClient> & SyncClient;
  // Only dedicated transactional clients can hold a session lock for the
  // tick's duration; plain query clients (tests) have no session to pin.
  if (typeof client.begin !== "function") return true;
  try {
    const result = await target.client.query(
      `SELECT pg_try_advisory_lock($1) AS locked`,
      [targetLockKey(target.backend)]
    );
    return result.rows[0]?.locked === true;
  } catch {
    return true; // Lock unsupported/unavailable: proceed unlocked rather than stall sync.
  }
}

async function releaseTargetLock(target: ChainSyncHop): Promise<void> {
  await target.client.query(`SELECT pg_advisory_unlock($1)`, [
    targetLockKey(target.backend),
  ]);
}

async function syncTargetLocked(
  source: ChainSyncHop,
  target: ChainSyncHop
): Promise<ReplayResult> {
  const sourceMetas = await listUserTables(source.client);
  const metas = new Map(sourceMetas.map(m => [m.name, m]));
  // Re-read the cursor AFTER acquiring the lock: another instance may
  // have advanced it while we waited/skipped, and replaying from a stale
  // snapshot would re-apply (harmlessly) or regress (now prevented by the
  // monotonic cursor) work.
  const state = await readCursorState(target.client, target.backend);
  let cursor = state.cursor;
  const head = await journalHead(source.client);
  const minSeq = await journalMinSeq(source.client);

  // A cursor is only meaningful against the journal it was advanced from.
  // If this target last synced from a different serving hop (the chain
  // moved since), its seq numbers belong to another journal entirely -
  // replaying the current source from that offset would silently skip or
  // duplicate changes. Sweep instead; the sweep re-pins origin + cursor.
  const originMismatch = state.originBackend !== "" && state.originBackend !== source.backend;
  // Uninitialized targets must sweep even when the journal is empty:
  // cursor 0 + head 0 would otherwise certify an empty target as caught
  // up while the source holds pre-trigger rows. `initialized` is set by
  // a completed sweep, or by a replay that provably started at seq 1
  // (journal min is 1 and cursor was 0 with matching origin).
  const uninitialized = !state.initialized && state.originBackend === "";
  const replayFromBeginning =
    cursor === 0 && state.originBackend === source.backend && minSeq <= 1;
  const needsSweep =
    originMismatch ||
    uninitialized ||
    (cursor === 0
      ? head > 0 && !replayFromBeginning // journal holds changes never applied
      : cursor < minSeq - 1); // gap pruned away

  if (needsSweep) {
    const applied = await sweepTarget(source.client, target, source.backend, sourceMetas);
    const after = await readCursorStateSafe(target.client, target.backend);
    return { backend: target.backend, applied, cursor: after.cursor, swept: true };
  }

  let applied = 0;
  try {
    // Bounded per tick (see MAX_REPLAY_BATCHES_PER_TARGET) and bounded by
    // the commit-safe head: entries inside the lag window stay for the
    // next tick instead of advancing the cursor past a transaction that
    // allocated an earlier seq but has not committed yet.
    const safeHead = await journalSafeHead(source.client, cursor).catch(() => null);
    let batches = 0;
    for (;;) {
      if (batches >= MAX_REPLAY_BATCHES_PER_TARGET) break;
      const entries = await readJournal(source.client, cursor, REPLAY_BATCH_SIZE);
      if (entries.length === 0) break;
      // Replay a contiguous safe prefix only: stop at the first entry
      // that is not provably committed-safe so seq order is preserved.
      const prefix: JournalEntry[] = [];
      for (const entry of entries) {
        const safe = safeHead === null ? !isWithinReplayLag(entry) : entry.seq <= safeHead;
        if (!safe) break;
        prefix.push(entry);
      }
      if (!prefix.length) break;
      await applyBatch(
        target.client as never,
        target.backend,
        source.backend,
        prefix,
        metas
      );
      applied += prefix.length;
      cursor = prefix[prefix.length - 1].seq;
      batches += 1;
      if (prefix.length < entries.length) break;
      if (entries.length < REPLAY_BATCH_SIZE) break;
    }
  } catch (error) {
    // A batch that cannot apply (FK cycle, shape drift) must not wedge the
    // hop forever: fall back to the sweep, which reconciles table by table
    // and re-pins the cursor. If the sweep also fails, its error surfaces
    // and the cursor stays put for the next tick.
    console.warn(
      `[Database] Chain sync replay to ${target.backend} failed, sweeping instead:`,
      error instanceof Error ? error.message : error
    );
    const sweptApplied = await sweepTarget(source.client, target, source.backend, sourceMetas);
    const after = await readCursorStateSafe(target.client, target.backend);
    return {
      backend: target.backend,
      applied: applied + sweptApplied,
      cursor: after.cursor,
      swept: true,
    };
  }
  if (applied === 0) {
    // A replay that provably started at the journal's first seq (cursor 0
    // with a matching origin and minSeq <= 1) has applied every change the
    // source ever journalled, so it may mark the target initialized. An
    // ordinary mid-journal replay must not: rows written before triggers
    // existed are only proven present by a sweep.
    await recordCursor(
      target.client,
      target.backend,
      cursor,
      null,
      source.backend,
      replayFromBeginning
    );
  }
  return { backend: target.backend, applied, cursor, swept: false };
}

/**
 * One worker tick: sync every other reachable hop from the serving hop.
 * Unreachable hops are skipped and their error recorded - the next tick
 * retries, and a returning hop is swept if its gap was pruned meanwhile.
 * Never throws: sync failures must not take serving traffic down.
 */
export async function runChainSyncTick(
  hops: ChainSyncHop[],
  servingBackend: string
): Promise<ReplayResult[]> {
  const serving = hops.find(h => h.backend === servingBackend);
  if (!serving) return [];
  const results: ReplayResult[] = [];
  for (const target of hops) {
    if (target.backend === servingBackend) continue;
    try {
      const result = await syncTarget(serving, target);
      results.push(result);
      await recordCursorMirror(serving.client, target.backend, result.cursor, null, servingBackend)
        .catch(() => undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[Database] Chain sync to ${target.backend} failed:`,
        message
      );
      const prior = await readCursorStateSafe(target.client, target.backend);
      await recordCursor(target.client, target.backend, prior.cursor, message, prior.originBackend)
        .catch(() => undefined);
      await recordCursorMirror(serving.client, target.backend, prior.cursor, message, prior.originBackend)
        .catch(() => undefined);
      if (!isTransientDatabaseError(error)) {
        // Keep ticking other targets; a schema-shaped error on one hop
        // must not starve the rest of the chain.
      }
    }
  }
  return results;
}

/**
 * Failback gate: true only when `primary` holds every change the serving
 * hop has. The pool consults this before routing back to a recovered
 * primary, so traffic returns only after the worker has replayed/swept
 * the primary current - the previous month's serving database syncs
 * everyone else first, then the primary serves again.
 */
export async function isPrimaryCaughtUp(
  primary: SyncClient,
  serving: SyncClient,
  servingBackend: string
): Promise<boolean> {
  try {
    // Compare against the VISIBLE journal head (committed entries only -
    // under READ COMMITTED an uncommitted transaction's journal rows are
    // invisible, so the head never names them), not the lag-filtered safe
    // head: comparing against the safe head would pass while committed
    // entries inside the lag window are still unapplied, and failback
    // would then strand them (new writes go to primary; the standby's
    // journal stops being the source). The gate must also require a
    // completed initialization sweep/replay - cursor 0 >= head 0 on an
    // empty journal proves nothing about rows written before triggers
    // existed.
    const head = await journalHead(serving);
    const state = await readCursorState(primary, "primary");
    // The cursor only proves catch-up when it was advanced against THIS
    // serving hop's journal. A primary whose cursor came from an older
    // serving hop (or from its own pre-failover journal) must not pass:
    // its seq numbers are from a different journal.
    if (state.originBackend !== servingBackend) return false;
    if (!state.initialized && state.cursor < head) return false;
    if (!state.initialized && head === 0) {
      // Empty journal + never initialized: only a sweep can prove the
      // primary holds the serving hop's pre-trigger rows.
      return false;
    }
    return state.cursor >= head;
  } catch {
    // Cannot prove catch-up (primary unreachable or schema missing):
    // keep serving from the standby rather than guessing.
    return false;
  }
}

/** Prunes the serving journal once every target's cursor has passed it. */
export async function pruneServingJournal(
  serving: SyncClient,
  servingBackend: string,
  hops: ChainSyncHop[]
): Promise<void> {
  try {
    // Hard cap first and unconditionally: a target that keeps failing
    // with a mismatched/empty origin must not disable retention pruning
    // forever (the old code returned before the cap check). Past the cap
    // we prune oldest-first regardless of cursors; lagging hops detect
    // the gap (cursor < minSeq - 1) and sweep, and durable tombstones
    // preserve deletion proof across the prune.
    const total = await serving.query(
      `SELECT count(*) AS c FROM "${JOURNAL_TABLE}"`
    );
    if (Number(total.rows[0]?.c ?? 0) > JOURNAL_RETENTION_ROWS * 4) {
      await serving.query(
        `DELETE FROM "${JOURNAL_TABLE}" WHERE "seq" <= (
           SELECT "seq" FROM "${JOURNAL_TABLE}" ORDER BY "seq" ASC
           OFFSET $1 LIMIT 1
         )`,
        [JOURNAL_RETENTION_ROWS * 2]
      );
      return;
    }
    const cursors: number[] = [];
    for (const hop of hops) {
      if (hop.backend === servingBackend) continue;
      const state = await readCursorStateSafe(hop.client, hop.backend);
      // A hop that has not synced from this serving hop yet (fresh,
      // origin-mismatched, or never synced) blocks pruning entirely:
      // deleting rows it still needs would force it into a sweep - which
      // is safe but wasteful - and a hop that is merely down must not be
      // able to grow the journal without bound either, hence the
      // retention cap below in `syncTarget`'s sweep fallback. Here we
      // only prune what every reachable, origin-matching hop has passed.
      if (state.originBackend !== servingBackend) return;
      cursors.push(state.cursor);
    }
    let floor = cursors.length ? Math.min(...cursors) : 0;
    // Never prune past the contiguous commit-safe head: an entry inside
    // the lag window may still belong to an uncommitted transaction, and
    // a lagging target's cursor can sit ABOVE such an entry (it replayed
    // the safe prefix before the straggler committed). Pruning that entry
    // would leave the target believing it applied a change it never saw -
    // and with no gap to trigger a sweep (its cursor is past minSeq).
    const safeHead = await journalSafeHead(serving, 0).catch(() => null);
    if (safeHead !== null) floor = Math.min(floor, safeHead);
    // Normal path: delete everything every origin-matching target has
    // passed, once the backlog exceeds the retention window.
    const passed = await serving.query(
      `SELECT count(*) AS c FROM "${JOURNAL_TABLE}" WHERE "seq" <= $1`,
      [floor]
    );
    if (Number(passed.rows[0]?.c ?? 0) > JOURNAL_RETENTION_ROWS) {
      await serving.query(
        `DELETE FROM "${JOURNAL_TABLE}" WHERE "seq" <= $1`,
        [floor]
      );
    }
  } catch {
    // Pruning is housekeeping; never fail a tick over it.
  }
}

async function readCursorStateSafe(
  client: SyncClient,
  backend: string
): Promise<CursorState> {
  try {
    return await readCursorState(client, backend);
  } catch {
    return { cursor: 0, originBackend: "", initialized: false };
  }
}

/**
 * Status snapshot for the admin console: lag per hop, read from the
 * SERVING hop only. Each target records its cursor in its own
 * `db_sync_state` row keyed by its backend name... but that row lives on
 * the target itself, so a serving-only read cannot see other hops'
 * cursors. The worker therefore also mirrors each target's cursor onto
 * the serving hop (see `recordCursorMirror`): one row per target in the
 * serving hop's state table, written in the same transaction as the
 * replay batch. This reader is a pure function of the serving database -
 * it never dials a fallback, so rendering the admin panel cannot wake a
 * suspended compute.
 */
export async function getChainSyncStatus(
  servingClient: SyncClient,
  allBackends: string[],
  servingBackend: string | null
): Promise<ChainSyncStatus> {
  const enabled = chainSyncEnabled();
  const head = await journalHead(servingClient).catch(() => null);
  const targets: ChainSyncStatus["targets"] = [];
  for (const backend of allBackends) {
    if (backend === servingBackend) continue;
    let epoch = 0;
    let originBackend = "";
    let cursor = 0;
    let lastSyncAt: string | null = null;
    let lastError: string | null = null;
    try {
      const result = await servingClient.query(
        `SELECT "epoch", "origin_backend", "last_applied_seq", "last_sync_at", "last_error"
         FROM "${STATE_TABLE}" WHERE "backend" = $1`,
        [backend]
      );
      const row = result.rows[0];
      if (row) {
        epoch = Number(row.epoch ?? 0);
        originBackend = String(row.origin_backend ?? "");
        cursor = Number(row.last_applied_seq ?? 0);
        lastSyncAt = row.last_sync_at ? new Date(String(row.last_sync_at)).toISOString() : null;
        lastError = row.last_error ? String(row.last_error) : null;
      }
    } catch {
      // Serving hop's state table unreadable: report zeros for this target.
    }
    targets.push({
      backend,
      epoch,
      originBackend,
      lastAppliedSeq: cursor,
      journalHead: head,
      lag: head === null ? null : Math.max(0, head - cursor),
      lastSyncAt,
      lastError,
      caughtUp: head !== null && originBackend === servingBackend && cursor >= head,
    });
  }
  return { enabled, serving: servingBackend, targets };
}

export { JOURNAL_TABLE as SYNC_JOURNAL_TABLE, STATE_TABLE as SYNC_STATE_TABLE };
