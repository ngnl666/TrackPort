#!/usr/bin/env bash
# 新開的 EC2（Amazon Linux 2023、t3.small）只需要跑一次：sudo bash ec2-bootstrap.sh
# 做的事：安裝 Docker 與 Compose plugin、建立 2 GB swap、建立 /opt/trackport。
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

# 2 GiB 記憶體 + 2 GB swap；swappiness 調低，只在真的不夠時才用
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
echo "完成。請重新登入一次讓 $DEPLOY_USER 的 docker 群組生效。"
