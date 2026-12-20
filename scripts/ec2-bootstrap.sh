#!/usr/bin/env bash
# Run once on a fresh EC2 instance (Amazon Linux 2023, t3.small): sudo bash ec2-bootstrap.sh
# Installs Docker and the Compose plugin, creates 2 GB of swap and /opt/trackport, and installs
# the timer that copies backups to S3. Safe to run again on an existing instance.
set -euo pipefail

COMPOSE_VERSION="${COMPOSE_VERSION:-v2.40.3}"
DEPLOY_USER="${DEPLOY_USER:-ec2-user}"

dnf install -y docker
systemctl enable --now docker
usermod -aG docker "$DEPLOY_USER"

mkdir -p /usr/local/lib/docker/cli-plugins
curl -fsSL "https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-x86_64" \
  -o /usr/local/lib/docker/cli-plugins/docker-compose
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose

# 2 GiB RAM + 2 GB swap; low swappiness so swap is used only under real pressure
if [ ! -f /swapfile ]; then
  dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile swap swap defaults 0 0' >> /etc/fstab
fi
sysctl -w vm.swappiness=10
echo 'vm.swappiness=10' > /etc/sysctl.d/99-trackport.conf

install -d -o "$DEPLOY_USER" -g "$DEPLOY_USER" /opt/trackport

# Daily S3 copy of the pg_dump files, 30 minutes after the backup container's 19:00 UTC dump.
# The deploy copies infra/backup-s3.sh to /opt/trackport; until it has, or until BACKUP_S3_URI
# is set, a run does nothing. Persistent: a run missed while the instance was off happens at boot
cat > /etc/systemd/system/trackport-backup-s3.service <<EOF
[Unit]
Description=Copy TrackPort database backups to S3
ConditionPathExists=/opt/trackport/backup-s3.sh

[Service]
Type=oneshot
User=$DEPLOY_USER
ExecStart=/bin/bash /opt/trackport/backup-s3.sh
EOF
cat > /etc/systemd/system/trackport-backup-s3.timer <<'EOF'
[Unit]
Description=Daily S3 copy of TrackPort database backups

[Timer]
OnCalendar=*-*-* 19:30:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now trackport-backup-s3.timer

docker --version
docker compose version
free -h
echo "Done. Log out and back in so the docker group applies to $DEPLOY_USER."
