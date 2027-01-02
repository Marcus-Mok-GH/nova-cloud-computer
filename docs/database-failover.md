# Database failover to a chain of backup Postgres databases

Nova normally serves every query from the primary Postgres (Neon) behind
`DATABASE_URL`. When the primary goes away — most commonly when the Neon
project's monthly data-transfer allowance is exhausted and its compute is
suspended — the app can fail over to a warm standby kept current by runtime
chain sync. The chain holds up to twenty standbys, each in its own Neon project
with its own quota: set `BACKUP_DATABASE_URL` (first standby),
`BACKUP2_DATABASE_URL`, …, `BACKUP20_DATABASE_URL` (each requiring an
`_UNPOOLED` twin for DDL when its application URL is pooled), and the pool routes around the outage
automatically. `/api/health` and the admin console name the hop that answered:
`primary`, `backup`, `backup2`, … `backup20`.

## How it works

- `server/db/failover.ts` wraps the primary `pg.Pool` in a facade that owns a
  lazily created pool per configured standby (`server/db/chain.ts` reads the
  environment). A transient connection error (connection refused/reset/
  timeout, `57P03 cannot_connect_now`, `53300 too_many_connections`, …)
  marks that hop down for `NOVA_DB_FAILOVER_COOLDOWN_MS` (default 60 s) and
  retries the failed query on the next hop, and so on down the chain. After
  the cooldown, the next query probes the earlier hops again; the first
  success switches traffic back. A cooling hop is skipped, but the last
  configured hop always answers, so a chain of any length never
  black-holes availability. After the cooldown the primary is probed first,
  and a success switches traffic back.
- Only transient errors trigger failover. Integrity violations, syntax errors,
  and permission errors are real answers and surface immediately.
- Transactions pin one backend. If the backend dies mid-transaction the
  transaction fails — retrying it is the caller's job (same semantics as a
  single-pool outage), so a failover can surface as one failed request.
- `/api/health` reports which backend answered via `database.backend`
  (`"primary" | "backup" | "backup2" | ... | "backup20"`). Anything other than
  `primary` means the primary is down and the named hop is serving.

## Automatic runtime chain sync (`server/db/chainSync.ts`)

Failover alone keeps the app *up*; chain sync keeps every fallback *current*.
While the app runs, whichever hop is serving propagates its changes to every
other reachable hop, so the next hop in the chain always holds a
serving-capable copy — and after the monthly quota cycle resets, the previous
month's serving database syncs everyone else first, and only then does the
primary resume serving. No manual dump/load.

How it works:

- Every hop carries a change journal (`db_sync_journal`) written by AFTER-row
  triggers on every user table (migration `0080_chain_sync_journal`, also
  installed idempotently at runtime by `ensureChainSyncSchema`). Each row
  change appends one journal entry in the same transaction as the change
  itself, so the journal can never miss or reorder a committed write.
- A sync worker (interval loop in the long-running server; throttled
  opportunistic ticks from normal API traffic and `/api/health` on
  serverless) replays the serving hop's journal to each other reachable hop:
  batches of 500 entries in one transaction per target, coalesced to the
  latest change per key, inserts/updates parents-first and deletes
  children-first (FK topological order). Each target records its cursor
  (`db_sync_state.last_applied_seq`, plus which serving hop — the *origin* —
  it was advanced against) in the same transaction, so a crash mid-batch
  replays idempotently (upserts by primary key).
- Replay writes are journal-suppressed on the target (transaction-local
  `nova.chain_sync_replay` flag checked by the trigger function), so a
  target's journal only ever records changes that originated on that target
  while it was serving — no echo loops.
