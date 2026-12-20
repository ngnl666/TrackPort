#!/usr/bin/env bash
# Runs on EC2 (invoked by the deploy workflow): bash /opt/trackport/deploy-remote.sh <image>
# Secrets live in SSM Parameter Store under /trackport/prod/; .env is regenerated on every deploy and never committed.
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

# ${API_DOMAIN} and ${POSTGRES_PASSWORD} in the compose files come from the same .env
set -a
# shellcheck disable=SC1091
. ./.env
set +a
export BACKEND_IMAGE="$IMAGE"

# Alloy only runs once Grafana Cloud is configured: with an empty remote_write URL it would fail
# to start and `up --wait` would fail the whole deploy. Add the GRAFANA_CLOUD_* parameters to SSM
# and the next deploy starts it
services=(backend caddy postgres redis backup)
if [ -n "${GRAFANA_CLOUD_PROMETHEUS_URL:-}" ]; then
  services+=(alloy)
  export COMPOSE_PROFILES=alloy
else
  unset COMPOSE_PROFILES
  echo "GRAFANA_CLOUD_PROMETHEUS_URL is not set: skipping Alloy, metrics are not pushed"
fi

compose() { docker compose -f compose.yml -f compose.prod.yml "$@"; }
mkdir -p /opt/trackport/backups
compose pull "${services[@]}"
compose up -d --remove-orphans --wait --wait-timeout 120
docker image prune -f >/dev/null
compose ps
