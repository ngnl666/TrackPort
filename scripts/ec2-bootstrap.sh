#!/usr/bin/env bash
# Run once on a fresh EC2 instance (Amazon Linux 2023, t3.small): sudo bash ec2-bootstrap.sh
# Installs Docker and the Compose plugin, creates 2 GB of swap and /opt/trackport.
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

docker --version
docker compose version
free -h
echo "Done. Log out and back in so the docker group applies to $DEPLOY_USER."
