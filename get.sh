#!/bin/sh
# C8 Calendar Server — one-line installer for Linux and macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/OWNER/c8-calendar-server/main/get.sh | sh
#
# Downloads the right build from GitHub Releases, installs it as a background service that starts on boot,
# creates your account and prints what to enter in the app. Re-running it upgrades in place.
set -eu

REPO="${C8CAL_REPO:-OWNER/c8-calendar-server}"   # ← set to your GitHub user/repo before publishing
PORT="${C8CAL_PORT:-5232}"
NAME="${C8CAL_USER:-$(id -un 2>/dev/null || echo me)}"

say()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

OS=$(uname -s | tr '[:upper:]' '[:lower:]')
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  armv7l|armv6l) ARCH=arm ;;
  *) fail "unsupported CPU $(uname -m)" ;;
esac
case "$OS" in linux|darwin) ;; *) fail "this installer supports Linux and macOS. On Windows, download the .exe from https://github.com/$REPO/releases" ;; esac

command -v curl >/dev/null || fail "curl is required"
URL="https://github.com/$REPO/releases/latest/download/c8-calendar-server-$OS-$ARCH"
TMP=$(mktemp)
say "Downloading C8 Calendar Server ($OS/$ARCH)…"
curl -fL --progress-bar "$URL" -o "$TMP" || fail "download failed from $URL"
chmod +x "$TMP"
"$TMP" version >/dev/null 2>&1 || fail "the downloaded file doesn't run on this machine"

PW=$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 16)

if [ "$OS" = darwin ]; then
  # Per-user install, no admin password needed.
  BIN="$HOME/.local/bin/c8-calendar-server"
  DATA="$HOME/Library/Application Support/C8 Calendar Server"
  PLIST="$HOME/Library/LaunchAgents/com.c8server.calendar-server.plist"
  mkdir -p "$(dirname "$BIN")" "$DATA" "$(dirname "$PLIST")"
  launchctl unload "$PLIST" 2>/dev/null || true
  mv "$TMP" "$BIN"
  NEW=0
  if [ ! -f "$DATA/users.json" ]; then
    NEW=1; "$BIN" adduser "$NAME" -data "$DATA" -password "$PW" >/dev/null
  fi
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.c8server.calendar-server</string>
  <key>ProgramArguments</key><array>
    <string>$BIN</string><string>serve</string><string>-data</string><string>$DATA</string><string>-listen</string><string>:$PORT</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>$DATA/server.log</string>
</dict></plist>
EOF
  launchctl load "$PLIST"
  IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo "this-mac")
  MANAGE="$BIN <command> -data \"$DATA\""
else
  SUDO=""
  [ "$(id -u)" = 0 ] || { command -v sudo >/dev/null || fail "run as root"; SUDO=sudo; say "Installing as a system service (you may be asked for your password)…"; }
  $SUDO install -m 755 "$TMP" /usr/local/bin/c8-calendar-server
  rm -f "$TMP"
  id c8cal >/dev/null 2>&1 || $SUDO useradd --system --home /var/lib/c8calendar --shell /usr/sbin/nologin c8cal
  $SUDO install -d -o c8cal -g c8cal -m 750 /var/lib/c8calendar
  NEW=0
  if ! $SUDO test -f /var/lib/c8calendar/users.json; then
    NEW=1; $SUDO -u c8cal /usr/local/bin/c8-calendar-server adduser "$NAME" -data /var/lib/c8calendar -password "$PW" >/dev/null
  fi
  $SUDO tee /etc/systemd/system/c8-calendar.service >/dev/null <<EOF
[Unit]
Description=C8 Calendar Server
After=network-online.target avahi-daemon.service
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
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable c8-calendar.service >/dev/null 2>&1
  $SUDO systemctl restart c8-calendar.service
  # Lets the app find the server automatically (optional).
  if ! command -v avahi-publish >/dev/null 2>&1; then
    if command -v apt-get >/dev/null; then $SUDO apt-get install -y -qq avahi-utils >/dev/null 2>&1 || true
    elif command -v pacman >/dev/null; then $SUDO pacman -S --noconfirm --needed avahi >/dev/null 2>&1 && $SUDO systemctl enable --now avahi-daemon >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null; then $SUDO dnf install -y -q avahi-tools >/dev/null 2>&1 || true
    fi
    $SUDO systemctl restart c8-calendar.service
  fi
  IP=$(hostname -I 2>/dev/null | awk '{print $1}')
  MANAGE="sudo -u c8cal c8-calendar-server <command> -data /var/lib/c8calendar"
fi

sleep 1
printf '\n\033[1;32m✓ C8 Calendar Server is running\033[0m\n\n'
echo "  In the app: Settings → Add Account → C8 Calendar Server"
echo "  It should appear automatically. If not, enter:"
echo "    Server:    ${IP:-this-machine}:$PORT"
if [ "$NEW" = 1 ]; then
  echo "    Username:  $NAME"
  echo "    Password:  $PW"
  echo
  echo "  Save this password — it is not shown again."
else
  echo "    (existing accounts were kept)"
fi
echo
echo "  Add family members:  $(echo "$MANAGE" | sed 's/<command>/adduser NAME/')"
echo "  Change a password:   $(echo "$MANAGE" | sed 's/<command>/passwd NAME/')"
