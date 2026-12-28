-- Chain-sync review fixes: durable deletion tombstones plus an
-- `initialized` marker on the per-target replay state.
--
-- `db_sync_tombstone` holds one row per (table, pk) ever deleted on a hop,
-- written by the journal trigger function in the same transaction as the
-- delete. Journal pruning can therefore never discard the only proof a
-- later sweep needs to remove a deleted row from a lagging target.
--
-- `db_sync_state.initialized` distinguishes "target has completed a sweep
-- (or a replay provably starting at the journal's first seq)" from "cursor
-- happens to be 0 because nothing has ever synced": without it, a fresh
-- target against an empty journal would be certified caught up while
-- holding none of the source's pre-trigger rows.
--
-- The runtime installer (server/db/chainSync.ts ensureChainSyncSchema)
-- applies both idempotently as well, so hops that only ever ran the
-- installer still converge. See docs/database-failover.md.
CREATE TABLE IF NOT EXISTS "db_sync_tombstone" (
  "table_name" varchar(128) NOT NULL,
  "pk_json" jsonb NOT NULL,
  "deleted_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("table_name", "pk_json")
);
--> statement-breakpoint
ALTER TABLE "db_sync_state" ADD COLUMN IF NOT EXISTS "initialized" boolean NOT NULL DEFAULT false;
