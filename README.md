# Stremio Offline

[![CI](https://github.com/NickRabit/stremio-offline/actions/workflows/ci.yml/badge.svg)](https://github.com/NickRabit/stremio-offline/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Docker Hub](https://img.shields.io/badge/docker%20hub-nickrabit%2Fstremio--offline-2496ed?logo=docker&logoColor=white)](https://hub.docker.com/r/nickrabit/stremio-offline)
[![GHCR](https://img.shields.io/badge/ghcr.io-stremio--offline-2496ed?logo=github&logoColor=white)](https://github.com/NickRabit/stremio-offline/pkgs/container/stremio-offline)
[![Portainer template](https://img.shields.io/badge/portainer-template-13bef9)](docs/install-portainer-unraid.md#portainer)
[![Unraid template](https://img.shields.io/badge/unraid-template-f15a2c)](docs/install-portainer-unraid.md#unraid)

Stremio Offline is a server for your [Stremio](https://www.stremio.com/) addons that
you run at home. Phones, computers and the TV connect to it, and it does the talking
to the outside: it gets the catalogs, posters and streams, and downloads what you
want to keep. Your addons and debrid service see one address, your server's.

![Phones, computers and the TV connect to Stremio Offline at home, which talks to your addons and debrid service and keeps your library on disk](docs/images/overview.png)

People often ask how it differs from Jellyfin or Radarr. It doesn't search indexers
or build a collection for you like Radarr does. It has a library, but the main thing
is your addons, and if you already run Jellyfin or Plex, keep it: this can read
their libraries, or just use the same files. Trailers are the one exception to
everything going through the server, those open on YouTube.

You can run it

- **in Docker**, on a Synology NAS for example, which is what it was first made for.
  The image is on [Docker Hub](https://hub.docker.com/r/nickrabit/stremio-offline) and
  [GHCR](https://github.com/NickRabit/stremio-offline/pkgs/container/stremio-offline)
  for amd64 and arm64,
- **as a Mac app** (Apple Silicon),
- **as a Windows app** (Windows 10 and 11, x64),
- **as a Linux app** (x64, glibc 2.35 or newer), a `.deb` or an AppImage.

The desktop apps can run the server themselves or open one that runs elsewhere,
such as the NAS.

For the TV there is **an Android TV app** and **an add-on for Kodi**. There are also **an
Apple TV app** and **an app for iPhone and iPad** that plays saved films without
the server. Both you build yourself on a Mac for now. Otherwise, on a phone or tablet, open it
in the browser and add it to the Home Screen.

> Unofficial. Not affiliated with Stremio or Smart Code Ltd.
> There is no content in the app. Everything you see in it comes from the addons
> and libraries you connect, so use only sources you have the right to use. What
> you add and download is up to you.

## Video

[![Stremio Offline 0.8 on YouTube](https://i.ytimg.com/vi/gwMla7-ardI/maxresdefault.jpg)](https://www.youtube.com/watch?v=gwMla7-ardI)

[A quick look at version 0.8](https://www.youtube.com/watch?v=gwMla7-ardI), and
[a shorter vertical one](https://www.youtube.com/shorts/qTyA9C9ouuU) if you are on
a phone. The films in them are Blender Foundation open movies (CC BY) and old
public domain ones. No films or addons come with the app.

## What it does

### Finding something to watch

- Home is yours to arrange: what you have started, new episodes, something from
  your own library for tonight, rows from addons, your lists. Everyone on the server
  has their own.
- One search goes through addons, your files and your Jellyfin, Emby or Plex.
- The page of a film or series shows ratings, cast, the trailer, the other films in
  the series and similar titles. It also tells you which file will play, with what
  picture and sound, before you press Play. Some of this needs a free TMDB key.
- Lists can be your own, shared with the others at home, or brought in from MDBList,
  IMDb, Letterboxd and Trakt.
- When you can't decide, play a folder at random.

[More about browsing](docs/browsing.md)

### Watching

- If your browser or TV can play the file, it gets the file as it is. The server
  converts video only when there is no other way, and uses the graphics chip for it
  where it can (Intel QuickSync, VAAPI, NVENC, VideoToolbox, Media Foundation).
- The player remembers your audio and subtitle languages, can skip intros and
  credits, fixes subtitles that run early or late, and can make quiet dialogue louder.
- Pick a film on your phone and [send it to the TV](docs/playback.md#playing-on-a-television).
  The phone then works as the remote.
- [Watch together](docs/playback.md#watching-together) with people elsewhere, up to
  eight devices.
- With [Trakt](docs/trakt.md) connected, what you finish goes to your history, and
  what you watched elsewhere is marked here.

### Keeping it

- Downloads survive a restart and continue where they stopped. They can wait for the
  night, keep under a speed limit, and they pause when the disk is full.
- Follow a series and new episodes show up on Home and in a calendar. They can also
  download by themselves, picked by rules you set: resolution, size, languages.
- Get a [notification](docs/notifications.md) in the browser or through ntfy when an
  episode is out or a download fails.
- Your existing folders can be libraries too, read-only if you like. The app finds out
  what the files are and adds posters and descriptions.
- [Jellyfin, Emby and Plex](docs/media-server-management.md) libraries work as well.
  The app only reads them. You sign in to Plex on plex.tv, not here.
- Any file can be saved to the phone or laptop you are holding.
- The server backs up its own data every week. Copy that folder
  [to another disk](docs/backup.md), and back up your films separately.

### For everybody at home

- Everyone gets an account, and you decide which libraries and addons they see. There
  is no default password.
- A shared device can switch between people, with a PIN if you want one. Children get
  an account that shows only what you allow.
- Two-factor sign-in, a list of signed-in devices, and a ban for anybody guessing
  passwords.
- The [Android TV app](docs/android-tv.md) does all the usual things with the remote.
- A box with Kodi gets the same Home, libraries, sources and lists through the
  [Kodi add-on](docs/kodi.md), which your server installs and keeps up to date.
- The [Apple TV app](docs/apple-tv.md) works like the Android one. It isn't in the App
  Store, so you need a Mac with Xcode to put it on the television.
- The [app for iPhone and iPad](docs/ios-app.md) saves films and whole shows into the device
  and plays them on a plane. It needs a Mac with Xcode too.
- Neither of them? A private link puts your library and addons
  [into Stremio or Nuvio](docs/tv-addon.md), on a Samsung TV for example. The TV
  doesn't see the addresses or sign-ins behind it.
- The app speaks [ten languages](docs/languages.md): English, Czech, Slovak, German,
  Spanish, French, Italian, Polish, Brazilian Portuguese and Russian.
- If something doesn't work, administrators have statistics, a log and the reason why
  a film would not play.

Personalized addon URLs that already resolve through a debrid service work.
A raw torrent needs a Real-Debrid API token in Settings; the app never runs a
torrent engine. See [Addons and downloads](docs/downloads.md#real-debrid-and-other-debrid-services).

## Screenshots

| Home | Catalog |
| --- | --- |
| ![Home with the Spotlight and continue watching](docs/images/v0.8/home.jpg) | ![The catalog with a film's panel: its sources, the local copy first](docs/images/v0.8/catalog.jpg) |

| A film | A series |
| --- | --- |
| ![A film's detail with ratings, the source that will play and the cast](docs/images/v0.8/detail.jpg) | ![A series' episodes, with the one to watch next marked](docs/images/v0.8/detail-series.jpg) |

| Player | Watching together |
| --- | --- |
| ![The player with picture, sound and subtitle settings](docs/images/v0.8/player.jpg) | ![Two people watching a film in step](docs/images/v0.8/together.jpg) |

| Library | Download queue |
| --- | --- |
| ![Downloaded films in the library, with posters and descriptions](docs/images/v0.8/library.jpg) | ![Two films downloading, two waiting and one that needs attention](docs/images/v0.8/downloads.jpg) |

| Release calendar | A list |
| --- | --- |
| ![The calendar of followed series](docs/images/v0.8/follow.jpg) | ![A list of films made by one account](docs/images/v0.8/lists.jpg) |

| Android TV: Home | Android TV: title detail |
| --- | --- |
| ![The Android TV app's Home](docs/images/v0.8/tv-home.jpg) | ![A film's detail on Android TV with actions, what will play and the cast](docs/images/v0.8/tv-detail.jpg) |

<p>
  <img src="docs/images/v0.8/mobile-home.jpg" alt="Home on a phone" width="220">
  <img src="docs/images/v0.8/mobile-detail.jpg" alt="A series' detail on a phone" width="220">
  <img src="docs/images/v0.8/mobile-library.jpg" alt="The library on a phone" width="220">
  <img src="docs/images/v0.8/mobile-remote.jpg" alt="The phone as a remote for the television" width="220">
</p>

The films in the pictures are Blender Foundation open movies (CC BY) and old public
domain ones. The series is made up from the same open movies. Posters come from
Wikimedia Commons.

## Quick start

### With Docker

You need Docker. FFmpeg and everything else is in the image.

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
directory. Both registries carry `latest`, every release version and the
commit each published image was built from.

For a GUI-managed Docker host, use the
**[Portainer template](docs/install-portainer-unraid.md#portainer)** or the
**[Unraid CA template](docs/install-portainer-unraid.md#unraid)**. Both expose
the image, web port, persistent data and download paths through their normal
installation UI.

### On a Synology NAS

This takes a bit more setting up: folder ownership, QuickSync, and Container Manager
allows only one Compose file. You can do it with or without SSH: **[Install on a Synology NAS](docs/install-synology.md)**.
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
carries a macOS disk image (Apple Silicon, M1 or newer; sometimes added a few
hours after the rest), a Windows installer
and portable zip (x64), and Linux `.deb` and AppImage packages (x64, glibc
2.35+). All three apps bundle FFmpeg and run without Docker. On first launch
choose whether the server runs on this computer — you then pick where downloads
go — or whether the app opens a server already running elsewhere, and switch
between the two at any time.

The Windows app is not code-signed, so Windows asks once before the first launch.
The Mac app opens normally when its file is the signed one; a file with `-unsigned`
in its name has to be allowed once. The steps are in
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

Download `stremio-offline-tv-<version>.apk` from the
[latest release](https://github.com/NickRabit/stremio-offline/releases/latest). It
installs over an older version and then keeps itself at the version of your server.
**[Installing the Android TV app](docs/install-android-tv.md)** covers automatic
updates, the Obtainium alternative, the Downloader app and `adb install -r`;
**[Android TV app](docs/android-tv.md)** describes how to use it.

### In Kodi

The Docker image carries a Kodi add-on and a repository that installs and updates it
(Kodi 19 or newer):

1. On the web, copy the address under **Settings → Account → Kodi**. It is your server's
   address with `/kodi/` at the end.
2. In Kodi, turn on **Settings → System → Add-ons → Unknown sources**.
3. In **Settings → File manager → Add source**, enter the address.
4. In **Settings → Add-ons → Install from zip file**, open that source and pick
   `repository.stremio.offline`.
5. In **Install from repository → Stremio Offline Repository**, install **Stremio Offline**.
6. Start it, type the server's address without `/kodi/` and sign in with the code on your phone
   or with your name and password.

**[Kodi add-on](docs/kodi.md)** has the steps in detail, updates, using it and what to do when
something goes wrong.

### On Apple TV

There is no download. Apple TV takes apps only from the App Store, TestFlight or Xcode, so
for now you build the app from the source on a Mac and send it to the Apple TV over the
network. A free Apple ID is enough, but Apple may then ask you to install it again after a
week. **[Apple TV app](docs/apple-tv.md)** goes through it step by step, and says what the
app does not do yet.

### On phones and tablets

Open the address of your NAS or Docker host in your mobile browser. On iPhone
and iPad, add Stremio Offline to the Home Screen from Safari to open it without
the browser's address bar. On Android, Chrome offers app installation or a Home
Screen shortcut. See **[Phones and tablets](docs/mobile.md)** for the steps and
network requirements.

The **[iPhone and iPad app](docs/ios-app.md)** plays saved films without the server.
Before a flight, open **Downloads** to see how much you can watch or
[pack a trip](docs/ios-app.md#a-trip). You can still open Continue watching, Favourites
and Lists when the server is away. Build the app on a Mac with Xcode.

### Adding addons

In **Settings → Addons**, paste a full `manifest.json` URL. A catalog manifest supplies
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
a reverse proxy, set `PUBLIC_URL` to its external HTTPS base address. Treat
the link like a password. Anyone who receives it, including another device
through Stremio or Nuvio account sync, can browse and play the libraries, media
servers and addon sources available to that profile.
Rotating the link requires replacing the URL in the client. Revoking it ends
access. The TV plays the original file with its own supported codecs.

## Documentation

| Guide | What is in it |
| --- | --- |
| [Install on a Synology NAS](docs/install-synology.md) | Container Manager and SSH paths, `PUID`/`PGID`, backups, reverse proxy |
| [Portainer and Unraid templates](docs/install-portainer-unraid.md) | Template setup, persistent folders and the current listing status |
| [Configuration reference](docs/configuration.md) | Every environment variable, with defaults |
| [Your library in Stremio and Nuvio](docs/tv-addon.md) | The private addon for Samsung TVs and other clients: how it works, setup, who sees what, limits |
| [Home, search and the title detail](docs/browsing.md) | Arranging Home, the Spotlight, search and filmographies, the title detail, lists, random play |
| [Android TV app](docs/android-tv.md) | Using it with the remote, playing from the phone, the idle screen, its settings |
| [Kodi add-on](docs/kodi.md) | Adding the server's repository to Kodi, installing, updates, using it, limits, problems |
| [Apple TV app](docs/apple-tv.md) | Building it on a Mac, installing and renewing it, the remote, picture and sound, limits, problems |
| [What each client can do](docs/tv-clients.md) | The web, Android TV, Apple TV and Kodi function by function |
| [Trakt](docs/trakt.md) | Setting up the Trakt app, connecting an account, what is sent and taken over |
| [Notifications](docs/notifications.md) | Browser notifications and ntfy, what is sent, quiet hours |
| [App for iPhone and iPad](docs/ios-app.md) | Building it on a Mac, saving films into the device, watching without the server |
| [Phones and tablets](docs/mobile.md) | iPhone, iPad and Android, Home Screen setup, server access |
| [Playback](docs/playback.md) | Direct play vs. remux vs. transcode, the player, tracks and subtitles, play on TV, watching together |
| [Trailers](docs/trailers.md) | Where the trailer comes from, and how secure mode plays it |
| [Addons and downloads](docs/downloads.md) | Debrid addons, the queue, download rules, following series and films, save rules, saving to a device, config backup |
| [Backing up and restoring](docs/backup.md) | The weekly backup, getting it onto another disk, restoring, what is in the data folder |
| [Libraries](docs/libraries.md) | Several roots, types, artwork per library, splitting the download folder |
| [Library identification](docs/library-metadata.md) | How folders become titles, the scan, suggestions and Identify |
| [Languages](docs/languages.md) | Ten web and desktop languages, first-run detection, audio and subtitle preferences |
| [Accounts](docs/users.md) | Roles, per-user libraries and addons, profiles and PINs, child accounts, lists, two-factor sign-in, recovery |
| [Post-quantum readiness](docs/post-quantum.md) | Which cryptography is quantum-safe, enabling and checking the hybrid key exchange on your reverse proxy |
| [Hardware acceleration](docs/hardware-acceleration.md) | QuickSync and VAAPI, NVENC, VideoToolbox, Media Foundation, and how to tell it is really running |
| [Diagnostics and troubleshooting](docs/troubleshooting.md) | The log, the addon guard, symptom-to-page index |
| [Installing the macOS app](docs/install-mac.md) | Download, the first launch, updating and removing it |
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
| MKV with H.264 or HEVC the player supports | remux to fMP4, video copied | negligible |
| AC3, DTS, or TrueHD audio the player cannot take | remux, only the audio converted to AAC | low |
| MPEG-4 ASP, VC-1, and similar | real transcode to H.264 | high |

The table holds when the player can take the picture as it is; a codec it cannot
play is transcoded whatever the container. A quality other than **Original**
transcodes a file that is larger than that quality allows. On a NAS without
QuickSync, stay on original quality. [More on playback](docs/playback.md).

## Security

**Do not publish the app directly to the internet.** Login exists, but over
plain HTTP the session cookie travels in the clear. Put an HTTPS reverse proxy
in front of it or use a VPN; once the server sees `X-Forwarded-Proto: https` it
marks the cookie `Secure` itself. Use a trusted network for plain HTTP: it also carries passwords, authenticator setup keys and recovery codes. When pairing a phone or TV over a shared network, open the protected address on both devices.

- The server never runs addon code; it only reads their JSON APIs.
- Secure mode (**Settings → Security and privacy**, on by default) keeps the browser talking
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
  20 failures from one public address in an hour ban it for a day, a repeated ban
  lasts a week, 30 failures for one account from at least three addresses lock it
  for 15 minutes, and administrators see
  every attempt, block addresses or ranges and lift locks in **Settings →
  Security and privacy** and **Settings → Users**, with [alerts](docs/notifications.md). See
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

**Forgotten password or lost phone.** Add `ADMIN_USERNAME` with the account and
`ADMIN_PASSWORD_RESET` with the new password under `environment:` in the Compose
file (`.env` alone does not pass them on), then recreate the container with
`docker compose up -d`. The server resets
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

The Docker image includes its own build of FFmpeg, which is GPL-2.0-or-later (built with
x264). The server runs it as a separate program, so the licence of the
code stays MIT. The desktop app includes its own FFmpeg build under
LGPL-3.0-or-later, whose sources are attached to each release. What each distribution
contains, where the licence texts are and where to get FFmpeg's source is in
[docs/licensing.md](docs/licensing.md).
