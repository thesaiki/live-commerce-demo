#!/usr/bin/env bash
# Deploy the compose stack to the Terraform-provisioned VM.
# Prereq: `terraform -chdir=infra apply` has completed. Needs LINODE_TOKEN only for terraform itself.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=10)
REMOTE_DIR=/opt/live-commerce

# Write .env locally first (gitignored) so rsync --delete keeps it on the remote.
terraform -chdir=infra output -raw env_file > compose/.env
chmod 600 compose/.env
IP="$(terraform -chdir=infra output -raw ipv4)"
SITE_HOST="$(terraform -chdir=infra output -raw site_host)"

echo "Waiting for cloud-init on ${IP} ..."
until ssh "${SSH_OPTS[@]}" "root@${IP}" true 2>/dev/null; do sleep 5; done
ssh "${SSH_OPTS[@]}" "root@${IP}" 'cloud-init status --wait' || true
ssh "${SSH_OPTS[@]}" "root@${IP}" 'command -v docker >/dev/null && docker compose version >/dev/null'

# Only sync directories that exist (bid-api arrives in Milestone 2).
DIRS=()
for d in compose bid-api web; do
  if [ -d "$d" ]; then DIRS+=("$d"); fi
done
rsync -az --delete -e "ssh ${SSH_OPTS[*]}" "${DIRS[@]}" "root@${IP}:${REMOTE_DIR}/"

# shellcheck disable=SC2029 # REMOTE_DIR is intentionally expanded client-side
ssh "${SSH_OPTS[@]}" "root@${IP}" "cd ${REMOTE_DIR}/compose && docker compose up -d --build"

echo
echo "Deployed."
echo "  Buyer:  https://${SITE_HOST}/buyer.html"
echo "  Seller: https://${SITE_HOST}/seller.html"
echo "  SRT:    srt://${IP}:9999?streamid=default%2Fapp%2Fstream"
if grep -q '^ACME_CA=.\+' compose/.env; then
  echo "  Note: Let's Encrypt STAGING cert in use; browsers will warn until acme_staging=false."
fi
