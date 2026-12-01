# C8 Calendar Server

The free, self-hosted server for **C8 Calendar**. One small program (no database, no dependencies) that
keeps your calendars on your own hardware and syncs every device. It speaks standard **CalDAV**, so Apple
Calendar, Thunderbird, DAVx⁵ (Android) and GNOME Calendar work with it too.

**The C8 Calendar apps need a calendar server to sync with — this is that server.** Install it on one computer
that stays on (home server, Raspberry Pi, NAS, Mac or VPS), then sign in to it from every device.
Already have **Nextcloud** (with its Calendar app enabled), iCloud or another CalDAV server? Use that instead and
skip this. The apps: [viv1810x/c8-calendar](https://github.com/viv1810x/c8-calendar).

> Getting **404** in the app? Something answered at that address, but not a calendar server — this server
> listens on port **5232** (e.g. `192.168.1.10:5232`).

## Install (pick one)

**Linux or Mac: one line**
```bash
curl -fsSL https://raw.githubusercontent.com/viv1810x/c8-calendar-server/HEAD/get.sh | sh
```
Downloads the right build, installs it as a service that starts on boot, and prints your username and password.
Run it again any time to upgrade.

**Docker**
```bash
docker run -d --name c8-calendar -p 5232:5232 -v c8cal:/data --restart unless-stopped ghcr.io/viv1810x/c8-calendar-server
docker logs c8-calendar      # shows your username and password
```

**Windows**: download `c8-calendar-server-windows-amd64.exe` from
[Releases](https://github.com/viv1810x/c8-calendar-server/releases) and double-click it. The window shows your login.

## Windows, Linux and any computer: the web app
The server includes C8 Calendar for the browser. Open the server's address (for example `http://192.168.1.10:5232`)
in Chrome, Edge, Firefox or Safari and sign in with the same account as your phone:

- **Same calendar everywhere.** iPhone, iPad, Mac, Apple Watch and every computer share this account, so a new
  device starts with all your events, not a blank slate.
- **Install it like an app.** In Chrome or Edge on Windows or Linux choose *Install C8 Calendar* (⊕ in the address bar)
  to get a desktop app with its own window and Start-menu/launcher icon.
- **Works offline.** It keeps a copy of your calendar; changes made offline are sent when you're back online.
- Month (with the day's events beside or below), Week, Day and Agenda; add, edit, delete, repeat; your own calendars
  and colours; theme, accent, week start, 12/24-hour, event style. Shortcuts: N new, T today, ←/→, 1–4 views.

`/status` shows a small page with the server's address and version.

## In the app
Settings → Add Account → **C8 Calendar Server**. On the same Wi-Fi the server **shows up automatically**;
tap it, enter the username and password, done. Away from home, type the address instead (e.g. `192.168.1.10`;
`http://` and `:5232` are added for you).

## For maintainers: publishing a release
Downloads come from GitHub Releases, built automatically by `.github/workflows/release.yml`:
```bash
brew install gh && gh auth login           # once
tools/publish-server.sh YOUR_GITHUB_NAME   # from the app repo: creates the public repo, pushes, tags v1.0.0
```
Later versions: `tools/publish-server.sh YOUR_GITHUB_NAME 1.1.0`.

Building by hand instead: `./build.sh` (binaries in `dist/`), `sudo ./install.sh` (Linux service from `dist/`).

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
