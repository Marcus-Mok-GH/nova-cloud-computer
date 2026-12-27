#!/usr/bin/env bash
# Compares every configured standby (BACKUP_DATABASE_URL, BACKUP2..BACKUP10_DATABASE_URL)
# with the primary (DATABASE_URL): row counts for every published table, the
# migration ledger, and the logical-replication state. Exit code 1 when any
# standby differs, so CI (or a cron) can "ENSURE they are synced".
#
# Usage: DATABASE_URL=<primary direct URL> [BACKUP..._DATABASE_URL=...] scripts/verify-db-sync.sh
# Optional: SYNC_MAX_LAG_BYTES (default 0) - tolerated lag between primary and standby replay.
set -euo pipefail

require_tool() { command -v "$1" >/dev/null 2>&1 || { echo "missing required tool: $1" >&2; exit 1; }; }
require_tool psql
: "${DATABASE_URL:?set DATABASE_URL to the primary direct (un-pooled) connection string}"
PUBLICATION="${PUBLICATION:-nova_backup_pub}"
MAX_STANDBY=10

q() { psql "$1" -v ON_ERROR_STOP=1 -t -A -c "$2"; }

echo "==> Tables published from the primary ($PUBLICATION)"
TABLES=()
while IFS= read -r table; do [ -n "$table" ] && TABLES+=("$table"); done < <(
  # Schema-qualified: a publication can span schemas (public + drizzle), and
  # bare names would silently resolve through search_path or fail outright.
  q "$DATABASE_URL" "SELECT schemaname || '.' || tablename FROM pg_publication_tables WHERE pubname = '$PUBLICATION' ORDER BY 1"
)
if [ "${#TABLES[@]}" -eq 0 ]; then
  echo "No published tables found. Run scripts/setup-db-replication.sh first." >&2
  exit 1
fi
echo "    ${#TABLES[@]} tables"

declare -A PRIMARY
for table in "${TABLES[@]}"; do
  PRIMARY[$table]="$(q "$DATABASE_URL" "SELECT count(*) FROM $table")"
done
# The applied migration position (the newest folderMillis), not the row count:
# ledgers applied in different batches can hold different numbers of rows while
# being at the same schema version. The runtime migrator only reads this value.
PRIMARY_MIGRATIONS="$(q "$DATABASE_URL" "SELECT coalesce(max(created_at)::text, 'none') FROM drizzle.__drizzle_migrations")"

failed=0
for n in $(seq 1 "$MAX_STANDBY"); do
  if [ "$n" -eq 1 ]; then var="BACKUP_DATABASE_URL"; name="nova_backup"; else var="BACKUP${n}_DATABASE_URL"; name="nova_backup$n"; fi
  URL="${!var:-}"
  [ -n "$URL" ] || continue
  echo
  echo "==> Standby $n ($name): $(python3 -c "import sys;from urllib.parse import urlsplit;print(urlsplit(sys.argv[1]).hostname)" "$URL" 2>/dev/null || echo '?')"

  # Replication state first: a subscription that is not streaming explains any
  # row-count difference below, so report it before the table comparison.
  # Fully qualified column names: pg_stat_subscription also exposes subname,
  # so the bare name is ambiguous on newer Postgres versions.
  if ! q "$URL" "SELECT 'subscription ' || s.subname || ': enabled=' || s.subenabled || ' received_lsn=' || coalesce(st.received_lsn::text, 'none') || ' last_msg=' || coalesce(st.last_msg_receipt_time::text, 'never') FROM pg_subscription s LEFT JOIN pg_stat_subscription st ON st.subid = s.oid ORDER BY s.subname" \
    | sed 's/^/    /'; then
    echo "    WARNING: standby $n is unreachable - counts below will report missing"
    failed=1
  fi
  PRIMARY_LSN="$(q "$DATABASE_URL" "SELECT pg_current_wal_lsn()")"

  standby_migrations="$(q "$URL" "SELECT coalesce(max(created_at)::text, 'none') FROM drizzle.__drizzle_migrations" 2>/dev/null || echo "missing")"
  if [ "$standby_migrations" != "$PRIMARY_MIGRATIONS" ]; then
    echo "    MIGRATIONS differ: primary@$PRIMARY_MIGRATIONS standby@$standby_migrations"
    failed=1
  fi

  missing=0
  for table in "${TABLES[@]}"; do
    count="$(q "$URL" "SELECT count(*) FROM $table" 2>/dev/null || echo "missing")"
    if [ "$count" != "${PRIMARY[$table]}" ]; then
      echo "    $table: primary=${PRIMARY[$table]} standby=$count"
      missing=$((missing + 1))
    fi
  done
  if [ "$missing" -eq 0 ]; then
    echo "    all ${#TABLES[@]} table row counts match the primary"
  else
    echo "    $missing table(s) differ"
    failed=1
  fi

  # Replay lag: how far the standby's applied LSN trails the primary's current
  # WAL. 0 bytes means fully caught up at this instant.
  replay="$(q "$URL" "SELECT coalesce(latest_end_lsn::text, 'none') FROM pg_stat_subscription LIMIT 1")"
  lag="$(q "$DATABASE_URL" "SELECT coalesce(($PRIMARY_LSN::pg_lsn - coalesce((SELECT max(replay_lsn) FROM pg_stat_replication WHERE application_name = '$name' || '_sub'), '0/0'::pg_lsn))::bigint, -1)")"
  echo "    standby replay_lsn=$replay primary_wal=$PRIMARY_LSN lag_bytes=$lag (max ${SYNC_MAX_LAG_BYTES:-0})"
  if [ "$lag" -lt 0 ] || [ "$lag" -gt "${SYNC_MAX_LAG_BYTES:-0}" ]; then
    echo "    WARNING: lag exceeds the allowed ${SYNC_MAX_LAG_BYTES:-0} bytes"
    failed=1
  fi
done

echo
if [ "$failed" -ne 0 ]; then
  echo "NOT SYNCED: at least one standby differs from the primary." >&2
  exit 1
fi
echo "All configured standbys match the primary."