- When a hop returns after being unreachable, or its cursor belongs to a
  different serving hop's journal, or the serving journal was pruned past
  it, the worker falls back to a full catch-up sweep for that hop: every
  table reconciled value-by-value (source row wins unless the target row is
  strictly newer by timestamp; rows whose values differ at equal timestamps
  are still overwritten from the source — timestamps are not a content
  version), missing rows inserted, target-only rows deleted only when the
  source journal or its durable deletion tombstones prove the delete),
  sequences reset, and the cursor pinned to the journal head sampled when
  the sweep opened, with any entries committed after that boundary replayed
  before the cursor is recorded. A target missing an application table
  fails the sweep without advancing its cursor.
- **Failback gating:** the pool consults `isPrimaryCaughtUp` before routing
  back to a recovered primary. The gate passes only when the primary's
  cursor was advanced against the *current* serving hop's journal, covers
  its visible head, and the target has completed an initialization sweep
  (or a replay provably starting at the journal's first entry). While gated
  — including before the gate has ever run — traffic keeps serving from
  the standby and
  `/api/health` keeps naming the standby. This is what makes the monthly
  cycle safe: last month's serving database syncs everyone, then the primary
  resumes — with no data loss and no manual step.
- Dead hops are skipped and retried with backoff (pool cooldown + a 5-minute
  connect backoff), so a quota-suspended hop is not dialed on every tick.
  The serving journal is pruned once every origin-matching target has passed
  a row, with a hard retention cap (200k rows kept, pruned oldest-first past
  800k) so a permanently dead hop cannot grow it without bound — a lagging
  hop simply sweeps on return.
- Per-hop journal lag is exposed by the `admin.databaseStatus` API
  (`chainSync` field), read from the serving hop only — reading it never
  dials a fallback. No console UI renders this field yet; it is API-only.

Chain sync supersedes the legacy two-way reconciler for data movement: while
chain sync is on (the default), the legacy reconciler never schedules —
even with `NOVA_DB_RECONCILE=on` left in the environment (the two writers
would conflict). To fall back to the old behaviour you must set BOTH
`NOVA_DB_CHAIN_SYNC=off` AND `NOVA_DB_RECONCILE=on`; with chain sync off
and reconcile unset, failback performs no automatic merge at all.

### Known limitations of runtime chain sync

These are open risks, not solved problems; the mitigations in place narrow
but do not close them:

- **Commit ordering is approximated, not proven.** Journal seqs are
  allocated inside the writing transaction, so seq order is allocation
  order, not commit order. Replay and sweeps hold back entries younger than
  a 5-second lag window and stop at the first lagged entry, which makes a
  later entry overtaking an in-flight earlier one unlikely — but a
  transaction open longer than the lag window can still commit out of
  order. There is no commit-timestamp ordering in the journal today.
- **No standby write fence at failback.** The gate samples the serving
  standby's journal head as its last proof step and the pool re-checks
  that the serving hop did not change, but a standby write committing in
  that final instant would be stranded when traffic moves to the primary.
  Closing this fully needs a standby-side write fence (e.g. revoking write
  access or a role epoch checked by the trigger) and is future work.
- **Serving ownership is per-process.** Each process's pool decides its
  own serving hop from routing state; there is no cross-process lease, so
  two processes disagreeing during a partition can each serve writes from
  different hops. The per-target advisory lock serializes replay/sweep
  across instances, but it does not elect a single writer.
- **Do not combine with logical replication.** If a hop is also a logical
  replication subscriber, chain-sync replay writes (even with journal
  capture suppressed) and replication applies can double-write the same
  rows. Pick one data-movement mechanism per hop.
- **Rollback gap.** Rows written while chain sync was off, or before its
  triggers were installed on a hop, have no journal entries and no
  tombstones. The first sweep after enabling sync copies existing rows,
  but deletes made in that window are invisible to it and can resurrect
  when the affected hop rejoins. Install triggers before serving writes
  (bootstrap does this) and treat any pre-existing divergence as manual
  reconciliation work.

## Quotas and sync traffic

Each standby should be a separate Neon project (or another independent Postgres
host), so it has its own quota. Runtime chain sync uses ordinary database
connections and queries to read the serving journal and write other hops; do
not assume that it is a free logical-replication stream. Keep chain sync as the
single row-data movement mechanism: logical replication alongside it can
apply the same writes twice.

## One-time setup

1. Create or choose each standby database. Keep the numbering consistent with
   its `BACKUPn_DATABASE_URL` variable; gaps are allowed.
2. In the Vercel Production environment, set the pooled
   `BACKUPn_DATABASE_URL` and its direct `_UNPOOLED` twin for every
   hop that should participate. The twin is required when the application URL
   is pooled; a direct application URL needs no twin.
   Configure the matching `NEON_AUTH_BACKUPn_BASE_URL`
   too when Neon Auth is used.
3. Redeploy. On server startup (or the first database-backed serverless
   request), the runtime migrator applies committed schema migrations to the
   primary and every configured hop. An unavailable hop is retried
   automatically after a five-minute backoff; it is not necessary to run SQL
   manually for each backup.
4. Runtime chain sync installs its journal/triggers and catches up reachable
   hops. Check `/api/health` or the admin Database card for the serving hop
   and read per-hop sync lag from the `chainSync` field of the admin-only
   `admin.databaseStatus` API; neither health nor the card displays lag.

Only databases whose URLs are configured in the running app can be reached;
adding a Neon project by itself does not add it to the chain.

## Caveats

- **Schema migrations are automatic for configured hops.** The runtime
  migrator applies each committed migration to the primary, serving standby,
  and all other configured URLs. Unavailable hops are retried after a
  five-minute backoff. `pnpm run db:migrate:deploy` remains primary-only; a
  database with no configured URL cannot be discovered or migrated.
- **Sequences.** Runtime chain-sync catch-up sweeps reset sequence positions.
  If data is copied outside that mechanism, reset the affected sequences before
  allowing inserts.
- **Neon Auth.** If the deployment uses Neon Auth, the auth tables live in the
  primary's managed schema and are not replicated. Every standby in the chain
  is its own Neon project with its own Neon Auth instance: point
  `NEON_AUTH_BACKUP3_BASE_URL` (…`NEON_AUTH_BACKUP20_BASE_URL`) at the matching
  instance so the proxy and the JWKS verifier can walk the same order as the
  database chain. A standby's identity directory starts empty (see
  "Login verification" below). Session cookies are HMAC-verified locally, so
  existing sessions keep working on a cold hop.
