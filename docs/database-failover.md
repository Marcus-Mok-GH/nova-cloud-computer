# Database failover to a chain of backup Postgres databases

Nova normally serves every query from the primary Postgres (Neon) behind
`DATABASE_URL`. When the primary goes away — most commonly when the Neon
project's monthly data-transfer allowance is exhausted and its compute is
suspended — the app can fail over to a warm standby kept current with logical
replication. The chain holds up to twenty standbys, each in its own Neon project
with its own quota: set `BACKUP_DATABASE_URL` (first standby),
`BACKUP2_DATABASE_URL`, …, `BACKUP20_DATABASE_URL` (each with an optional
`_UNPOOLED` twin for DDL), and the pool routes around the outage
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

## Why the standby does not double the egress usage

The 5 GB transfer allowance is **per Neon project**, not per account. Keep the
standby in a **separate Neon project** (a second free project in another
organization, or any other Postgres host) and it has its own allowance.

While the primary is up, the standby consumes only the replication stream —
the logical changes your workload writes (WAL), typically tens to low hundreds
of MB/month for a chat workload versus the ~5 GB of query result egress. When
the primary is suspended, replication stops (nothing left to send) and the app
serves from the standby's own untouched quota.

## One-time setup

Requires `psql`, `pg_dump`, and `pg_isready` on PATH (Postgres 16 client tools).

```bash
# Primary (the project Vercel already points at) and a fresh standby project:
export DATABASE_URL="postgresql://…primary…"        # direct, un-pooled URL
export BACKUP_DATABASE_URL="postgresql://…standby…"
export BACKUP3_DATABASE_URL="postgresql://…standby-3…"
export BACKUP4_DATABASE_URL="postgresql://…standby-4…"
export BACKUP5_DATABASE_URL="postgresql://…standby-5…"
export BACKUP6_DATABASE_URL="postgresql://…standby-6…"
./scripts/setup-db-replication.sh            # every configured BACKUP*_DATABASE_URL
# ./scripts/setup-db-replication.sh 3 4 5 6  # or only the named standbys
```

The script:

1. Enables logical replication on the primary (requires the project-owner
   connection string) and creates the `nova_backup_pub` publication plus the
   per-standby replication slots (`nova_backup_slot`, `nova_backup2_slot`,
   … `nova_backup6_slot`).
2. Applies the schema to each standby (schema-only `pg_dump` — DDL does not
   replicate).
3. Creates the per-standby subscriptions (`nova_backup_sub`,
   `nova_backup2_sub`, …). The initial table copy is a one-time full read of
   the primary (~the size of your data) counted against the primary's
   allowance; after that only the change stream flows. Re-running the script
   is safe: it skips objects that exist and re-enables disabled
   subscriptions.
4. Waits for the initial copy to finish and prints `pg_stat_replication`.

Run `scripts/verify-db-sync.sh` afterwards (and any time) to compare every
standby's row counts and migration ledger with the primary and report the
replication lag; it exits non-zero when anything differs.

Then set the matching variables in the Vercel project (Production) and
redeploy:

```bash
npx vercel env add BACKUP3_DATABASE_URL production          # pooled URL
npx vercel env add BACKUP3_DATABASE_URL_UNPOOLED production # direct URL
# ... BACKUP4, BACKUP5, BACKUP6, and so on, up to BACKUP20
# Neon Auth for the same hop (each standby has its own Neon Auth instance):
npx vercel env add NEON_AUTH_BACKUP3_BASE_URL production
```

## Caveats

- **DDL does not replicate.** After any schema migration, apply it to every
  standby too: `DATABASE_URL=$BACKUP3_DATABASE_URL_UNPOOLED pnpm exec tsx scripts/apply-schema.ts`
  (repeat per hop; `pnpm run db:migrate:deploy` only migrates the primary).
  Drifted schema makes a standby fail in confusing ways mid-outage.
- **Sequences do not replicate.** Logical replication carries row data, not
  sequence positions. After a failback, re-sync sequences on the primary (see
  the failback procedure) or inserts will collide.
- **Neon Auth.** If the deployment uses Neon Auth, the auth tables live in the
  primary's managed schema and are not replicated. Every standby in the chain
  is its own Neon project with its own Neon Auth instance: point
  `NEON_AUTH_BACKUP3_BASE_URL` (…`NEON_AUTH_BACKUP20_BASE_URL`) at the matching
  instance so the proxy and the JWKS verifier can walk the same order as the
  database chain. A standby's identity directory starts empty (see
  "Login verification" below). Session cookies are HMAC-verified locally, so
  existing sessions keep working on a cold hop.
