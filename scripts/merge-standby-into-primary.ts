/**
 * Merge the data written on a standby into the primary database.
 *
 *   SOURCE_DATABASE_URL=... TARGET_DATABASE_URL=... pnpm exec tsx scripts/merge-standby-into-primary.ts            # dry run
 *   SOURCE_DATABASE_URL=... TARGET_DATABASE_URL=... pnpm exec tsx scripts/merge-standby-into-primary.ts --apply    # write
 *
 * Why this exists
 * ---------------
 * A standby that served traffic during a primary outage accumulates its own
 * writes in its own id space. `pg_restore` over the top would delete them and
 * a row-by-row "newer updatedAt wins" upsert would silently corrupt them:
 * measured on nova-backup-2 vs nova-backup (2026-12-01), 2,172 `chat_messages`
 * ids exist on BOTH sides holding DIFFERENT rows - id 884 is a 2026-11-10
 * message on the primary and a 2026-11-21 message on the standby. Integer
 * primary keys are not identities across the two databases.
 *
 * So the merge is identity-aware:
 *   - users are matched by `openId` (the stable Neon Auth subject), never by id;
 *   - every other row is matched by a natural key where one exists, or treated
 *     as new;
 *   - imported rows keep their own content but receive FRESH ids from the
 *     target sequence, and every foreign key is rewritten to the target's id
 *     for the referenced row (existing user, existing workspace, or a row
 *     imported earlier in this same run);
 *   - nothing is deleted or overwritten. Rows already present on the target
 *     are left exactly as they are.
 *
 * Neon Auth (`neon_auth` schema) is reported, not merged: its ids are provider
 * subjects and rewriting them would break sign-in.
 */
import { Client } from "pg";

type Row = Record<string, unknown>;

const APPLY = process.argv.includes("--apply");

/** Parent-before-child order; every table's FKs point backwards in this list. */
const ORDER = [
  "users",
  "workspaces",
  "workspace_settings",
  "workspace_env_vars",
  "workspace_folders",
  "workspace_files",
  "custom_models",
  "agent_profiles",
  "projects",
  "tasks",
  "chats",
  "chat_messages",
  "chat_agents",
  "conversation_memories",
  "agent_runs",
  "agent_vm_runs",
  "running_processes",
  "inference_queue",
  "site_deployments",
  "telegram_bot_settings",
  "automations",
  "automation_runs",
  "user_automations",
  "user_subscriptions",
  "daily_credits",
  "monthly_credits",
  "daily_credit_savings",
  "paid_credit_savings",
  "credit_purchases",
  "priority_purchases",
  "mistral_inference_allowances",
  "image_generation_quotas",
  "api_keys",
  "agent_stop_requests",
  "agent_approvals",
  "agent_emails",
  "env_var_requests",
  "workspace_skills",
  "workspace_personalities",
  "nova_api_error_logs",
  "domain_verifications",
];

/** Natural keys: a row already on the target with the same key is the same row. */
const NATURAL_KEY: Record<string, string[]> = {
  users: ["openId"],
  workspaces: ["ownerId", "name"],
  chats: ["workspaceId", "title"],
  chat_messages: ["chatId", "createdAt", "content"],
};

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

