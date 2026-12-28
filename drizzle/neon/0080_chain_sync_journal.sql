-- Chain-wide runtime sync: every hop keeps a change journal written by
-- triggers (so each row change is captured atomically with the write that
-- made it), plus a per-target replay cursor and a role/epoch ledger. The
-- sync worker (server/db/chainSync.ts) replays the serving database's
-- journal to every other reachable hop, and gates failback until the
-- primary has caught up. See docs/database-failover.md.
CREATE TABLE IF NOT EXISTS "db_sync_journal" (
  "seq" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "table_name" varchar(128) NOT NULL,
  "op" varchar(8) NOT NULL,
  "pk_json" jsonb NOT NULL,
  "row_json" jsonb,
  "changed_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "db_sync_journal_seq_idx" ON "db_sync_journal" ("seq");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "db_sync_state" (
  "backend" varchar(32) PRIMARY KEY,
  "epoch" integer NOT NULL DEFAULT 0,
  "origin_backend" varchar(32) NOT NULL DEFAULT '',
  "last_applied_seq" bigint NOT NULL DEFAULT 0,
  "last_sync_at" timestamp with time zone,
  "last_error" text,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
