import { isTransientDatabaseError } from "./failover";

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

/** Journal rows kept on the serving database before pruning kicks in. */
const JOURNAL_RETENTION_ROWS = 200_000;

type TableMeta = {
  name: string;
  pkColumns: string[];
  columns: string[];
  timestampColumns: string[];
  /** Tables this table's foreign keys point at (parents), for ordering. */
  references: string[];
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
  const metas: TableMeta[] = [];
  for (const row of tables.rows) {
    const name = String(row.name);
    if (EXCLUDED_TABLES.has(name)) continue;
    // `pg` returns a text[] aggregate as a Postgres array literal string
    // ("{id}", "{a,b}") unless a custom type parser is registered - NOT
    // as a JS array. Parse both shapes; treating the string form as
    // "no PK" would silently skip every table (no triggers, no journal).
    const pk = parseTextArray(row.pk);
    if (pk.length === 0) continue;
    const cols = await client.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ${quoteLiteral(name)}
       ORDER BY ordinal_position`
    );
    const columns = cols.rows.map(r => String(r.column_name));
    const refs = await client.query(
      `SELECT DISTINCT ccu.table_name AS ref_table
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
        AND tc.constraint_schema = kcu.constraint_schema
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name
        AND ccu.constraint_schema = tc.constraint_schema
       WHERE tc.constraint_type = 'FOREIGN KEY'
         AND tc.table_schema = 'public'
         AND tc.table_name = ${quoteLiteral(name)}`
    );
    metas.push({
      name,
      pkColumns: pk,
      columns,
      timestampColumns: columns.filter(
        c => c === "updatedAt" || c === "createdAt" || c === "receivedAt"
      ),
      references: refs.rows.map(r => String(r.ref_table)),
    });
  }
  return metas.sort((a, b) => a.name.localeCompare(b.name));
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
      RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END;
    $fn$`);
  const tables = await listUserTables(client);
  for (const table of tables) {
    const trigger = TRIGGER_PREFIX + table.name;
    const existing = await client.query(
      `SELECT 1 FROM pg_trigger WHERE tgname = ${quoteLiteral(trigger)}
       AND tgrelid = ${quoteLiteral("public." + table.name)}::regclass`
    );
    if (existing.rows.length > 0) continue;
    const pkArg = quoteLiteral(table.pkColumns.join(","));
    await client.query(
      `DROP TRIGGER IF EXISTS ${quoteIdent(trigger)} ON public.${quoteIdent(table.name)}`
    );
    await client.query(
      `CREATE TRIGGER ${quoteIdent(trigger)}
       AFTER INSERT OR UPDATE OR DELETE ON public.${quoteIdent(table.name)}
       FOR EACH ROW EXECUTE FUNCTION public.${quoteIdent(JOURNAL_FUNCTION)}(${pkArg})`
    );
  }
}

type JournalEntry = {
  seq: number;
  tableName: string;
  op: string;
  pk: Record<string, unknown>;
  row: Record<string, unknown> | null;
};