- **Cooling off writes.** While failed over, the app writes to the serving
  standby. Chain sync replays those writes to the other configured hops,
  including the primary, before the failback gate allows traffic to return.

## Failback procedure

With chain sync on (the default), failback is automatic: when the primary
comes back, the pool's failback gate holds traffic on the serving standby
while the worker replays/sweeps the standby's journal onto the primary, and
traffic returns only once the primary provably holds every change. Nothing
to run.

With `NOVA_DB_CHAIN_SYNC=off` (legacy mode), when the primary is healthy
again (new billing cycle / upgraded plan):

1. Let the app switch back on its own (cooldown expiry probes the primary) or
   redeploy to force a fresh pool.
2. Any rows written to the standby during the outage exist only on the
   standby. To preserve them, dump the changed tables from the standby and
   load them into the primary before reopening traffic:
   `pg_dump --data-only --table=<table> $BACKUP_DATABASE_URL | psql $DATABASE_URL`.
3. Re-sync sequence positions on the primary, e.g.
   `SELECT setval(pg_get_serial_sequence('<table>','id'), (SELECT max(id) FROM <table>));`
   for every serial/identity column.
4. If chain sync remains disabled, reconcile any additional backup data
   separately before returning traffic; runtime catch-up is off in this mode.

## Second and further standbys (`BACKUP2_DATABASE_URL` … `BACKUP20_DATABASE_URL`)

Further hops handle an outage that takes several Neon projects down at once.
The pool walks `primary -> backup -> backup2 -> ... -> backupN`; the runtime
migrator applies schema changes to every configured hop, and chain sync copies
row changes to every reachable hop. Each standby requires a direct
`_UNPOOLED` URL for DDL when its application URL is pooled, and its own `NEON_AUTH_BACKUPn_BASE_URL` when Neon Auth
is enabled. A database not configured in the running app is not reachable by
either automatic process.

