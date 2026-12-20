#!/usr/bin/env bash
# Copies the daily pg_dump files to S3, so the backups survive losing the EC2 instance.
# Runs on the host (not in the backup container): Amazon Linux ships the AWS CLI, and the host
# reads the instance role's credentials without any IMDS hop-limit change. Installed as the
# trackport-backup-s3 systemd timer by scripts/ec2-bootstrap.sh, 30 minutes after the dump.
#
# Target from BACKUP_S3_URI in /opt/trackport/.env (SSM /trackport/prod/BACKUP_S3_URI), e.g.
# s3://my-trackport-backups/postgres. Unset: nothing to do, so the timer is harmless before
# the bucket exists. Old copies are removed by the bucket's lifecycle rule, not by this script.
set -euo pipefail

cd /opt/trackport
uri=$(grep -E '^BACKUP_S3_URI=' .env 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d "'" || true)
if [ -z "$uri" ]; then
  echo "BACKUP_S3_URI is not set; skipping the S3 copy"
  exit 0
fi

# Only finished dumps: backup.sh writes to *.dump.tmp and renames once pg_restore --list passes
aws s3 sync backups/ "${uri%/}/" --exclude '*' --include 'trackport-*.dump' --no-progress
echo "$(date -u +%FT%TZ) s3 sync ok: $(ls backups/trackport-*.dump 2>/dev/null | wc -l) local dumps, target $uri"