- **Cooling off writes.** The standby is read-mostly: while failed over, the
  app writes to it. Those writes do **not** flow back to the primary
  automatically *by logical replication* — chain sync (above) is what flows
  them back, by replaying the serving hop's journal to the primary before
  failback.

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
4. Re-run the setup script's subscription step if the standby fell far behind
   or the slot was dropped.

## Second and further standbys (`BACKUP2_DATABASE_URL` … `BACKUP20_DATABASE_URL`)

Further hops for the outage that takes **several** Neon databases down at
once - the quota refusal is per project, but nova-neon and nova-backup have
been known to exhaust theirs together. With `BACKUP_DATABASE_URL` set, the
pool walks `primary -> backup -> backup2 -> ... -> backupN`, giving each hop
its own cooldown (the earlier hops are re-probed after it expires; the last
hop keeps answering even while cooling, so a chain never black-holes
availability). `BACKUP3_DATABASE_URL` through `BACKUP20_DATABASE_URL` follow
the same pattern, each with an optional `_UNPOOLED` twin and a
`NEON_AUTH_BACKUPn_BASE_URL` for its own Neon Auth instance. The reconciler
still only compares the primary with the first standby.

Provisioning: the Neon API refuses `POST /projects` when the
organization is managed by Vercel, so create it through Vercel instead:

```bash
npx vercel integration add neon --name nova-backup-2 --prefix BACKUP2 \
  --no-env-pull
DATABASE_URL=$BACKUP2_DATABASE_URL_UNPOOLED pnpm exec tsx scripts/apply-schema.ts
npx vercel env add BACKUP2_DATABASE_URL production          # pooled URL
npx vercel env add BACKUP2_DATABASE_URL_UNPOOLED production # direct URL
```

Caveats for the second standby:

- **It is cold.** The replication subscription needs the primary
  reachable, so it starts schema-only and only picks up writes made
  while it is actively serving. Those writes do not flow back
  automatically (same failback discipline as the first standby).
- **Reconciliation stays primary <-> backup.** The reconciler compares
  the primary pair; bring the second standby back in line with the
  failback dump/reload procedure if it served traffic.
- **Login verification.** Session cookies are HMAC-verified locally,
  and a verified cookie re-provisions its missing identity row on a
  cold standby (openId + name only; the next real sign-in refills the
  email, same openId so failback cannot fork an account), so existing
  sessions keep working. New sign-ins, OTP, and bearer/JWKS checks
  need the Neon Auth service - on the primary project - and the proxy
  and JWKS config now walk `NEON_AUTH_BASE_URL` ->
  `NEON_AUTH_BACKUP_BASE_URL` -> `NEON_AUTH_BACKUP2_BASE_URL`: the
  second backup's own Neon Auth instance (provisioned on
  `nova-backup-2`), which answered JWKS 200 while both original
  instances returned quota-402, so the network side of login
  verification redirects to the backup backup database too. Its
  identity directory starts empty; a subject minted there is adopted
  into the existing row by email on the next real sign-in (#372), and
  the standby sync must still include the `users` table (login
  identity), not just workspace data.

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
| `DATABASE_URL_UNPOOLED` | Primary direct URL (migrations). Optional. |
| `BACKUP_DATABASE_URL` | Standby connection string. When set, failover is enabled. |
| `BACKUP2_DATABASE_URL` | Second standby (pooled). Optional third hop. |
| `BACKUP2_DATABASE_URL_UNPOOLED` | Second standby direct URL (schema/DDL). Optional. |
| `BACKUP3_DATABASE_URL` … `BACKUP20_DATABASE_URL` | Further standbys (pooled), each with an optional `_UNPOOLED` direct URL for DDL. Each one appends a hop. |
| `NEON_AUTH_BACKUP_BASE_URL`, `NEON_AUTH_BACKUP2_BASE_URL` … `NEON_AUTH_BACKUP20_BASE_URL` | Each standby's own Neon Auth endpoint, in chain order. |
| `NOVA_DB_FAILOVER_COOLDOWN_MS` | How long to stay on the standby before re-probing the primary (default 60000). |
| `NOVA_DB_CHAIN_SYNC` | `off` disables runtime chain sync (and re-enables the legacy reconciler). Anything else leaves it on. |
| `NOVA_DB_SYNC_INTERVAL_MS` | Chain-sync tick cadence for the long-running server loop and the serverless kick throttle (default 15000). |
See `docs/database-role-flip.md` for the deliberate, permanent role swap
(promote the standby to primary, re-point replication) and for recovering
when the pair froze before the standby caught up.
