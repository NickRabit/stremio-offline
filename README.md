# Stremio Offline

[![CI](https://github.com/NickRabit/stremio-offline/actions/workflows/ci.yml/badge.svg)](https://github.com/NickRabit/stremio-offline/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Docker Hub](https://img.shields.io/badge/docker%20hub-nickrabit%2Fstremio--offline-2496ed?logo=docker&logoColor=white)](https://hub.docker.com/r/nickrabit/stremio-offline)
[![GHCR](https://img.shields.io/badge/ghcr.io-stremio--offline-2496ed?logo=github&logoColor=white)](https://github.com/NickRabit/stremio-offline/pkgs/container/stremio-offline)
[![Portainer template](https://img.shields.io/badge/portainer-template-13bef9)](docs/install-portainer-unraid.md#portainer)
[![Unraid template](https://img.shields.io/badge/unraid-template-f15a2c)](docs/install-portainer-unraid.md#unraid)

Self-hosted web client for standard [Stremio](https://www.stremio.com/) addons.
It reads catalog and stream manifests, aggregates streams and subtitles, plays
HTTP sources through a compatible HLS layer, and saves direct streams into a
persistent download queue and a local library.

The server runs in four ways:

- **Docker**, the primary target — a host that is always on, a Synology NAS in
  particular — used from a browser on any device on the home network. The image
  is on [Docker Hub](https://hub.docker.com/r/nickrabit/stremio-offline) and
  [GHCR](https://github.com/NickRabit/stremio-offline/pkgs/container/stremio-offline)
  for amd64 and arm64.
- **A macOS app** for Apple Silicon, which runs the server on the Mac or opens
  one elsewhere, such as the NAS.
- **A Windows app** for Windows 10 and 11 (x64), which does the same.
- **A Linux app** for x64 PCs with glibc 2.35 or newer, distributed as a
  `.deb` and an AppImage, with the same local and remote server modes.

On a television, **an Android TV app** connects to any of them and is driven
with the remote. Phones and tablets use the browser, which can add the app to
the Home Screen.

> Unofficial. Not affiliated with Stremio or Smart Code Ltd.
> The app provides, hosts and searches no content: everything it shows comes
> from addons and libraries the user connects. Use only sources and accounts
> you have the right to access; what you add and download is your responsibility.

## Video tours

[![Watch the Stremio Offline video tour](https://i.ytimg.com/vi/2WjzoIp16c4/hqdefault.jpg)](https://www.youtube.com/watch?v=2WjzoIp16c4)

[Watch the 77-second tour on YouTube](https://www.youtube.com/watch?v=2WjzoIp16c4): browse an addon catalog,
save a film to the server, and play it from the local library. The tour also
shows the responsive phone interface. It uses CC BY Blender Foundation open
movies; no media or demo addon is included with the app.

[![One Film, Three Screens](https://i.ytimg.com/vi/3A4JtWVIZDg/hqdefault.jpg)](https://www.youtube.com/watch?v=3A4JtWVIZDg)

[One Film, Three Screens (2:18)](https://www.youtube.com/watch?v=3A4JtWVIZDg)
follows a search, a poster and a stream through the home server. See how a TV can
play the original file, a phone can receive a hardware-encoded stream over VPN,
and a laptop can queue a download into the NAS library.

## What it does

- **A Home page of your own**: continue watching, new episodes of what you
  follow, your libraries and rows from addon catalogs. Each account chooses
  which rows show and in what order.
- **Catalogs and metadata** from any standard addon manifest, Cinemeta included.
- **A rich title detail** for catalogue, library and Jellyfin, Emby or Plex titles alike:
  IMDb and TMDB ratings, the age rating, the cast and crew with photos (select
  a name to search for it), trailers and extras, similar titles, and exactly
  which source, video, audio and file will play. A series shows its episodes,
  the next one to watch and where you stopped. The Android TV app shows the
  same. Photos, the age rating and similar titles need a TMDB key in
  **Settings -> Services**; without one the detail shows the addon's names.
- **Search everywhere**: one search across addon catalogs, local libraries and
  Jellyfin, Emby or Plex servers, narrowed to films or series, in the browser and on
  the TV.
- **Playback that costs what it has to.** Direct play when the browser can
  handle the file, remux when only the container is wrong, a real transcode only
  as a last resort — in hardware when there is some: Intel QuickSync on a NAS,
  VAAPI on Intel/AMD Linux hosts, NVENC on NVIDIA Linux/Windows hosts,
  VideoToolbox on a Mac, and Media Foundation on other Windows PCs.
- **Audio tracks and subtitles**, both embedded in the file and from subtitle
  addons, with preferred languages picked in settings.
- **A download queue that survives a restart**, resumes partial files with HTTP
  Range, and pauses itself when the disk fills up. Each addon has a rule for
  where its files go, and a single download can be sent to another library or
  folder.
- **Download rules** for seasons, whole shows and follows: Balanced, Best
  quality, Smaller files or My language only, which administrators can adjust
  or copy. The source is chosen when an episode's turn comes, by resolution,
  size, audio and subtitle language.
- **Following series and films**: new episodes appear on Home and on a
  calendar you can subscribe to, and can download automatically — new
  releases only, from a chosen episode, or a few episodes ahead of where you
  are watching.
- **Saving to a device**: a file goes straight to the phone or laptop you are
  using, through the server, and **Downloads** shows the transfer while it runs.
- **A local library** of what you downloaded, with artwork, continue watching,
  and a list of your own.
- **Several libraries** — another disk, films and series kept apart, a friend's
  folder mounted read-only — and a metadata scan that turns a folder of files
  into titles with posters and descriptions.
- **Jellyfin, Emby and Plex libraries**, shared with selected local users. Browse, search
  and play original media through this server, with favorites and watch history
  kept locally. Remote files and history stay read-only. Plex signs in with a
  code on plex.tv, so no Plex password is typed here. See
  [Remote media servers](docs/media-server-management.md).
- **Ten interface languages** in the web and desktop apps: English, Czech,
  Slovak, German, Spanish, French, Italian, Polish, Brazilian Portuguese and
  Russian. Choose on first run or in Settings; the setup choice also seeds
  preferred audio and subtitle languages. See [Languages](docs/languages.md).
- **Accounts, created on first run.** No default password, no anonymous access.
  An administrator adds one per person and decides which libraries and addons
  each of them sees.
- **Your library inside Stremio and Nuvio.** A private addon link per account
  puts the app's Home rows, libraries, Jellyfin, Emby and Plex libraries and addon
  catalogues into Stremio or Nuvio, on a Samsung TV or any other client.
  Everything plays through the server; the TV never sees an addon, a debrid
  service or a token. See [Your library in Stremio and Nuvio](docs/tv-addon.md).
- **An Android TV app** for the same server: Home, Catalog, Library, Search
  everywhere, playback with audio and subtitle choice, and season downloads
  by download rules, all with the remote.
- **Play on TV and watch together.** Send a title from the phone to the Android
  TV app and steer it from there, or watch one in step with people elsewhere,
  each on their own account. See [Watching together](docs/playback.md#watching-together).
- **Statistics and diagnostics** for administrators — traffic per day, what is
  playing now, recent activity per user, grouped errors, a filterable log, and
  what playback actually failed on.

Personalized addon URLs that already resolve through a debrid service work.
A raw torrent needs a Real-Debrid API token in Settings; the app never runs a
torrent engine. See [Addons and downloads](docs/downloads.md#real-debrid-and-other-debrid-services).

## Screenshots

| Home | Catalog |
| --- | --- |
| ![Home with continue watching, tonight's picks and rows from an addon catalog](docs/images/v0.6/home.jpg) | ![The catalog with a film's panel: its sources, the local copy first](docs/images/v0.6/catalog.jpg) |

### Title detail

| A film | A series |
| --- | --- |
| ![A film's detail with ratings, the source that will play, cast and crew, and its trailer](docs/images/v0.6/detail.jpg) | ![A series' detail with the chosen episode, the progress, ratings and its cast](docs/images/v0.6/detail-series.jpg) |

| Library | Download queue |
| --- | --- |
| ![Downloaded films and a series in the library, with posters and descriptions](docs/images/v0.6/library.jpg) | ![One episode downloading, another waiting in the queue](docs/images/v0.6/downloads.jpg) |

| Following with automatic downloads | Player |
| --- | --- |
| ![Following a series: keep a few episodes ready and pick download rules](docs/images/v0.6/follow.jpg) | ![The player with subtitles](docs/images/v0.6/player.jpg) |

| Android TV: Home | Android TV: title detail |
| --- | --- |
| ![The Android TV app's Home with the Tonight row](docs/images/v0.6/tv-home.jpg) | ![A film's detail on Android TV with ratings, actions, what will play and the cast](docs/images/v0.6/tv-detail.jpg) |

<p>
  <img src="docs/images/v0.6/mobile-home.jpg" alt="Home on a phone" width="260">
  <img src="docs/images/v0.6/mobile-library.jpg" alt="The library on a phone" width="260">
  <img src="docs/images/v0.6/mobile-detail.jpg" alt="A film's detail on a phone" width="260">
</p>

The films and the series shown are Blender Foundation open movies (CC BY),
*Pioneer One* (CC BY-SA) and public-domain classics, served by a small local
test addon from the Internet Archive. Ratings, cast photos and trailers come
from TMDB. The app ships with no content.

## Quick start

### With Docker

Requires Docker. Everything else — FFmpeg included — is in the image.

```bash
git clone https://github.com/NickRabit/stremio-offline.git
cd stremio-offline
cp .env.example .env
docker compose up -d --build
```

Open `http://localhost:8090`. The first screen creates the administrator; until
an account exists the server serves nothing else. Downloaded files land in the
host directory set by `DOWNLOAD_PATH`.

To run a prebuilt image instead of building locally:

```bash
docker compose -f compose.pull.yml pull
docker compose -f compose.pull.yml up -d
```

The same image is published as
[`nickrabit/stremio-offline`](https://hub.docker.com/r/nickrabit/stremio-offline)
on Docker Hub, whose page has a self-contained Compose file for a fresh
directory. Both registries carry `latest`, every release version and every
commit.

For a GUI-managed Docker host, use the
**[Portainer template](docs/install-portainer-unraid.md#portainer)** or the
**[Unraid CA template](docs/install-portainer-unraid.md#unraid)**. Both expose
the image, web port, persistent data and download paths through their normal
installation UI.

### On a Synology NAS

The usual target, and the one case with real setup work — folder ownership,
QuickSync, and Container Manager's single-compose-file limit. It works with or
without SSH: **[Install on a Synology NAS](docs/install-synology.md)**.
A single `docker-compose.yml` with QuickSync, a second disk and no `.env` is in
[One file, no `.env`](docs/install-synology.md#one-file-no-env).

Nothing is built on the NAS: upload `compose.pull.yml` to the project folder as
`docker-compose.yml`, which is the name Container Manager looks for, and point
the paths at shared folders in `.env` beside it:

```dotenv
DOWNLOAD_PATH=/volume1/video/downloads
DATA_PATH=/volume1/docker/stremio-offline/data
PUID=1000
PGID=100
```

### The desktop apps

Every [release](https://github.com/NickRabit/stremio-offline/releases/latest)
carries a macOS disk image (Apple Silicon, M1 or newer), a Windows installer
and portable zip (x64), and Linux `.deb` and AppImage packages (x64, glibc
2.35+). All three apps bundle FFmpeg and run without Docker. On first launch
choose whether the server runs on this computer — you then pick where downloads
go — or whether the app opens a server already running elsewhere, and switch
between the two at any time.

The apps are not code-signed, so macOS and Windows ask once before the first
launch. The steps are in
**[Installing the macOS app](docs/install-mac.md)** and
**[Installing the Windows app](docs/install-windows.md)**. Linux setup is in
**[Installing the Linux app](docs/install-linux.md)**. All three check GitHub for
a newer release and say when one is out; updating means installing the new one
over the old, and libraries, accounts and settings stay.

Named server profiles can also connect through Cloudflare Access using its
email one-time PIN inside the app. See
[Cloudflare Access](desktop/README.md#cloudflare-access) for supported sign-in
and external-player limitations.

### On Android TV

Every release that has the signing key carries an Android TV app,
`stremio-offline-tv-<version>.apk`, a remote-first client for the same server
(a release without the key carries no APK at all, so no television is offered a
build it cannot install over the old one). It installs over an older version
and updates itself to the server's version.
**[Installing the Android TV app](docs/install-android-tv.md)** covers automatic
updates, the Obtainium alternative, the Downloader app and `adb install -r`.

### On phones and tablets

Open the address of your NAS or Docker host in your mobile browser. On iPhone
and iPad, add Stremio Offline to the Home Screen from Safari to open it without
the browser's address bar. On Android, Chrome offers app installation or a Home
Screen shortcut. See **[Phones and tablets](docs/mobile.md)** for the steps and
network requirements.

### Adding addons

In **Addons**, paste a full `manifest.json` URL. A catalog manifest supplies
titles and metadata, a source manifest supplies streams or subtitles, and one
manifest can do both. Cinemeta and OpenSubtitles v3 are installed on first
start. Manifests refresh themselves on an interval you set, and
on demand, so a catalogue the provider adds later still shows up. See
**[Addons and downloads](docs/downloads.md)**.

### Playing local copies in Stremio or Nuvio

In **Settings → Account**, create a TV add-on link for the profile whose
libraries the TV should see. An administrator can choose a child account.
Creating or rotating the link does not install it; copy the manifest URL into
the external client's add-on installer yourself. Open an IMDb-backed film or
episode there and select a Stremio Offline source.

Use an address the television can reach. If the browser reaches the NAS through
a reverse proxy, set `PUBLIC_URL` to its external HTTPS base address. The link
is private. Anyone who receives it, including another device through Stremio or
Nuvio account sync, can play matching local copies available to that profile.
Rotating the link requires replacing the URL in the client. Revoking it ends
access. The TV plays the original file with its own supported codecs.

## Documentation

| Guide | What is in it |
| --- | --- |
| [Install on a Synology NAS](docs/install-synology.md) | Container Manager and SSH paths, `PUID`/`PGID`, backups, reverse proxy |
| [Portainer and Unraid templates](docs/install-portainer-unraid.md) | Template setup, persistent folders and the current listing status |
| [Configuration reference](docs/configuration.md) | Every environment variable, with defaults |
| [Your library in Stremio and Nuvio](docs/tv-addon.md) | The private addon for Samsung TVs and other clients: how it works, setup, who sees what, limits |
| [Phones and tablets](docs/mobile.md) | iPhone, iPad and Android, Home Screen setup, server access |
| [Playback](docs/playback.md) | Direct play vs. remux vs. transcode, seeking, tracks, subtitles |
| [Trailers](docs/trailers.md) | Where the trailer comes from, and how secure mode plays it |
| [Addons and downloads](docs/downloads.md) | Debrid addons, the queue, download rules, following series and films, save rules, saving to a device, config backup |
| [Backing up and restoring](docs/backup.md) | What is in the data folder, what to copy, how to restore |
| [Libraries](docs/libraries.md) | Several roots, types, artwork per library, splitting the download folder |
| [Library identification](docs/library-metadata.md) | How folders become titles, the scan, suggestions and Identify |
| [Languages](docs/languages.md) | Ten web and desktop languages, first-run detection, audio and subtitle preferences |
| [Accounts](docs/users.md) | Roles, per-user libraries and addons, passwords, recovery |
| [Post-quantum readiness](docs/post-quantum.md) | Which cryptography is quantum-safe, enabling and checking the hybrid key exchange on your reverse proxy |
| [Hardware acceleration](docs/hardware-acceleration.md) | QuickSync and VAAPI, NVENC, VideoToolbox, Media Foundation, and how to tell it is really running |
| [Diagnostics and troubleshooting](docs/troubleshooting.md) | The log, the addon guard, symptom-to-page index |
| [Installing the macOS app](docs/install-mac.md) | Download, the first launch of an unsigned app, updating and removing it |
| [Installing the Windows app](docs/install-windows.md) | SmartScreen, the notification area, firewall, updating and removing it |
| [Installing the Linux app](docs/install-linux.md) | .deb or AppImage, VA-API/NVENC or the system's FFmpeg, firewall, updating and removing it |
| [Installing the Android TV app](docs/install-android-tv.md) | The APK, automatic in-app updates, the Obtainium alternative, the Downloader app, adb |
| [Building and releasing](docs/building.md) | Local builds, GHCR and Docker Hub, version tags, macOS, Windows and Linux hosts |
| [Licensing](docs/licensing.md) | What each distribution contains, FFmpeg's licence and source |
| [Testing](docs/testing.md) | What belongs in which test layer, and how to run each |
| [Roadmap](docs/roadmap.md) | What is done, what is next, what is out of scope |

## How playback picks its path

The browser reports which codecs it can handle, and the server takes the
cheapest route that works:

| Source | Mode | Server load |
| --- | --- | --- |
| MP4/WebM the browser can play | direct play, FFmpeg never starts | none |
| MKV with H.264 or HEVC | remux to fMP4, video and audio copied | negligible |
| AC3, DTS, or TrueHD audio | remux, audio only converted to AAC | low |
| MPEG-4 ASP, VC-1, and similar | real transcode to H.264 | high |

Choosing a quality other than **Original** forces a real transcode, because
shrinking the picture cannot be done by copying. On a NAS without QuickSync,
stay on original quality. [More on playback](docs/playback.md).

## Security

**Do not publish the app directly to the internet.** Login exists, but over
plain HTTP the session cookie travels in the clear. Put an HTTPS reverse proxy
in front of it or use a VPN; once the server sees `X-Forwarded-Proto: https` it
marks the cookie `Secure` itself. Use a trusted network for plain HTTP: it also carries passwords, authenticator setup keys and recovery codes. When pairing a phone or TV over a shared network, open the protected address on both devices.

- The server never runs addon code; it only reads their JSON APIs.
- Secure mode (**Settings -> Privacy**, on by default) keeps the browser talking
  only to this instance: posters, backdrops and addon logos are fetched and
  cached by the server, so no provider learns who is browsing what, and no
  artwork address leaves the machine. See
  [Configuration](docs/configuration.md#secure-mode).
- Manifests and streams aimed at a private network are blocked by default. For
  your own LAN addons, set `ALLOW_ADDON_HOSTS`, or `ALLOW_PRIVATE_ADDONS=1` if
  you know why.
- Passwords are stored only as scrypt hashes, and a session carries a signed
  ticket scoped to one account. Signing out of all devices rotates that
  account's signing secret, so previously issued tickets stop working at once.
- An ordinary account reaches only the libraries and addons an administrator
  granted it, and a library it was not granted answers exactly as one that does
  not exist. Taking a right away stops the streams and devices relying on it.
- After five failed sign-ins from one address, every further failure pauses
  sign-in, doubling from a second up to a minute; a success clears the record
  and the count is forgotten after fifteen minutes. The cap stays low on
  purpose: behind a reverse proxy every request arrives from the same address,
  so a long lock would keep the household out as effectively as an attacker.
- On SQLite storage, longer protection comes on top (behind a reverse proxy it
  needs `TRUST_PROXY` to see the real address):
  20 failures from one address in an hour ban it for a day, 30 failures for one
  account from several addresses lock it for 15 minutes, and administrators see
  every attempt, block addresses or ranges and lift locks in **Statistics →
  Sign-in security** and **Settings → Users**, with alerts through ntfy. See
  [Accounts → Sign-in security](docs/users.md#sign-in-security).
- Stream addresses are logged as scheme and host only. Tokens and passwords are
  never logged.

**Ready for quantum computers.** A future quantum computer could decrypt HTTPS
traffic that someone records today ("record now, decrypt later"). The server's
own outgoing HTTPS connections, to addons, metadata services and Jellyfin, Emby
or Plex, already offer the hybrid post-quantum key exchange X25519MLKEM768, and
a test keeps it that way. Stored secrets use AES-256-GCM, passwords scrypt and
signed links HMAC-SHA256, none of which a quantum computer is known to break.
The one part that depends on your setup is the HTTPS reverse proxy in front of
the app: [Post-quantum readiness](docs/post-quantum.md) shows which proxies
enable the hybrid key exchange by default (Caddy, Traefik, recent nginx), how to
check yours in a minute, and what is still classical and why.

**Two-factor sign-in.** Any adult account can add codes from an authenticator
app in **Settings → Account**, and administrators can be required to; see
[Accounts](docs/users.md#two-factor-sign-in). Worth turning on for an instance
reachable from outside the home.

**Forgotten password or lost phone.** Set `ADMIN_USERNAME` to the account and
`ADMIN_PASSWORD_RESET` to the new password, then restart. The server resets
that account's password and turns its two-factor sign-in off on the next boot,
signs its devices out and writes a warning line naming it. The desktop app has
**Recover an account…** in its menu instead. Changing the value is what makes it fire again, so a
variable left in the container configuration does nothing on later restarts —
but anyone who can read the file can read the password, so clear it once you
are back in.

`ADMIN_PASSWORD` is **not** a way to sign in. It seeds the administrator of an
install that has never had an account, and nothing more: an identity with no
record cannot own a download, cannot be audited and cannot be switched off, so
recovery goes through a real account instead.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Contributing

Issues and pull requests are welcome. Node.js 24.15 or newer, then:

```bash
npm ci
npm test
npm run build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow and
[docs/testing.md](docs/testing.md) for the test layers. Larger product questions
belong in the [roadmap](docs/roadmap.md).

## Supporting the project

Stremio Offline is free and stays that way. If it is useful to you and you
would like to support its development, you can do so on
[Ko-fi](https://ko-fi.com/nickrabit).

## License

The code is [MIT](LICENSE). Not affiliated with Stremio.

The Docker image includes Debian's FFmpeg, which is GPL-2.0-or-later (built with
x264 and x265). The server runs it as a separate program, so the licence of the
code stays MIT. The desktop app includes its own FFmpeg build under
LGPL-3.0-or-later, whose sources are attached to each release. What each distribution
contains, where the licence texts are and where to get FFmpeg's source is in
[docs/licensing.md](docs/licensing.md).
