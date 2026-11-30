#!/bin/bash
# Installs C8 Calendar Server as a systemd service on Linux.
#   sudo ./install.sh                 (uses the matching binary from dist/, or builds one with Go)
#   sudo ./install.sh --port 5232 --user me
set -euo pipefail
PORT=5232
FIRST_USER=me
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --user) FIRST_USER="$2"; shift 2 ;;
    *) echo "unknown option $1"; exit 2 ;;
  esac
done
[ "$(id -u)" = 0 ] || { echo "Run with sudo."; exit 1; }
cd "$(dirname "$0")"

case "$(uname -m)" in
  x86_64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; armv7l|armv6l) ARCH=arm ;; *) ARCH=$(uname -m) ;;
esac
BIN="dist/c8-calendar-server-linux-$ARCH"
if [ ! -f "$BIN" ]; then
  command -v go >/dev/null || { echo "No prebuilt $BIN and Go isn't installed. Run ./build.sh on another machine first."; exit 1; }
  mkdir -p dist && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$BIN" .
fi

install -m 755 "$BIN" /usr/local/bin/c8-calendar-server
id c8cal >/dev/null 2>&1 || useradd --system --home /var/lib/c8calendar --shell /usr/sbin/nologin c8cal
install -d -o c8cal -g c8cal -m 750 /var/lib/c8calendar

NEW=0
if [ ! -f /var/lib/c8calendar/users.json ]; then
  NEW=1
  PW=$(head -c 12 /dev/urandom | base64 | tr -d '/+=' | cut -c1-16)
  sudo -u c8cal /usr/local/bin/c8-calendar-server adduser "$FIRST_USER" -data /var/lib/c8calendar -password "$PW" >/dev/null
fi

cat > /etc/systemd/system/c8-calendar.service <<UNIT
[Unit]
Description=C8 Calendar Server (CalDAV)
After=network-online.target
Wants=network-online.target

[Service]
User=c8cal
Group=c8cal
ExecStart=/usr/local/bin/c8-calendar-server serve -data /var/lib/c8calendar -listen :$PORT
Restart=on-failure
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/c8calendar

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now c8-calendar.service
IP=$(hostname -I 2>/dev/null | awk '{print $1}')
echo
echo "✓ C8 Calendar Server is running on port $PORT"
echo "  In the app: Settings → Add Account → C8 Calendar Server"
echo "  Server:   http://${IP:-this-machine}:$PORT"
if [ "$NEW" = 1 ]; then
  echo "  User:     $FIRST_USER"
  echo "  Password: $PW   (change: sudo -u c8cal c8-calendar-server passwd $FIRST_USER -data /var/lib/c8calendar)"
fi
echo "  Add more people: sudo -u c8cal c8-calendar-server adduser NAME -data /var/lib/c8calendar"
echo "  For access outside your home, put it behind HTTPS (e.g. 'tailscale serve' or Caddy)."
