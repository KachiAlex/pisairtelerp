#!/usr/bin/env bash
# Remote-side deploy for pisairtelerp — runs fully detached (nohup) so SSH
# drops can't kill the docker build. Mirrors scripts/deploy-vps.sh remote steps.
# Expects /root/syspro-src.tar.gz already uploaded. IMAGE_TAG env required.
set -euo pipefail

APP_DIR="/opt/syspro-erp"
STAGE_DIR="/root/syspro-new"
BUILD_DATABASE_URL="postgresql://syspro:syspro_secure_pass_2026@syspro-erp-db:5432/syspro_erp"
NET_NAME="syspro-erp_syspro-erp-net"
IMAGE_TAG="${IMAGE_TAG:?IMAGE_TAG required}"

echo "==> Backup + extract + rsync"
cp -a "$APP_DIR" "/root/syspro-erp-backup-$(date +%Y%m%d%H%M%S)" || true
rm -rf "$STAGE_DIR" && mkdir -p "$STAGE_DIR"
tar -xzf /root/syspro-src.tar.gz -C "$STAGE_DIR"
rsync -a --delete \
  --exclude=node_modules --exclude=.next --exclude=.git \
  --exclude='*.tar.gz' --exclude='*.log' --exclude=.env \
  "$STAGE_DIR/" "$APP_DIR/"
ls -1dt /root/syspro-erp-backup-* 2>/dev/null | tail -n +6 | xargs -r rm -rf
docker image prune -f >/dev/null 2>&1 || true

echo "==> Pre-flight: network + compose sanity"
docker network inspect "$NET_NAME" --format '{{range .Containers}}{{.Name}} {{end}}' | grep -q pisairtel-nginx \
  && echo "  network OK (nginx attached)" \
  || echo "  WARN: pisairtel-nginx not attached to $NET_NAME"
cd "$APP_DIR"
docker compose config --quiet && echo "  compose config OK"
docker compose config | grep -A3 '^  syspro-erp-net:' | grep -q 'external: true' \
  && echo "  network declared external" \
  || { echo "  FAIL: syspro-erp-net is not external — refusing to deploy"; exit 1; }

echo "==> Building image syspro-erp-app:$IMAGE_TAG"
cd "$APP_DIR" && docker build \
  --build-arg DATABASE_URL="$BUILD_DATABASE_URL" \
  -t "syspro-erp-app:$IMAGE_TAG" .

echo "==> Tagging 'patched' and recreating APP ONLY (--no-deps)"
docker tag "syspro-erp-app:$IMAGE_TAG" syspro-erp-app:patched
cd "$APP_DIR" && docker compose up -d --no-deps syspro-erp-app

echo "==> Post-deploy: verify network membership"
ATTACHED=$(docker network inspect "$NET_NAME" --format '{{range .Containers}}{{.Name}} {{end}}')
echo "  on $NET_NAME: $ATTACHED"
for c in syspro-erp-app syspro-erp-db pisairtel-nginx; do
  echo "$ATTACHED" | grep -qw "$c" || { echo "  FAIL: $c detached from network"; exit 1; }
done
docker ps --format '{{.Names}}\t{{.Status}}' | grep syspro-erp

echo "==> Cleanup: old deploy tags + journal vacuum"
docker images syspro-erp-app --format '{{.Tag}}' | grep '^depth-' | sort -r | tail -n +3 \
  | xargs -r -I{} docker rmi "syspro-erp-app:{}" 2>/dev/null || true
docker image prune -f >/dev/null 2>&1 || true
journalctl --vacuum-size=300M >/dev/null 2>&1 || true

echo "REMOTE DEPLOY SCRIPT DONE: $IMAGE_TAG"
