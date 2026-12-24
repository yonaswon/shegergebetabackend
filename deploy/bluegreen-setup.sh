#!/usr/bin/env bash
# One-time conversion from the single shegergebeta.service to two blue/green
# instances. Run as root on the VPS after uploading:
#   /root/shegergebeta@.service
#   /root/shegergebeta.nginx.bluegreen
set -euo pipefail
BASE=/opt/shegergebeta
SITE=/etc/nginx/sites-available/shegergebeta
INST=/etc/shegergebeta/instances
STATE=$BASE/bluegreen
UNIT=/etc/systemd/system/shegergebeta@.service
UNIT_SRC=${1:-/root/shegergebeta@.service}
NGINX_SRC=${2:-/root/shegergebeta.nginx.bluegreen}
PUBLIC=https://shgergebeta.duckdns.org

if [ -f "$INST/4498.env" ] || [ -f "$INST/4499.env" ]; then
  echo "Blue/green instances already exist under $INST; refusing to overwrite." >&2
  exit 1
fi
for tool in curl nginx python3 systemctl; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done
current=$(readlink -f "$BASE/current")
[ -f "$current/server/gebeta.exs" ] || { echo "Current release is invalid: $current" >&2; exit 1; }
[ -f "$UNIT_SRC" ] || { echo "Missing unit template: $UNIT_SRC" >&2; exit 1; }
[ -f "$NGINX_SRC" ] || { echo "Missing nginx template: $NGINX_SRC" >&2; exit 1; }
grep -q 'upstream shegergebeta_backend' "$NGINX_SRC" || { echo "Nginx template has no blue/green upstream." >&2; exit 1; }

wait_rpc() {
  local port=$1 tries=${2:-80}
  for _ in $(seq 1 "$tries"); do
    if curl -fsS --max-time 2 -H 'Content-Type: application/json' -d '{"op":"configured"}' "http://127.0.0.1:$port/rpc" 2>/dev/null | grep -q '"setup"'; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}
wait_public() {
  local tries=${1:-40}
  for _ in $(seq 1 "$tries"); do
    if curl -fsS --max-time 3 -H 'Content-Type: application/json' -d '{"op":"configured"}' "$PUBLIC/rpc" 2>/dev/null | grep -q '"setup"'; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}
backup_dbs() {
  local label=$1 stamp dir name src dest
  stamp=$(date -u +%Y%m%d-%H%M%S)
  dir="$BASE/backups/pre-$label-$stamp"
  mkdir -p "$dir"
  chmod 0700 "$dir"
  for name in company.sqlite sms.sqlite; do
    src="/var/lib/shegergebeta/$name"
    [ -f "$src" ] || continue
    dest="$dir/$name"
    python3 - "$src" "$dest" <<'PY'
import sqlite3, sys
source = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)
dest = sqlite3.connect(sys.argv[2])
source.backup(dest)
assert dest.execute('pragma quick_check').fetchone() == ('ok',)
dest.close(); source.close()
PY
  done
  BACKUP_DIR="$dir"
}

echo "Current release: $current"
backup_dbs bluegreen
echo "Database backup: $BACKUP_DIR"

install -m 0644 "$UNIT_SRC" "$UNIT"
install -d -m 0755 "$INST" "$STATE"
printf 'SG_RELEASE_DIR=%s\nSG_PORT=4498\n' "$current" > "$INST/4498.env"
printf 'SG_RELEASE_DIR=%s\nSG_PORT=4499\n' "$current" > "$INST/4499.env"
chmod 0644 "$INST/4498.env" "$INST/4499.env"
systemctl daemon-reload

echo "Starting standby candidate on 4499 with the current release..."
systemctl enable shegergebeta@4499 >/dev/null 2>&1
if ! systemctl restart shegergebeta@4499 || ! wait_rpc 4499 80; then
  journalctl -u shegergebeta@4499 -n 40 --no-pager >&2 || true
  systemctl stop shegergebeta@4499 || true
  echo "Candidate on 4499 did not start; the existing service was not changed." >&2
  exit 1
fi

stamp=$(date -u +%Y%m%d-%H%M%S)
nginx_backup="/root/shegergebeta.nginx.pre-bluegreen-$stamp.bak"
cp -a "$SITE" "$nginx_backup"
tmp_site=$(mktemp)
sed 's/server 127.0.0.1:4498;/server 127.0.0.1:4499;/' "$NGINX_SRC" > "$tmp_site"
if [ "$(grep -c 'server 127.0.0.1:4499;' "$tmp_site")" -ne 1 ]; then
  rm -f "$tmp_site"
  echo "Could not prepare nginx config for port 4499." >&2
  exit 1
fi
install -m 0644 "$tmp_site" "$SITE"
rm -f "$tmp_site"
if ! nginx -t; then
  cp -a "$nginx_backup" "$SITE"
  echo "Nginx configuration test failed; restored $SITE." >&2
  exit 1
fi
systemctl reload nginx
if ! wait_public 40; then
  cp -a "$nginx_backup" "$SITE"
  nginx -t && systemctl reload nginx || true
  echo "Public health check failed after nginx switch; restored $SITE." >&2
  exit 1
fi
echo "Public traffic now uses port 4499."

systemctl disable --now shegergebeta.service >/dev/null 2>&1 || true
systemctl enable shegergebeta@4498 >/dev/null 2>&1
if ! systemctl restart shegergebeta@4498 || ! wait_rpc 4498 80; then
  journalctl -u shegergebeta@4498 -n 40 --no-pager >&2 || true
  echo "Port 4499 is serving public traffic, but standby 4498 did not start." >&2
  exit 1
fi
systemctl enable shegergebeta@4498 shegergebeta@4499 >/dev/null 2>&1 || true
printf '4499\n' > "$STATE/active.tmp"
mv -f "$STATE/active.tmp" "$STATE/active"
{
  printf '%s bluegreen-setup active=4499 release=%s backup=%s nginx_backup=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$current" "$BACKUP_DIR" "$nginx_backup"
} >> "$STATE/deploy.log"
echo "Blue/green is ready. Active port: 4499. Standby port: 4498. Legacy shegergebeta.service is disabled."
