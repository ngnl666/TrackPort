#!/bin/sh
# Daily PostgreSQL backups (spec: 每日 pg_dump), run by the `backup` compose service on the
# postgres:17-alpine image, so pg_dump always matches the server's version.
#
#   backup.sh run       one backup now
#   backup.sh schedule  one backup now, then every day at 19:00 UTC (03:00 Taipei) via crond
#   backup.sh check     restore drill: restore the newest backup into a scratch database,
#                       compare row counts with the live database, drop the scratch database
#
# Connection from the standard libpq variables: PGHOST, PGUSER, PGPASSWORD, PGDATABASE.
# Backups are custom-format dumps in /backups (a host folder), kept BACKUP_KEEP_DAYS days.
# In production the host copies them to S3 afterwards (infra/backup-s3.sh, a systemd timer).
set -eu

DIR=/backups
KEEP_DAYS="${BACKUP_KEEP_DAYS:-7}"
SCRATCH=trackport_restore_check

run() {
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  file="$DIR/trackport-$stamp.dump"
  pg_dump --format=custom --no-owner --file="$file.tmp"
  # A dump that cannot be listed would not restore either: never keep it as a backup
  pg_restore --list "$file.tmp" >/dev/null
  mv "$file.tmp" "$file"
  find "$DIR" -name 'trackport-*.dump' -mtime +"$KEEP_DAYS" -exec rm -f {} +
  echo "$(date -u +%FT%TZ) backup ok: $file ($(du -h "$file" | cut -f1)), $(ls "$DIR"/trackport-*.dump | wc -l) kept"
}

check() {
  latest=$(ls -1t "$DIR"/trackport-*.dump 2>/dev/null | head -n 1)
  if [ -z "$latest" ]; then
    echo "no backup in $DIR" >&2
    exit 1
  fi
  echo "restoring $latest into $SCRATCH"
  psql --quiet -d postgres -c "DROP DATABASE IF EXISTS $SCRATCH" -c "CREATE DATABASE $SCRATCH"
  pg_restore --no-owner --exit-on-error --dbname="$SCRATCH" "$latest"
  status=0
  for table in users conversion_jobs job_tracks canonical_tracks platform_mappings llm_calls; do
    live=$(psql -tAc "SELECT count(*) FROM $table")
    restored=$(psql -d "$SCRATCH" -tAc "SELECT count(*) FROM $table")
    # Rows written after the backup make live larger; fewer live rows than restored is wrong
    [ "$restored" -le "$live" ] || status=1
    echo "  $table: live $live, restored $restored"
  done
  psql --quiet -d postgres -c "DROP DATABASE $SCRATCH"
  [ "$status" -eq 0 ] && echo "restore check ok" || echo "restore check FAILED" >&2
  exit "$status"
}

case "${1:-run}" in
  run) run ;;
  check) check ;;
  schedule)
    run
    # Logs go to the container's stdout (docker compose logs backup)
    echo "0 19 * * * /bin/sh /backup.sh run >/proc/1/fd/1 2>&1" >/etc/crontabs/root
    exec crond -f -l 8
    ;;
  *)
    echo "usage: backup.sh run|schedule|check" >&2
    exit 2
    ;;
esac