async function columnsOf(client: Client, table: string): Promise<string[]> {
  const { rows } = await client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position`,
    [table],
  );
  return rows.map(r => r.column_name);
}

/** FK edges that point at `table`, as (childTable, childColumn). */
async function childEdges(client: Client, table: string): Promise<Array<{ child: string; column: string }>> {
  const { rows } = await client.query<{ child: string; column: string }>(
    `SELECT tc.table_name AS child, kcu.column_name AS column
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
        AND ccu.table_name = $1`,
    [table],
  );
  return rows;
}

/** FK columns on `table` itself: column -> referenced table. */
async function parentEdges(client: Client, table: string): Promise<Map<string, string>> {
  const { rows } = await client.query<{ column: string; ref: string }>(
    `SELECT kcu.column_name AS column, ccu.table_name AS ref
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
        AND tc.table_name = $1`,
    [table],
  );
  const map = new Map<string, string>();
  for (const r of rows) map.set(r.column, r.ref);
  return map;
}

/** target id -> source id, per table, for every row this run has mapped. */
type IdMap = Map<number, number>;

function naturalKeyOf(table: string, row: Row): string | null {
  const cols = NATURAL_KEY[table];
  if (!cols) return null;
  const parts: string[] = [];
  for (const c of cols) {
    const v = row[c];
    if (v === null || v === undefined) return null;
    parts.push(v instanceof Date ? v.toISOString() : String(v));
  }
  return parts.join("\u0001");
}

async function main() {
  const sourceUrl = process.env.SOURCE_DATABASE_URL;
  const targetUrl = process.env.TARGET_DATABASE_URL;
  if (!sourceUrl || !targetUrl) {
    console.error("Set SOURCE_DATABASE_URL (the standby) and TARGET_DATABASE_URL (the primary).");
    process.exit(1);
  }
  if (sourceUrl === targetUrl) {
    console.error("SOURCE and TARGET are the same database - refusing to run.");
    process.exit(1);
  }

  const source = new Client({ connectionString: sourceUrl });
  const target = new Client({ connectionString: targetUrl });
  await source.connect();
  await target.connect();

  console.log(APPLY ? "MODE: apply (writes to target)" : "MODE: dry run (no writes)");
  const ids: Record<string, IdMap> = {};
  const report: Array<{ table: string; imported: number; matched: number; skipped: number }> = [];

  try {
    for (const table of ORDER) {
      const sourceCols = await columnsOf(source, table);
      if (!sourceCols.length) continue; // table absent on the standby
      const targetCols = await columnsOf(target, table);
      if (!targetCols.length) {
        console.warn(`  ! ${table}: missing on target, skipped`);
        continue;
      }
      const shared = sourceCols.filter(c => targetCols.includes(c));
      const parents = await parentEdges(target, table);

      const { rows: sourceRows } = await source.query<Row>(
        `SELECT ${shared.map(quoteIdent).join(", ")} FROM ${quoteIdent(table)}`,
      );

      // Existing target rows, for natural-key matching.
      const naturalCols = NATURAL_KEY[table];
      const existing = new Map<string, Row>();
      if (naturalCols && naturalCols.every(c => targetCols.includes(c))) {
        const { rows } = await target.query<Row>(
          `SELECT ${shared.map(quoteIdent).join(", ")} FROM ${quoteIdent(table)}`,
        );
        for (const r of rows) {
          const k = naturalKeyOf(table, r);
          if (k) existing.set(k, r);
        }
      }

      ids[table] ??= new Map();
      let imported = 0;
      let matched = 0;
      let skipped = 0;

      // In a dry run nothing is inserted, so new rows have no real id yet - but
      // their children still need something to point at. Reserve ids from the
      // target sequence's current max so the dry run predicts the apply run's
      // outcome instead of cascading every child into "skipped".
      let simulatedId: number | null = null;
      if (!APPLY) {
        const { rows } = await target.query<{ max: number | null }>(
          `SELECT max(id) AS max FROM ${quoteIdent(table)} WHERE id IS NOT NULL`,
        ).catch(() => ({ rows: [{ max: null }] }));
        const current = rows[0]?.max;
        if (typeof current === "number") simulatedId = current;
      }

      for (const row of sourceRows) {
        const natural = naturalKeyOf(table, row);
        const hit = natural ? existing.get(natural) : undefined;

        if (hit) {
          // Same logical row already on the target: map it, leave target alone.
          if (typeof hit.id === "number" && typeof row.id === "number") {
            ids[table].set(row.id, hit.id);
          }
          matched += 1;
          continue;
        }

        // Rewrite every FK to the target's id for that parent. If the parent
        // was never mapped, the row cannot be placed - skip it rather than
        // inserting a dangling reference.
        const values: Row = { ...row };
        let blocked = false;
        for (const [column, refTable] of parents) {
          const value = row[column];
          if (value === null || value === undefined) continue;
          if (typeof value !== "number") continue;
          const mapped = ids[refTable]?.get(value);
          if (mapped === undefined) {
            // Parent absent from this run: it may already exist on the target
            // under the same id, which is only safe when the parent table was
            // processed and had no such row (a genuinely dangling FK).
            blocked = true;
            break;
          }
          values[column] = mapped;
        }
        if (blocked) {
          skipped += 1;
          continue;
        }

        delete values.id; // fresh id from the target sequence

        if (!APPLY) {
          imported += 1;
          // Reserve a placeholder id so children can resolve this parent.
          if (simulatedId !== null && typeof row.id === "number") {
            simulatedId += 1;
            ids[table].set(row.id, simulatedId);
          }
          continue;
        }

        const cols = Object.keys(values);
        const { rows: inserted } = await target.query<{ id: number }>(
          `INSERT INTO ${quoteIdent(table)} (${cols.map(quoteIdent).join(", ")})
           VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})
           RETURNING id`,
          cols.map(c => values[c] ?? null),
        );
        const newId = inserted[0]?.id;
        if (typeof newId === "number" && typeof row.id === "number") {
          ids[table].set(newId, row.id);
        }
        imported += 1;
      }

      report.push({ table, imported, matched, skipped });
      if (imported || matched || skipped) {
        console.log(
          `  ${table.padEnd(30)} import=${String(imported).padStart(4)} matched=${String(matched).padStart(4)} skipped=${String(skipped).padStart(3)}`,
        );
      }
    }

    // neon_auth is reported only - provider ids must not be rewritten.
    const { rows: authRows } = await source.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM neon_auth."user"`,
    ).catch(() => ({ rows: [{ n: "0" }] }));
    console.log(`\n  neon_auth."user" on source: ${authRows[0]?.n ?? "?"} (not merged - provider ids)`);

    const totalImported = report.reduce((sum, r) => sum + r.imported, 0);
    const totalMatched = report.reduce((sum, r) => sum + r.matched, 0);
    const totalSkipped = report.reduce((sum, r) => sum + r.skipped, 0);
    console.log(
      `\n${APPLY ? "Applied" : "Would import"}: ${totalImported} rows, ${totalMatched} already present, ${totalSkipped} unplaceable.`,
    );
    if (!APPLY) console.log("Re-run with --apply to write.");
  } finally {
    await source.end();
    await target.end();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
