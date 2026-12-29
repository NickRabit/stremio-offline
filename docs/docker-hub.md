# Stremio Offline

Stremio Offline is a server for your [Stremio](https://www.stremio.com/) addons that
you run at home. Phones, computers and the TV connect to it, and it does the talking
to the outside: it gets the catalogs, posters and streams, and downloads what you
want to keep. FFmpeg is included in the image.

![Phones, computers and the TV connect to Stremio Offline at home, which talks to your addons and debrid service and keeps your library on disk](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/overview.png)

This is an unofficial project, not affiliated with Stremio or Smart Code Ltd.
There is no content in it. Use only sources and accounts you have the right to use.

## Video

[![Stremio Offline 0.8 on YouTube](https://i.ytimg.com/vi/gwMla7-ardI/maxresdefault.jpg)](https://www.youtube.com/watch?v=gwMla7-ardI)

[A quick look at version 0.8](https://www.youtube.com/watch?v=gwMla7-ardI), and
[a shorter vertical one](https://www.youtube.com/shorts/qTyA9C9ouuU) if you are on
a phone. The films in them are Blender Foundation open movies (CC BY) and old
public domain ones. No films or addons come with the app.

## What it does

- Works with ordinary Stremio addons: catalogs, streams and subtitles. One search
  covers them, your own files and your Jellyfin, Emby or Plex.
- Plays files as they are when it can, and converts them only when it must. Intel
  QuickSync and VAAPI work on Linux hosts that have them.
- Downloads films, seasons and whole shows, continues after a restart, and can wait
  for the night or keep under a speed limit.
- Follows series, tells you about new episodes in the browser or through ntfy, and
  downloads them if you want.
- Sends a film from your phone to the Android TV app, and lets you watch together
  with people elsewhere.
- Turns your existing folders into libraries with posters and descriptions, read-only
  if you like.
- Syncs with Trakt and brings in lists from MDBList, IMDb and Letterboxd.
- Gives everybody at home an account of their own, children included.
- Speaks ten languages.

There are also apps for Mac, Windows, Linux and Android TV that connect to your
server, and an add-on for Kodi, which this image carries and Kodi installs and updates
straight from your server. There are also apps for Apple TV and, new in
0.9.21, for iPhone and iPad, which plays saved films without the server. You build both
yourself on a Mac. Some details, such as cast and similar titles, need a free TMDB key.

## Screenshots

| Home | Catalog |
| --- | --- |
| ![Home with the Spotlight and continue watching](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/home.jpg) | ![The catalog with a film's panel: its sources, the local copy first](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/catalog.jpg) |

| A film | A series |
| --- | --- |
| ![A film's detail with ratings, the source that will play and the cast](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/detail.jpg) | ![A series' episodes, with the one to watch next marked](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/detail-series.jpg) |

| Player | Watching together |
| --- | --- |
| ![The player with picture, sound and subtitle settings](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/player.jpg) | ![Two people watching a film in step](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/together.jpg) |

| Library | Download queue |
| --- | --- |
| ![Downloaded films in the library, with posters and descriptions](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/library.jpg) | ![Two films downloading, two waiting and one that needs attention](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/downloads.jpg) |

| Release calendar | A list |
| --- | --- |
| ![The calendar of followed series](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/follow.jpg) | ![A list of films made by one account](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/lists.jpg) |

| Android TV: Home | Android TV: title detail |
| --- | --- |
| ![The Android TV app's Home](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/tv-home.jpg) | ![A film's detail on Android TV with actions, what will play and the cast](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/tv-detail.jpg) |

| Phone: Home | Phone: title detail | Phone: remote for the TV |
| --- | --- | --- |
| ![Home on a phone](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/mobile-home.jpg) | ![A series' detail on a phone](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/mobile-detail.jpg) | ![The phone as a remote for the television](https://raw.githubusercontent.com/NickRabit/stremio-offline/main/docs/images/v0.8/mobile-remote.jpg) |

The films in the pictures are Blender Foundation open movies (CC BY) and old public
domain ones. The series is made up from the same open movies. Posters come from
Wikimedia Commons.

## Supported platforms and tags

One image supports **linux/amd64** and **linux/arm64**. Docker selects the
matching architecture automatically. Intel QuickSync drivers are included only
in the amd64 image.

| Tag | Meaning |
| --- | --- |
| `latest` | Most recently published image |
| `X.Y.Z` | A specific release; recommended for controlled upgrades |
| `X.Y` | Most recently published patch in that release series |
| Full commit SHA | Image from a specific source commit |

The same images are also published to
[GitHub Container Registry](https://github.com/NickRabit/stremio-offline/pkgs/container/stremio-offline).
Version history is in [GitHub Releases](https://github.com/NickRabit/stremio-offline/releases).

## Quick start with Docker Compose

Save this as `compose.yml` in a new directory:

```yaml
services:
  stremio-offline:
    image: nickrabit/stremio-offline:latest
    restart: unless-stopped
    init: true
    ports:
      - "8090:8080"
    environment:
      TZ: Europe/Prague
      PUID: "1000"
      PGID: "1000"
    volumes:
      - ./data:/data
      - ./downloads:/downloads
```

Create the folders and start the server:

```bash
mkdir -p data downloads
docker compose pull
docker compose up -d
```

Open **http://localhost:8090**, or `http://<server-ip>:8090` from another
device on your network. On first run, create your administrator account; there
is no default password. Add other users and connect your addons and libraries
in the interface.

Set `PUID` and `PGID` to the user and group that own your media folders.
On Linux, `id -u` and `id -g` show the current user's IDs. On a NAS, use
absolute paths to your shared folders instead of `./data` and `./downloads`.
The selected user must be able to write to both directories.

The example works without a GPU. Every setting it leaves out has a working
default; the [configuration reference](https://github.com/NickRabit/stremio-offline/blob/main/docs/configuration.md)
lists them all.

## Synology with QuickSync and a second disk

On a Synology NAS the minimal example runs, but conversion stays in software,
which can take every core and make DSM stop responding. This variant adds
Intel QuickSync, a second shared folder as a library, addons on your own
network and a health check. In **Container Manager → Project → Create**, choose
a folder such as `/volume1/docker/stremio-offline` and paste this as the
project's `docker-compose.yml`:

```yaml
services:
  stremio-offline:
    image: nickrabit/stremio-offline:latest
    container_name: stremio-offline
    restart: unless-stopped
    init: true
    ports:
      - "8090:8080"
    environment:
      TZ: Europe/Prague
      # Owner of the download folder: ls -nd /downloads in the container terminal.
      # 1030 is one Synology account, yours may differ; 100 is the Synology users group.
      PUID: "1030"
      PGID: "100"
      # Intel QuickSync. RENDER_GID is the group that owns renderD128; see below.
      VAAPI_DEVICE: /dev/dri/renderD128
      RENDER_GID: "937"
      # The download folder must stay listed, or its library falls outside every grant.
      LIBRARY_ROOTS: /downloads,/libraries/video
      # Addons served from your own network (a host or IP, comma-separated).
      ALLOW_ADDON_HOSTS: ""
    devices:
      - /dev/dri:/dev/dri
    volumes:
      - /volume1/docker/stremio-offline/data:/data
      - /volume1/video/downloads:/downloads
      - /volume1/video:/libraries/video
    healthcheck:
      test: ["CMD", "bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET /api/status HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n' >&3 && head -n1 <&3 | grep -q ' 200 '"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 20s
```

Create the data and download folders in File Station first, then fill in three
numbers. After the first start, open the container's **Terminal** in Container
Manager and run:

```bash
ls -nd /downloads
ls -n /dev/dri
```

The first command shows the owner of the download folder: put its two numbers
into `PUID` and `PGID`. The second shows the group of `renderD128`: put it
into `RENDER_GID`. Then use **Action → Build** on the
project, which recreates the container with the new values. The log line
`VAAPI is available` confirms the server can use the GPU; a warning in its place names
what to fix.

Without an Intel GPU, remove the `devices` block and both VAAPI lines, or the
container will refuse to start. Without a second disk, remove its volume line
and `LIBRARY_ROOTS`. The
[Synology guide](https://github.com/NickRabit/stremio-offline/blob/main/docs/install-synology.md)
covers the same setup with an `.env` file, and
[hardware acceleration](https://github.com/NickRabit/stremio-offline/blob/main/docs/hardware-acceleration.md)
explains how to tell the GPU is really working.

## Persistent data

| Container path | What to keep |
| --- | --- |
| `/data` | Accounts, settings, addons, library metadata, follows, download queue/history, statistics and artwork |
| `/downloads` | Downloaded media |

The server backs itself up into `/data/backups` every week while it runs. Copy that
folder to another disk. If you would rather copy all of `/data`, stop the server
first: a copy of the live database is not a valid backup. Films and your other
library folders are not part of the backup, so back those up separately. See
[Backup and restore](https://github.com/NickRabit/stremio-offline/blob/main/docs/backup.md).

Recreating the container keeps your installation as long as these mounts stay. An
extra library needs a volume mount and an entry in `LIBRARY_ROOTS`; see the library
guide.

## Updating

Back up your data, then run:

```bash
docker compose pull
docker compose up -d
```

For a pinned version, change the image tag to the desired release before
pulling. Restarting an existing container alone does not download a new image.

## Documentation

| Guide | Covers |
| --- | --- |
| [Synology installation](https://github.com/NickRabit/stremio-offline/blob/main/docs/install-synology.md) | Container Manager, folders, ownership and QuickSync |
| [Configuration](https://github.com/NickRabit/stremio-offline/blob/main/docs/configuration.md) | Environment variables and defaults |
| [Hardware acceleration](https://github.com/NickRabit/stremio-offline/blob/main/docs/hardware-acceleration.md) | GPU configuration and verification |
| [Addons and downloads](https://github.com/NickRabit/stremio-offline/blob/main/docs/downloads.md) | Addon manifests, debrid services, downloads and save rules |
| [Libraries](https://github.com/NickRabit/stremio-offline/blob/main/docs/libraries.md) | Multiple media folders and access |
| [Jellyfin, Emby and Plex](https://github.com/NickRabit/stremio-offline/blob/main/docs/media-server-management.md) | Connecting remote media servers |
| [Accounts](https://github.com/NickRabit/stremio-offline/blob/main/docs/users.md) | Users, permissions and password recovery |
| [Home, search and the title detail](https://github.com/NickRabit/stremio-offline/blob/main/docs/browsing.md) | Arranging Home, search, lists |
| [Trakt](https://github.com/NickRabit/stremio-offline/blob/main/docs/trakt.md) | Connecting Trakt accounts |
| [Notifications](https://github.com/NickRabit/stremio-offline/blob/main/docs/notifications.md) | Browser notifications and ntfy |
| [Android TV app](https://github.com/NickRabit/stremio-offline/blob/main/docs/android-tv.md) | Using the app with the remote |
| [Kodi add-on](https://github.com/NickRabit/stremio-offline/blob/main/docs/kodi.md) | Adding the server's repository to Kodi, installing and updating |
| [Apple TV app](https://github.com/NickRabit/stremio-offline/blob/main/docs/apple-tv.md) | Building and installing it from a Mac |
| [App for iPhone and iPad](https://github.com/NickRabit/stremio-offline/blob/main/docs/ios-app.md) | Saving films into the device and watching without the server |
| [Phones and tablets](https://github.com/NickRabit/stremio-offline/blob/main/docs/mobile.md) | Mobile browser and Home Screen setup |
| [Backup and restore](https://github.com/NickRabit/stremio-offline/blob/main/docs/backup.md) | Preserving and restoring your installation |
| [Troubleshooting](https://github.com/NickRabit/stremio-offline/blob/main/docs/troubleshooting.md) | Logs and playback diagnostics |
| [All documentation and clients](https://github.com/NickRabit/stremio-offline#documentation) | Playback, desktop apps, Android TV and more |

## Access and troubleshooting

Use an HTTPS reverse proxy or a VPN for access outside your home network;
do not expose the plain HTTP port directly to the internet.

```bash
docker compose ps
docker compose logs --tail=100 stremio-offline
curl --fail http://localhost:8090/api/status
```

The status endpoint returns JSON with `"status":"ok"` when the server is up.

Personalized addon URLs that resolve through a debrid service are supported.
Raw torrents require a Real-Debrid token; the app does not include a torrent engine.

## Project and license

[Source code](https://github.com/NickRabit/stremio-offline) ·
[Report an issue](https://github.com/NickRabit/stremio-offline/issues) ·
[Support development](https://ko-fi.com/nickrabit)

The application code is MIT licensed. The image includes its own build of FFmpeg with
GPL components, run as a separate process. See
[licensing details](https://github.com/NickRabit/stremio-offline/blob/main/docs/licensing.md)
for licenses and source information.
