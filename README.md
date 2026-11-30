# C8 Calendar Server

The free, self-hosted server for **C8 Calendar**. One small program (no database, no dependencies) that
keeps your calendars on your own hardware and syncs every device. It speaks standard **CalDAV**, so Apple
Calendar, Thunderbird, DAVx⁵ (Android) and GNOME Calendar work with it too.

Don't want to run it? C8 Calendar also works with Nextcloud, iCloud, other CalDAV servers, or fully offline on the device.

## Install

**Docker** (any OS):
```bash
cd Server
# edit C8CAL_USER / C8CAL_PASSWORD in docker-compose.yml first
docker compose up -d
```

**Linux with systemd** (Raspberry Pi, home server, VPS):
```bash
cd Server
sudo ./install.sh            # options: --port 5232 --user me
```
It prints the address, username and a generated password.

**Anywhere else**: run the binary for your platform from `dist/` (build with `./build.sh`):
```bash
./c8-calendar-server -data ./data
```

## In the app
Settings → Add Account → **C8 Calendar Server**, then enter the address (e.g. `192.168.1.10` — `http://` and
`:5232` are filled in for you), username and password.

## Managing users
```bash
c8-calendar-server adduser NAME -data /var/lib/c8calendar
c8-calendar-server passwd  NAME -data /var/lib/c8calendar
c8-calendar-server deluser NAME -data /var/lib/c8calendar   # calendars stay on disk
c8-calendar-server users        -data /var/lib/c8calendar
```
(With the systemd install, prefix with `sudo -u c8cal`.) Each person only sees their own calendars.

## Data & backups
Everything lives in the data directory as plain files:
```
data/users.json                         salted PBKDF2 password hashes
data/calendars/<user>/<calendar>/       one .ics file per event + calendar.json
data/trash/                             deleted calendars (kept, just in case)
```
Back it up by copying the folder (restic, rsync, Time Machine…).
`GET /dav/<user>/<calendar>/` downloads a whole calendar as one .ics file.

## Security
- Passwords are hashed (PBKDF2-SHA256, 210k rounds); 20 failed logins from one IP in 10 minutes → temporary block.
- Plain HTTP is fine on a home network or Tailscale. For internet access use HTTPS: `-cert/-key`,
  `tailscale serve --https=5443 http://localhost:5232`, or a reverse proxy like Caddy.

## Protocol support
CalDAV (RFC 4791) discovery via `/.well-known/caldav`, principals and calendar-home-set, `PROPFIND`, `PROPPATCH`,
`MKCALENDAR` / extended `MKCOL`, `REPORT calendar-query` (component + time-range) and `calendar-multiget`,
`GET/PUT/DELETE` with `If-Match` / `If-None-Match` ETags, `getctag` change tracking. Events and tasks (VEVENT/VTODO).

## Development
```bash
go test ./...      # protocol, auth, isolation, path-traversal, brute-force tests
./build.sh         # binaries for Linux/macOS/Windows/FreeBSD (amd64/arm64/arm)
```
