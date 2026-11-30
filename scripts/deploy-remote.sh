#!/usr/bin/env bash
# 在 EC2 上執行（由 deploy workflow 呼叫）：bash /opt/trackport/deploy-remote.sh <image>
# 秘密放在 SSM Parameter Store 的 /trackport/prod/ 底下，每次部署重新產生 .env，不進 repo。
set -euo pipefail

IMAGE="${1:?usage: deploy-remote.sh <image>}"
SSM_PATH="${SSM_PATH:-/trackport/prod/}"
cd /opt/trackport

umask 077
aws ssm get-parameters-by-path --path "$SSM_PATH" --recursive --with-decryption \
  --query 'Parameters[*].[Name,Value]' --output text |
  while IFS=$'\t' read -r name value; do
    printf "%s='%s'\n" "${name##*/}" "$value"
  done > .env.tmp
mv .env.tmp .env

# compose 檔裡的 ${API_DOMAIN}、${POSTGRES_PASSWORD} 也從同一份 .env 取值
set -a
# shellcheck disable=SC1091
. ./.env
set +a
export BACKEND_IMAGE="$IMAGE"

compose() { docker compose -f compose.yml -f compose.prod.yml "$@"; }
compose pull backend caddy postgres redis
compose up -d --remove-orphans --wait --wait-timeout 120
docker image prune -f >/dev/null
compose ps
