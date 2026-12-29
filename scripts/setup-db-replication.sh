#!/usr/bin/env bash
# Bootstraps logical replication from the primary Postgres (DATABASE_URL) to
# one or more standbys for Nova database failover. Idempotent: re-running skips
# objects that already exist. See docs/database-failover.md.
#
# Usage:
#   DATABASE_URL=<primary direct URL> \
#   BACKUP_DATABASE_URL=<standby 1> [BACKUP2_DATABASE_URL=<standby 2> ...] \
#   scripts/setup-db-replication.sh [NUMBER ...]
#
#   scripts/setup-db-replication.sh            # every configured BACKUP*_DATABASE_URL
#   scripts/setup-db-replication.sh 3 4        # only BACKUP3_DATABASE_URL and BACKUP4_DATABASE_URL
#
# Naming: standby 1 is `nova_backup` (slot `nova_backup_slot`, subscription
# `nova_backup_sub`); standby N (N >= 2) is `nova_backupN`. All standbys share
# one publication on the primary (`nova_backup_pub`) and each has its own slot.
set -euo pipefail

PUBLICATION="nova_backup_pub"
MAX_STANDBY=20

require_tool() { command -v "$1" >/dev/null 2>&1 || { echo "missing required tool: $1" >&2; exit 1; }; }
require_tool psql
require_tool pg_dump
require_tool pg_isready

: "${DATABASE_URL:?set DATABASE_URL to the primary direct (un-pooled) connection string}"

standby_url_var() { if [ "$1" -eq 1 ]; then echo "BACKUP_DATABASE_URL"; else echo "BACKUP${1}_DATABASE_URL"; fi; }
standby_direct_var() { if [ "$1" -eq 1 ]; then echo "BACKUP_DATABASE_URL_UNPOOLED"; else echo "BACKUP${1}_DATABASE_URL_UNPOOLED"; fi; }
standby_name() { if [ "$1" -eq 1 ]; then echo "nova_backup"; else echo "nova_backup$1"; fi; }

# Which standbys to set up: the arguments, or every configured one.
numbers=()
if [ "$#" -gt 0 ]; then
  numbers=("$@")
else
  for n in $(seq 1 "$MAX_STANDBY"); do
    var="$(standby_url_var "$n")"
    if [ -n "${!var:-}" ]; then numbers+=("$n"); fi
  done
fi
if [ "${#numbers[@]}" -eq 0 ]; then
  echo "No standbys configured. Set BACKUP_DATABASE_URL (and optionally BACKUP2..BACKUP20_DATABASE_URL)." >&2
  exit 1
fi

echo "==> Checking connectivity"
pg_isready -d "$DATABASE_URL" >/dev/null
for n in "${numbers[@]}"; do
  var="$(standby_url_var "$n")"
  : "${!var:?set $var to the standby connection string}"
  pg_isready -d "${!var}" >/dev/null
done

echo "==> Enabling logical replication on the primary (project-owner connection required)"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET wal_level = logical;" || {
  echo "could not set wal_level=logical; enable Logical replication in the Neon project settings instead" >&2
  exit 1
}
# Neon applies wal_level changes without a restart; the publication check below
# fails loudly if it has not taken effect yet.

echo "==> Ensuring publication $PUBLICATION on the primary"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -t -A -c "SELECT count(*) FROM pg_publication WHERE pubname = '$PUBLICATION'" | grep -q "^1$" \
  || psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "CREATE PUBLICATION $PUBLICATION FOR ALL TABLES"

for n in "${numbers[@]}"; do
  URL_VAR="$(standby_url_var "$n")"
  URL="${!URL_VAR}"
  NAME="$(standby_name "$n")"
  SLOT="${NAME}_slot"
  SUB="${NAME}_sub"

  echo
  echo "==> Standby $n ($NAME)"

  echo "--> Ensuring replication slot $SLOT on the primary"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -t -A -c "SELECT count(*) FROM pg_replication_slots WHERE slot_name = '$SLOT'" | grep -q "^1$" \
    || psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "SELECT pg_create_logical_replication_slot('$SLOT', 'pgoutput')"

  echo "--> Applying schema to the standby (the initial data copy happens via the subscription)"
  pg_dump --schema-only --no-owner --no-privileges "$DATABASE_URL" \
    | grep -v -E "^(CREATE|ALTER|DROP) (PUBLICATION|SUBSCRIPTION)" \
    | psql "$URL" -v ON_ERROR_STOP=1 -q

  echo "--> Ensuring subscription $SUB on the standby"
  if ! psql "$URL" -v ON_ERROR_STOP=1 -t -A -c "SELECT count(*) FROM pg_subscription WHERE subname = '$SUB'" | grep -q "^1$"; then
    # The connection string carries credentials, so it goes through a
    # private temp file rather than psql variables (which do not interpolate
    # inside -c strings) or the command line. The subscription name itself
    # becomes the application_name, which is what verify-db-sync.sh expects;
    # CREATE SUBSCRIPTION has no application_name parameter on PG18.
    SUB_SQL="$(mktemp)"
    chmod 600 "$SUB_SQL"
    printf "CREATE SUBSCRIPTION %s CONNECTION '%s' PUBLICATION %s WITH (create_slot = false, slot_name = '%s', copy_data = true, connect = true, enabled = true);\n" \
      "$SUB" "$DATABASE_URL" "$PUBLICATION" "$SLOT" > "$SUB_SQL"
    psql "$URL" -v ON_ERROR_STOP=1 -f "$SUB_SQL"
    rm -f "$SUB_SQL"
  fi
  # A subscription that was disabled (or whose worker stopped) is re-enabled.
  psql "$URL" -v ON_ERROR_STOP=1 -c "ALTER SUBSCRIPTION $SUB ENABLE" >/dev/null

  echo "--> Verifying $SUB (waiting up to 120s for the initial copy to finish)"
  for _ in $(seq 1 60); do
    STATE="$(psql "$URL" -v ON_ERROR_STOP=1 -t -A -c "SELECT s.subenabled || '|' || coalesce(st.received_lsn::text, 'null') FROM pg_subscription s LEFT JOIN pg_stat_subscription st ON st.subid = s.oid WHERE s.subname = '$SUB'")"
    if [ "${STATE##*|}" != "null" ]; then break; fi
    sleep 2
  done
  psql "$URL" -v ON_ERROR_STOP=1 -c "SELECT s.subname, s.subenabled, st.received_lsn, st.last_msg_receipt_time FROM pg_subscription s LEFT JOIN pg_stat_subscription st ON st.subid = s.oid WHERE s.subname = '$SUB'"
done

echo
echo "==> Replication state on the primary"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "SELECT application_name, state, sent_lsn, replay_lsn FROM pg_stat_replication ORDER BY application_name"

echo
echo "Done. Set the matching BACKUP*_DATABASE_URL variables in the Vercel project (Production) and redeploy."
echo "Note: run future schema migrations against every standby too; DDL does not replicate."
echo "Run scripts/verify-db-sync.sh to compare every standby with the primary."