When an organisation is managed by Vercel, provision the Neon project through
the Vercel integration, then add its pooled and direct URLs to the Production
environment and redeploy. There is no per-backup `apply-schema` or manual row
copy step with the default runtime chain sync.

Each standby's Neon Auth identity directory is separate. Existing sessions
can be verified locally and re-provision their database identity row on a
cold hop; new sign-ins and JWKS verification require the matching
`NEON_AUTH_BACKUPn_BASE_URL`. The row-sync chain includes the `users` table,
so adopted identities can later sync back before failback.

## Inspecting the chain (`/app/admin/database`)

The admin console's Database tab (`/app/admin/database`, tRPC
`admin.databaseStatus`) is the read-only operational view of everything above:

- **Serving from** - the hop the pool would route to right now
  (`primary` / `backup` / `backup2` / … / `backup20`), the same value
  `/api/health` prints.
- **One row per configured hop** - host (never the connection string),
  `Available` / `Unavailable`, a `serving` badge on the active hop, how long
  is left in its failover cooldown, and the last transient error with its
  timestamp. A hop shown as unavailable without a cooldown means the pool is
  skipping it, not that it failed a check just now.
- **Probe now** - dials each configured hop once (`select 1`, 4 s connect
  bound) and reports latency or the exact failure. It is a deliberate click
  because a probe wakes a suspended free-plan compute and counts as downtime
  spend; the default view reads only in-memory pool bookkeeping, so opening
  the tab costs no I/O and cannot wake anything.
- **Reconciliation** - `db_reconciliation_state` rows with their epoch and
  `last_verified_at`, plus whether `NOVA_DB_RECONCILE=on`. Without it a
  failback does not merge the two databases automatically.
- **Chain sync** - per-hop journal lag against the serving database
  (`lastAppliedSeq`, `journalHead`, `lag`, `caughtUp`, `lastError`), read
  from the serving hop's mirrored cursors. Exposed by the API only; the
  console tab does not render this field yet.

The endpoint is admin-only (`adminProcedure`) because the hostnames describe
the infrastructure. `/api/health` stays the public surface and keeps answering
only `ok` plus the active backend name.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Primary connection string (pooled). Required. |
| `DATABASE_URL_UNPOOLED` | Primary direct URL (migrations). Required when `DATABASE_URL` is pooled. |
| `BACKUP_DATABASE_URL` | Standby connection string. When set, failover is enabled. |
| `BACKUP2_DATABASE_URL` | Second standby (pooled). Optional third hop. |
| `BACKUP2_DATABASE_URL_UNPOOLED` | Second standby direct URL (schema/DDL). Required when its application URL is pooled. |
| `BACKUP3_DATABASE_URL` … `BACKUP20_DATABASE_URL` | Further standbys (pooled), each requiring an `_UNPOOLED` direct URL for DDL when its application URL is pooled. Each one appends a hop. |
| `NEON_AUTH_BACKUP_BASE_URL`, `NEON_AUTH_BACKUP2_BASE_URL` … `NEON_AUTH_BACKUP20_BASE_URL` | Each standby's own Neon Auth endpoint, in chain order. |
| `NOVA_DB_FAILOVER_COOLDOWN_MS` | How long to stay on the standby before re-probing the primary (default 60000). |
| `NOVA_DB_CHAIN_SYNC` | `off` disables runtime chain sync (and re-enables the legacy reconciler). Anything else leaves it on. |
| `NOVA_DB_SYNC_INTERVAL_MS` | Chain-sync tick cadence for the long-running server loop and the serverless kick throttle (default 15000). |
See `docs/database-role-flip.md` for the deliberate, permanent role swap
(promote the standby to primary, re-point replication) and for recovering
when the pair froze before the standby caught up.
