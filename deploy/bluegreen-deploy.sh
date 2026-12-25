#!/usr/bin/env bash
# Zero-downtime release switch on the VPS. Run as root after uploading the
# release archive to /opt/shegergebeta/downloads/<id>.tar.gz.
set -euo pipefail
ID=${1:?usage: bluegreen-deploy.sh <release-id> <sha256>}
DIGEST=${2:?usage: bluegreen-deploy.sh <release-id> <sha256>}
DRAIN_SECONDS=${DRAIN_SECONDS:-10}
[[ "$ID" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "Invalid release id: $ID" >&2; exit 1; }
[[ "$DIGEST" =~ ^[0-9a-f]{64}$ ]] || { echo "Invalid release digest" >&2; exit 1; }
BASE=/opt/shegergebeta
RUNTIME=$BASE/runtime
SITE=/etc/nginx/sites-available/shegergebeta
INST=/etc/shegergebeta/instances
STATE=$BASE/bluegreen
PUBLIC=https://shgergebeta.duckdns.org
ARCHIVE=$BASE/downloads/$ID.tar.gz
NEW=$BASE/releases/$ID

for tool in curl nginx python3 systemctl flock sha256sum tar; do
  command -v "$tool" >/dev/null || { echo "Missing required tool: $tool" >&2; exit 1; }
done
[ -f "$STATE/active" ] && [ -f /etc/systemd/system/shegergebeta@.service ] || {
  echo "Blue/green is not configured on this host. Run deploy/bluegreen-setup.sh first." >&2
  exit 1
}
mkdir -p "$STATE"
exec 9>"$STATE/deploy.lock"
flock -n 9 || { echo "Another backend deployment is already running." >&2; exit 1; }

active=$(tr -d '[:space:]' < "$STATE/active")
case "$active" in
  4498) standby=4499 ;;
  4499) standby=4498 ;;
  *) echo "Invalid active port in $STATE/active: $active" >&2; exit 1 ;;
esac
systemctl is-active --quiet "shegergebeta@$active" || { echo "Active instance $active is not running." >&2; exit 1; }
[ -f "$INST/$active.env" ] || { echo "Missing $INST/$active.env" >&2; exit 1; }
[ -f "$ARCHIVE" ] || { echo "Missing release archive: $ARCHIVE" >&2; exit 1; }
[ ! -e "$NEW" ] || { echo "Release directory already exists: $NEW" >&2; exit 1; }
printf '%s  %s\n' "$DIGEST" "$ARCHIVE" | sha256sum -c - >/dev/null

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
  local stamp dir name src dest
  stamp=$(date -u +%Y%m%d-%H%M%S)
  dir="$BASE/backups/pre-$ID-$stamp"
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
write_instance() {
  local port=$1 release=$2 tmp
  tmp="$INST/$port.env.tmp"
  printf 'SG_RELEASE_DIR=%s\nSG_PORT=%s\n' "$release" "$port" > "$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$INST/$port.env"
}

echo "Deploying backend $ID. Active: $active, standby: $standby."
echo "Creating consistent database backup before starting new code..."
backup_dbs
echo "Backup: $BACKUP_DIR"

mkdir -p "$NEW/.tools"
tar xzf "$ARCHIVE" -C "$NEW" --no-same-owner
if [ -f "$BASE/downloads/runtime-pdf.tar.gz" ]; then
  tar xzf "$BASE/downloads/runtime-pdf.tar.gz" -C "$NEW/.tools" --no-same-owner
fi
ln -s /var/lib/shegergebeta "$NEW/data"
[ -f "$NEW/server/gebeta.exs" ] || { echo "Archive has no server/gebeta.exs" >&2; exit 1; }
"$RUNTIME/node/bin/node" --check "$NEW/server/ledger.js"
"$RUNTIME/node/bin/node" -e 'require(process.argv[1])' "$NEW/server/purchase-flow.js"

write_instance "$standby" "$NEW"
systemctl enable "shegergebeta@$standby" >/dev/null 2>&1 || true
echo "Starting candidate release $ID on port $standby..."
if ! systemctl restart "shegergebeta@$standby" || ! wait_rpc "$standby" 80 || ! curl -fsS --max-time 5 "http://127.0.0.1:$standby/public/menu" -o /dev/null; then
  journalctl -u "shegergebeta@$standby" -n 60 --no-pager >&2 || true
  echo "Candidate $standby failed health checks. Active instance $active was not changed." >&2
  exit 1
fi
echo "Candidate $standby is healthy."

stamp=$(date -u +%Y%m%d-%H%M%S)
nginx_backup="/root/shegergebeta.nginx.pre-$ID-$stamp.bak"
cp -a "$SITE" "$nginx_backup"
python3 - "$SITE" "$active" "$standby" <<'PY'
import sys
path, old_port, new_port = sys.argv[1:4]
text = open(path, encoding='utf-8').read()
old = f"server 127.0.0.1:{old_port};"
new = f"server 127.0.0.1:{new_port};"
if text.count(old) != 1:
    raise SystemExit(f"expected exactly one upstream entry for {old_port}, found {text.count(old)}")
open(path, 'w', encoding='utf-8').write(text.replace(old, new, 1))
PY
if ! nginx -t; then
  cp -a "$nginx_backup" "$SITE"
  echo "Nginx configuration test failed; restored previous config. Active $active still serving." >&2
  exit 1
fi
systemctl reload nginx
if ! wait_public 40; then
  cp -a "$nginx_backup" "$SITE"
  nginx -t && systemctl reload nginx || true
  echo "Public health check failed after switch; restored Nginx to port $active." >&2
  exit 1
fi
printf '%s\n' "$standby" > "$STATE/active.tmp"
mv -f "$STATE/active.tmp" "$STATE/active"
ln -s "$NEW" "$BASE/current.next-$$"
mv -Tf "$BASE/current.next-$$" "$BASE/current"
echo "Switched public traffic to $standby. Draining old connections for ${DRAIN_SECONDS}s..."

if [ "$DRAIN_SECONDS" -gt 0 ]; then sleep "$DRAIN_SECONDS"; fi

echo "Updating former active instance $active to release $ID..."
write_instance "$active" "$NEW"
synced=1
if ! systemctl restart "shegergebeta@$active" || ! wait_rpc "$active" 80; then
  synced=0
  echo "WARNING: active $standby serves $ID, but standby $active did not restart cleanly." >&2
  journalctl -u "shegergebeta@$active" -n 30 --no-pager >&2 || true
fi
systemctl enable "shegergebeta@$active" "shegergebeta@$standby" >/dev/null 2>&1 || true
{
  printf '%s deploy id=%s active=%s previous=%s backup=%s nginx_backup=%s standby_synced=%s\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$ID" "$standby" "$active" "$BACKUP_DIR" "$nginx_backup" "$synced"
} >> "$STATE/deploy.log"
echo "Backend $ID is live on port $standby. Backup: $BACKUP_DIR. Nginx backup: $nginx_backup. Standby synced: $synced."