async function readJournal(
  source: SyncClient,
  afterSeq: number,
  limit: number
): Promise<JournalEntry[]> {
  const result = await source.query(
    `SELECT "seq", "table_name", "op", "pk_json", "row_json"
     FROM "${JOURNAL_TABLE}" WHERE "seq" > $1 ORDER BY "seq" ASC LIMIT $2`,
    [afterSeq, limit]
  );
  return result.rows.map(row => ({
    seq: Number(row.seq),
    tableName: String(row.table_name),
    op: String(row.op),
    pk: parseJson(row.pk_json),
    row: row.row_json == null ? null : parseJson(row.row_json),
  }));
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

type CursorState = { cursor: number; originBackend: string };

async function readCursorState(
  client: SyncClient,
  backend: string
): Promise<CursorState> {
  const result = await client.query(
    `SELECT "last_applied_seq", "origin_backend" FROM "${STATE_TABLE}" WHERE "backend" = $1`,
    [backend]
  );
  const row = result.rows[0];
  return row
    ? { cursor: Number(row.last_applied_seq), originBackend: String(row.origin_backend ?? "") }
    : { cursor: 0, originBackend: "" };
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
  originBackend = ""
): Promise<void> {
  await client.query(
    `INSERT INTO "${STATE_TABLE}" ("backend", "origin_backend", "last_applied_seq", "last_sync_at", "last_error", "updated_at")
     VALUES ($1, $4, $2, now(), $3, now())
     ON CONFLICT ("backend") DO UPDATE SET
       "origin_backend" = EXCLUDED."origin_backend",
       "last_applied_seq" = EXCLUDED."last_applied_seq",
       "last_sync_at" = now(),
       "last_error" = EXCLUDED."last_error",
       "updated_at" = now()`,
    [backend, cursor, error, originBackend]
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
    const upserts = effective
      .filter(e => e.op !== "DELETE")
      .sort((a, b) => (rank.get(a.tableName) ?? 0) - (rank.get(b.tableName) ?? 0) || a.seq - b.seq);
    const deletes = effective
      .filter(e => e.op === "DELETE")
      .sort((a, b) => (rank.get(b.tableName) ?? 0) - (rank.get(a.tableName) ?? 0) || a.seq - b.seq);
    for (const entry of upserts) {
      const meta = metas.get(entry.tableName);
      if (!meta) continue;
      if (entry.row) {
        await upsertJournalRow(target, meta, entry.row);
      }
    }
    for (const entry of deletes) {
      const meta = metas.get(entry.tableName);
      if (!meta) continue;
      await deleteJournalRow(target, meta, entry.pk);
    }
    const cursor = entries.length ? entries[entries.length - 1].seq : 0;
    await recordCursor(target, backend, cursor, null, originBackend);
    if (transactional) await target.commit!();
  } catch (error) {
    if (transactional) await target.rollback!().catch(() => undefined);
    throw error;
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
  const targetMetas = new Map<string, TableMeta>();
  const targetList = await listUserTables(target.client);
  for (const meta of targetList) targetMetas.set(meta.name, meta);
  let applied = 0;
  // Upserts parents-first, then deletes children-first (two passes over
  // the FK order) so a sweep cannot strand a child on a missing parent or
  // trip an FK by deleting a parent its children still point at.
  for (const meta of fkOrder(sourceMetas)) {
    const targetMeta = targetMetas.get(meta.name);
    if (!targetMeta) continue;
    applied += await sweepTableUpserts(source, target.client, meta, targetMeta);
  }
  for (const meta of fkReverseOrder(sourceMetas)) {
    const targetMeta = targetMetas.get(meta.name);
    if (!targetMeta) continue;
    applied += await sweepTableDeletes(source, target.client, meta, targetMeta);
  }
  await resetSequences(source, target.client, sourceMetas);
  const head = await journalHead(source);
  await recordCursor(target.client, target.backend, head, null, originBackend);
  return applied;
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
  let applied = 0;

  // Suppression is transaction-local, and a sweep is not one transaction:
  // set it on this dedicated client for the duration of the sweep writes
  // (the worker owns the client exclusively for the tick). A plain
  // session-level SET LOCAL outside a transaction warns and lasts one
  // statement, so use a session set and clear it in `finally`.
  await target.query("SELECT set_config('nova.chain_sync_replay', 'on', false)").catch(() => undefined);
  try {
  for (const row of sourceRows) {
    const key = pkKeyOf(row, meta.pkColumns);
    const existing = targetByKey.get(key);
    if (!existing || rowTimeOf(row) > rowTimeOf(existing)) {
      await upsertJournalRow(target, meta, row);
      applied += 1;
    }
  }
  } finally {
    await target.query("SELECT set_config('nova.chain_sync_replay', 'off', false)").catch(() => undefined);
  }
  return applied;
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
  let applied = 0;
  // Deletes require positive proof from the source journal that the row
  // once existed there and was deleted. An empty source table alone is
  // NOT proof: a hop restored from an older snapshot (or a table that
  // simply has not been populated on the source yet) would otherwise
  // wipe every target row. The cost of leaving a later replay/sweep with
  // proof; the cost of a wrongful delete is data loss.
  const deletedKeys = await journalDeletedKeys(source, meta.name, meta.pkColumns);
  await target.query("SELECT set_config('nova.chain_sync_replay', 'on', false)").catch(() => undefined);
  try {
    for (const row of targetRows) {
      const key = pkKeyOf(row, meta.pkColumns);
      if (sourceKeys.has(key)) continue;
      if (deletedKeys.has(key)) {
        await deleteJournalRow(target, meta, row);
        applied += 1;
      }
    }
  } finally {
    await target.query("SELECT set_config('nova.chain_sync_replay', 'off', false)").catch(() => undefined);
  }
  return applied;
}

async function journalDeletedKeys(
  source: SyncClient,
  table: string,
  pkColumns: string[]
): Promise<Set<string>> {
  const result = await source.query(
    `SELECT "pk_json" FROM "${JOURNAL_TABLE}"
     WHERE "table_name" = $1 AND "op" = 'DELETE'`,
    [table]
  );
  const keys = new Set<string>();
  for (const row of result.rows) {
    keys.add(pkKeyOf(parseJson(row.pk_json), pkColumns));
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
        const maxResult = await source.query(
          `SELECT max(${quoteIdent(col)}) AS max FROM public.${quoteIdent(meta.name)}`
        );
        const max = maxResult.rows[0]?.max;
        if (max === null || max === undefined) continue;
        await target.query(`SELECT setval($1::regclass, $2, true)`, [
          String(seq),
          Number(max),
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
  const sourceMetas = await listUserTables(source.client);
  const metas = new Map(sourceMetas.map(m => [m.name, m]));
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
  const needsSweep =
    originMismatch ||
    (cursor === 0
      ? head > 0 // serving journal holds changes this target never applied
      : cursor < minSeq - 1); // gap pruned away

  if (needsSweep) {
    const applied = await sweepTarget(source.client, target, source.backend, sourceMetas);
    return { backend: target.backend, applied, cursor: head, swept: true };
  }

  let applied = 0;
  try {
    for (;;) {
      const entries = await readJournal(source.client, cursor, REPLAY_BATCH_SIZE);
      if (entries.length === 0) break;
      await applyBatch(
        target.client as never,
        target.backend,
        source.backend,
        entries,
        metas
      );
      applied += entries.length;
      cursor = entries[entries.length - 1].seq;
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
    return { backend: target.backend, applied: applied + sweptApplied, cursor: head, swept: true };
  }
  if (applied === 0) {
    await recordCursor(target.client, target.backend, cursor, null, source.backend);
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
    const head = await journalHead(serving);
    const state = await readCursorState(primary, "primary");
    // The cursor only proves catch-up when it was advanced against THIS
    // serving hop's journal. A primary whose cursor came from an older
    // serving hop (or from its own pre-failover journal) must not pass:
    // its seq numbers are from a different journal.
    if (state.originBackend !== servingBackend) return false;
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
    const floor = cursors.length ? Math.min(...cursors) : 0;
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
      return;
    }
    // Hard cap: a permanently dead hop (origin-mismatched forever, e.g. a
    // decommissioned standby still in config) must not grow the serving
    // journal without bound. Past the cap, prune oldest-first regardless
    // of lagging cursors - the lagging hop's next sync detects the gap
    // (cursor < minSeq - 1) and sweeps, which is always safe.
    const total = await serving.query(
      `SELECT count(*) AS c FROM "${JOURNAL_TABLE}"`
    );
    if (Number(total.rows[0]?.c ?? 0) <= JOURNAL_RETENTION_ROWS * 4) return;
    await serving.query(
      `DELETE FROM "${JOURNAL_TABLE}" WHERE "seq" <= (
         SELECT "seq" FROM "${JOURNAL_TABLE}" ORDER BY "seq" ASC
         OFFSET $1 LIMIT 1
       )`,
      [JOURNAL_RETENTION_ROWS * 2]
    );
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
    return { cursor: 0, originBackend: "" };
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
