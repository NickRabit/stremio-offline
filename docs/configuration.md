# Configuration reference

Every setting is an environment variable of the container. Start from
[`.env.example`](../.env.example), copied to `.env` next to `compose.yml`: the
supplied Compose files pass the common variables on from there.

A variable that the Compose file does not name, such as `ADMIN_PASSWORD_RESET` or
`TEST_INSTANCE`, has no effect in `.env` alone. Add it under `environment:` of the
service and recreate the container with `docker compose up -d`.

## Paths and identity

| Variable | Default | Meaning |
| --- | --- | --- |
| `STREMIO_OFFLINE_PORT` | `8090` | Host port the UI is published on. |
| `DOWNLOAD_PATH` | `./downloads` | Host directory for downloaded media. |
| `PUBLIC_URL` | *(unset)* | The address phones reach this instance at, such as `https://media.example.net/offline/`. Used for the QR code of **Sign in with phone** in a browser opened on `localhost`, where the page's own address would open the phone itself, and as the address of the [Stremio and Nuvio addon link](tv-addon.md#setting-it-up); without it the link uses the address the settings page was opened at. A loopback address, credentials, a query or a fragment make the value ignored. See [Accounts](users.md#signing-a-browser-in-with-a-phone). |
| `DATA_PATH` | `./data` | Server data: account, addons, artwork, stats, queue. An ordinary folder. The server backs it up by itself; see [Backing up and restoring](backup.md). |
| `BACKUP_DIR` | `DATA_DIR/backups` | Where those backups go, as a path inside the container. A folder on another disk needs a mount of its own and has to be writable by `PUID`/`PGID`. |
| `PLAYBACK_DIR` | `DATA_DIR/playback` | Parent folder for temporary converted films. When set, the server creates and owns the `stremio-offline-playback` child and never removes or empties the configured folder itself. If a file or link already has that name, it is left alone and the server falls back to `DATA_DIR/playback` with an error in the log. Conversion output and extracted subtitle files live there; the output can hold a whole film per viewer, so leave room for roughly one film per concurrent viewer. A RAM folder without the bounded design in [Issue #682](https://github.com/NickRabit/stremio-offline/issues/682) can run out of memory; use another disk such as an SSD/NVMe volume instead of RAM. |
| `PLAYBACK_PAUSED_RELEASE_MINUTES` | `30` | How long a converted session may stay paused before the server stops it. The player reports paused on the existing ping; a ping without that field never starts the clock, so an older client is left alone. `0` disables the release. A non-numeric or negative value uses the default. Direct play is never released this way. |
| `TZ` | `Europe/Prague` | Container timezone. Log timestamps stay in UTC whatever it is set to. |
| `UV_THREADPOOL_SIZE` | `16` | Threads Node uses for filesystem, DNS lookup and zlib work. The image sets 16; Node's own default is 4. |
| `PUID` / `PGID` | `1000` / `1000` | User the process runs as. Match the owner of `DOWNLOAD_PATH`. |
| `FIX_PERMISSIONS` | `0` | `1` chowns the whole download folder once at start. Slow on a large library. |

## Reverse proxy and client address

| Variable | Default | Meaning |
| --- | --- | --- |
| `TRUST_PROXY` | empty | Comma-separated addresses or CIDRs of reverse proxies allowed to name the client. Empty trusts no proxy. Hop counts, blanket ranges and IPv6 ranges that would cover every IPv4 address are refused at startup. |
| `TRUST_PROXY_HEADER` | `x-forwarded-for` | Which header those proxies set. `cf-connecting-ip` for a cloudflared tunnel. |

**Direct:** nothing to set. Forwarding headers are ignored.

**Reverse proxy:** set `TRUST_PROXY` to the proxy's address. The proxy must append to
`X-Forwarded-For`, and only the proxy may reach the app's port. The proxy also decides
the HTTPS key exchange; see [Post-quantum readiness](post-quantum.md).

**cloudflared:** set `TRUST_PROXY` to the cloudflared container or host address and
`TRUST_PROXY_HEADER=cf-connecting-ip`; do not publish the app port. Cloudflare overwrites
the header, which is why only that mode reads it.

Trust only the proxy's own address or network, and firewall or bind the app port so it is
reachable only through that proxy. A request whose client cannot be determined is throttled
by the proxy's address and logged as `unresolved`, and first-run setup and the desktop's
local checks always use the real connection, never these headers.

### Always HTTPS (HSTS)

With the `Strict-Transport-Security` header a browser remembers that an address is opened
only over HTTPS, even when somebody types `http://`. The app does not send it, because only
you know what else runs on that name. Turn it on in the proxy, once HTTPS has worked for a
while and the certificate renews itself.

Before you do:

- It covers the whole name, every port included. With `https://nas.example.net` protected,
  the browser no longer opens `http://nas.example.net:8090` or anything else there that only
  speaks HTTP. A name used by this app alone avoids that.
- It can be taken back only over working HTTPS. When the certificate runs out, the browser
  does not let you past the warning.
- Addresses made of numbers, such as `192.168.1.20`, are not affected.

Start with a day (`max-age=86400`). When nothing breaks, raise it to a year. Leave out
`includeSubDomains` and `preload` unless every name under yours runs on HTTPS.

| Proxy | Where |
| --- | --- |
| Synology DSM 7 | **Control Panel → Login Portal → Advanced → Reverse Proxy**, edit the rule, **Enable HSTS**. DSM chooses the time and the scope itself; see below. |
| Caddy | `header Strict-Transport-Security "max-age=86400"` in the site block |
| nginx | `add_header Strict-Transport-Security "max-age=86400" always;` in the HTTPS `server` block. A `location` with an `add_header` of its own needs the line too. |
| Cloudflare | **SSL/TLS → Edge Certificates → HTTP Strict Transport Security**. The shortest time is a month, and it applies to every name of the domain that goes through Cloudflare. |

To turn it off, send `max-age=0` over HTTPS first and keep HTTPS running until everybody has
opened the app again. Removing the line alone leaves browsers with what they remember.

DSM offers only the checkbox. Look at what it sends before you rely on it, above all
whether it says `includeSubDomains`:

```bash
curl -sI https://nas.example.net | grep -i strict-transport
```

Unticking it stops the header, but browsers keep the rule until its time runs out.

## Home network

Private addresses always count as home: loopback, RFC 1918, link-local and IPv6 ULA
addresses. An administrator can add more single addresses or CIDR ranges, one per line,
under **Settings → Away from home → Home network**. The server normalizes and
de-duplicates them, keeps at most 64, and refuses ranges that would include every address.

- **NAS port publishing** that keeps the client's source address, such as iptables DNAT or
  Docker's default IPv4 publishing, needs no range: the server sees the client's own
  private address.
- **Docker Desktop on macOS or Windows, and Docker's userland proxy**, replace every
  client's source address with the gateway's private address. Every client therefore
  counts as home. Trusting that Docker gateway as a proxy is wrong: it is not a proxy and
  sends no forwarded client address, so do not add it to `TRUST_PROXY`.
- **A reverse proxy or tunnel on a private address without `TRUST_PROXY`** makes every
  client count as home. Set `TRUST_PROXY` to that proxy so the server can use the real
  client address instead.
- **A reverse proxy on a public address without `TRUST_PROXY`** makes every client count as
  away.
- **VPN:** a VPN that gives clients RFC 1918 addresses counts as home without extra
  configuration. A carrier-grade NAT VPN in `100.64.0.0/10` counts as away until its range
  is added. Add the VPN's own subnet, not the whole `100.64.0.0/10`, when that subnet is
  known.
- **IPv6 at home:** devices reaching the server through global IPv6 addresses count as away
  until the home prefix is added. A residential prefix can change; update the range when it
  does.

Check the result with a phone on mobile data. Under **Settings → Account → Signed-in
devices** the phone must show as away from home, while a computer at home shows as home. If
every device shows as home, the server sees one shared address; review the deployment cases
above.

Administrators can also set a **quality limit away from home** under **Settings → Away
from home**: No limit, 1080p, 720p or 480p. No limit is the server default. An adult
account can choose its own value under **Settings → Playback and subtitles**, higher
than the server default too, or inherit it. A child account cannot: an administrator
sets its value under **Settings → Users**, where the same choice exists for every
account. The limit applies only to playback started away from home and only when the
server has confirmed an encoder.

It is a resolution limit with a best-effort bitrate target. VideoToolbox, NVENC, Media
Foundation and libx264 honour the target bitrate; VAAPI without bitrate control falls back
to constant quality, so the limit caps only the resolution there. The limit is a playback
convenience, not an access control: downloads, AirPlay, the Samsung TV addon and external
players given a media link receive the original bytes by design.

## Logging

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOG_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARN`, `ERROR`. `DEBUG` adds request and conversion detail. |
| `LOG_MAX_BYTES` | `5242880` | Size of one log file before it rotates to `app.log.1`. |
| `LOG_RETENTION_DAYS` | `7` | Age at which records are dropped. `0` disables cleanup. |

## Secure mode

Posters, backdrops, episode stills and addon logos used to be loaded by the
browser straight from the provider's CDN, which handed that provider every
viewer's address and the title they were looking at. In secure mode the server
fetches each image once, caches it under `DATA_PATH/images` and hands the page an
opaque link, so no artwork address ever reaches the machine the browser runs on.
A Content-Security-Policy enforces it: the page may load nothing but this
instance.

One script is served with a policy of its own: the worker that draws styled
subtitles (`/assets/ass-renderer-*.js`) may compile WebAssembly
(`'wasm-unsafe-eval'`). A worker follows the policy of its own response, so the
page and every other script stay without that permission.

The switch lives in **Settings → Security and privacy**, not in the environment: it is the
kind of thing worth trying both ways without recreating the container. It is on
for a new install and stays on across upgrades; turning it off makes the browser
load artwork straight from the provider again.

A client that can load pictures only from this server sends `X-Artwork: proxied`
on its requests. The server then hands that client picture links through
`/api/image/…` even when secure mode is off. Any other value is ignored, and a
request without the header is answered exactly as before. The header never turns
secure mode's proxying off.

What secure mode covers, and what it deliberately leaves out:

- Proxied: posters, backdrops, logos, episode stills and posters, gallery
  pictures, cast photos, and addon logos and backgrounds. An SVG is served
  with a sandboxing policy, so opening one directly cannot run anything.
- Dropped from metadata: an addon's `website` and `links` fields; the site
  links on a title come from the server's own `/api/links`.
- Not affected by the switch: streams, subtitles and downloads always go
  through the server, in secure mode or not.
- Left out on purpose: in-app trailers. They play from YouTube only with
  secure mode off; with it on, a trailer opens in a new tab.

| Variable | Default | Meaning |
| --- | --- | --- |
| `IMAGE_CACHE_MB` | `512` | Disk the cached artwork may take before the oldest images are dropped. |
| `IMAGE_CACHE_TTL_DAYS` | `0` | Age at which a cached image is dropped even while the cache is under its limit. `0` keeps the limit as the only rule. |
| `IMAGE_CACHE_INDEX_TTL_DAYS` | `90` | Days after which an unused link to a remote image, with no cached bytes, is forgotten. `0` keeps links whatever their age; past 200,000 links without bytes the oldest go anyway. |
| `IMAGE_MEMORY_MB` | `32` | Process memory in front of the cached catalogue images. A hit is served without touching the disk; `0` turns the layer off. |

The byte limit and `IMAGE_CACHE_TTL_DAYS` govern the cached **image data**;
`IMAGE_CACHE_INDEX_TTL_DAYS` governs the **link** behind an id. `0` for the byte
TTL is deliberate: the cap is the rule, and a value such as `30` would free disk
earlier at the cost of refetching. A link idle longer than
`IMAGE_CACHE_INDEX_TTL_DAYS` is forgotten, so a page left open that long may have
to be reloaded, while anything the server stored keeps its original address and
is linked again when it is next shown. The cache is checked at start and every
six hours, not only when an image is downloaded.

Crossing the cap drops the oldest files until the smaller of 8 MiB and 2% of the
cap (at least one byte) is free; at 512 MiB that margin is 8 MiB. A cache that
stays larger than its cap therefore evicts on every maintenance pass, so
raise `IMAGE_CACHE_MB`. At startup the most recently used files are read into that
memory in the background and never delay the server.

The first visit to a catalogue is slower, because the server is fetching those
posters; after that they are served from the cache. Dropping an image only frees
the bytes, never the link the page already holds.

## Remote posters

Posters and backdrops from a Jellyfin or Emby library are cached the same way,
under `DATA_PATH/remote-images`. The browser is allowed to keep a versioned
poster for a year, the disk copy serves a cold browser and another device, and
the memory copy keeps a refresh off the NAS. Every request still rechecks the
viewer's grant before either copy is read, and a disabled library is never
served from cache.

| Variable | Default | Meaning |
| --- | --- | --- |
| `REMOTE_IMAGE_CACHE_MB` | `512` | Disk those images may take before the oldest are dropped. The same headroom rule as above applies. |
| `REMOTE_IMAGE_MEMORY_MB` | `128` | Process memory in front of that disk. Remote posters are larger than catalogue tiles, so this holds roughly a thousand of them. A hit does not touch the disk; `0` turns the layer off. |

A poster a browser has already downloaded cannot be taken back for up to a year,
so revoking a grant or disabling a library hides it from new readers only.

Match history, external ids, follows and the rest of `state.json` are already
resident in memory after startup; there is no second memory cache in front of
them.

## Library artwork

A picture that sits next to the media (`poster.jpg`, `folder.jpg`) is never
touched: it belongs to the folder. What is capped here are the thumbnails the
server generates itself — a frame out of the video, or the poster of the title a
path is matched to. They live under `DATA_PATH/artwork/<library id>/`. Removing a
library keeps them for a month, so adding the same folder again restores its
thumbnails; **remove and forget** deletes them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MOSAIC_CACHE_MB` | `128` | Composed fan pictures on disk before the oldest are dropped. |
| `MOSAIC_MEMORY_MB` | `32` | Composed fans kept in memory. `0` turns that layer off. |
| `ARTWORK_CACHE_MB` | `256` | Disk those thumbnails may take before the least recently used are dropped. |
| `THUMB_MEMORY_MB` | `32` | Process memory in front of the library poster and wide bytes. A hit does not touch the disk; `0` turns the layer off. |
| `LIBRARY_META_TTL_DAYS` | `14` | Age at which the scan re-reads a bound series, so its episode titles stay current. `0` switches the pass off. Only libraries the interface opened are refreshed. |

Crossing `ARTWORK_CACHE_MB` drops the oldest files until the smaller of 8 MiB and
2% of the cap (at least one byte) is free; at 256 MiB that margin is 5.2 MiB. A
cache that stays larger than its cap therefore evicts on every maintenance
pass, so raise `ARTWORK_CACHE_MB`. At startup the most recently used thumbnails are read into
the memory in the background and never delay the server.

The ceiling counts the generated image files, not the `index.json` beside them,
so the directory can be slightly larger than `ARTWORK_CACHE_MB`. Thumbnails of
videos that no longer exist are cleaned every six hours and when the library is
browsed, at most hourly — but only after the library has been read completely.
A library that looks empty is cleaned only when it is still empty on the next
pass, so a share that is not mounted does not cost its thumbnails.

A dropped thumbnail is generated again on the next visit; nothing else is lost.

## Libraries

The download directory is a library like any other. Extra ones are added from the
interface, and a library can only be created inside a **granted root**: a folder
the deployment allows the process to read. Under Docker the grants come from the
environment, on a desktop build from the native folder picker.

| Variable | Default | Meaning |
| --- | --- | --- |
| `LIBRARY_ROOTS` | `DOWNLOAD_PATH` | Comma-separated roots a library may be added from. A relative entry is ignored and logged. |
| `EXTRA_LIBRARY_PATH` | `./datacenter` | Host folder behind the second mount compose ships, `/libraries/datacenter` in the container. |
| `EXTRA_LIBRARY_MODE` | `rw` | `ro` mounts that folder read-only, so the app cannot change anything in it. |

Both compose files already carry that second mount, so an extra disk is one
variable and one entry:

```dotenv
EXTRA_LIBRARY_PATH=/volume2/datacenter
LIBRARY_ROOTS=/downloads,/libraries/datacenter
```

[Connecting media you already have](libraries.md#connecting-media-you-already-have)
compares a read-only library with one shared folder.

The mount only makes the disk reachable; `LIBRARY_ROOTS` is what grants it. Once
the variable is set it replaces the default, so the download directory has to be
listed too or the library you have today falls outside every grant. A third disk
is one more mount next to those in `volumes:` plus one more entry in the list.

The picker shows every granted root as a top-level row of its own, so a library
outside the download directory never appears inside it.

A root outside every grant is refused, and so is a folder that is already another
library's root. A root *inside* another library is legal: the parent then stops
walking, matching and sweeping that folder, which is what makes it possible to
split the download directory into a films and a series library without moving a
single file. [Libraries](libraries.md) walks through that, the types, the
per-library switches and what happens when a disk is unplugged.

Removing a library never touches the media. `?forget=1` drops what the server
remembers about it — the match history and its thumbnails — and nothing else.

## Addon access

Every connection the server opens for an addon -- manifests, catalogues,
artwork, subtitles, streams, every redirect, and every segment and key of an
HLS playlist -- is checked against the private ranges first: loopback, the LAN,
link-local and cloud metadata, carrier-grade NAT, and the IPv6 forms of all of
them (mapped, NAT64, 6to4, Teredo, unique-local). The name is checked again when
the socket opens, so a DNS answer that changes in between is caught. FFmpeg never
receives an addon URL: it reads through the server's own media proxy.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ALLOW_ADDON_HOSTS` | *(empty)* | Comma-separated hosts on the LAN that may be used as addons. |
| `ALLOW_PRIVATE_ADDONS` | `0` | `1` opens the whole private network. Prefer `ALLOW_ADDON_HOSTS`. |

## Addon guard

Details in [Troubleshooting](troubleshooting.md#when-an-addon-stops-answering).

| Variable | Default | Meaning |
| --- | --- | --- |
| `ADDON_GUARD` | `1` | `0` turns concurrency limiting and the circuit breaker off. |
| `ADDON_MAX_CONCURRENT` | `8` | Concurrent requests allowed to one host. |
| `ADDON_MAX_QUEUE` | `256` | Requests waiting for a slot on one host. |
| `ADDON_MIN_INTERVAL_MS` | `0` | Minimum gap between requests to one host. |
| `ADDON_BREAKER_FAILURES` | `5` | Consecutive failures before an addon installation, or a host nobody can connect to, is taken out of service. |
| `ADDON_BREAKER_COOLDOWN_MS` | `30000` | First cooldown; each further outage doubles it. |
| `ADDON_BREAKER_MAX_COOLDOWN_MS` | `300000` | Ceiling for that doubling. |

## Search everywhere

| Variable | Default | Meaning |
| --- | --- | --- |
| `SEARCH_EVERYWHERE_ENABLED` | `1` | Search everywhere is on: its routes are registered and the local search index is built in the background. `0` switches it off: then the routes are not registered, the index is not built and existing search is unchanged. Sessions are memory-only, so turning it off and restarting needs no cleanup. |

## Wikidata guard

Wikidata answers slower than an addon, so it has a guard of its own with wider spacing.
A timeout we set ourselves never counts as the host being down. Details in
[Troubleshooting](troubleshooting.md#when-a-title-is-missing-its-links).

| Variable | Default | Meaning |
| --- | --- | --- |
| `WIKIDATA_GUARD` | `1` | `0` turns concurrency limiting and the circuit breaker off. |
| `WIKIDATA_MAX_CONCURRENT` | `2` | Concurrent queries allowed to `query.wikidata.org`. |
| `WIKIDATA_MAX_QUEUE` | `4` | Requests waiting for a slot on that host. |
| `WIKIDATA_MIN_INTERVAL_MS` | `1500` | Minimum gap between queries, so a row of titles does not burn the query budget. |
| `WIKIDATA_BREAKER_FAILURES` | `3` | Consecutive failures before the host is taken out of service. |
| `WIKIDATA_BREAKER_COOLDOWN_MS` | `30000` | First cooldown; each further outage doubles it. |
| `WIKIDATA_BREAKER_MAX_COOLDOWN_MS` | `300000` | Ceiling for that doubling. |

## Addon manifests

A manifest is stored when the addon is added, and it decides which catalogues are
offered and which addons are asked for streams and subtitles. The server refreshes
the manifests of enabled addons in the background; how often is set in **Settings →
Addons**, where *Off* leaves it to the buttons on the Addons screen -- one per addon
and one for the whole list. A provider that does not answer keeps the manifest
already stored. The moment of the last round is remembered, so restarting the
container does not start a round that is not due yet.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ADDON_AUTO_REFRESH` | `1` | `0` stops the server refreshing manifests on its own, whatever the interval in Settings says. |
| `STREAM_ADDON_TIMEOUT_MS` | `60000` | How long a stream request to one addon may take before its answer is dropped. Debrid addons that resolve on request can be slow. |

## Library metadata

The scan is described in [Library identification](library-metadata.md).

| Variable | Default | Meaning |
| --- | --- | --- |
| `LIBRARY_SCAN_GAP_MS` | `0` | Pause between two metadata lookups while a scan runs. Off by default: the scan asks one trusted provider at a time and honours TMDB's `Retry-After`. Set it only for a provider that needs pacing. |
| `PLAYBACK_IDLE_SECONDS` | `300` | How long a session nobody came back for still counts as watching, which is what pauses a scan (and the backdrop work) behind it. The end-to-end stack shortens it, because its players die rather than leave. |
| `LIBRARY_AUTO_SCAN` | `1` | `0` stops the server ever scanning on its own, whatever the switch in Settings says. |
| `LIBRARY_AUTO_SCAN_INTERVAL_MS` | `21600000` | How often the automatic scan checks whether the library changed. A check on an unchanged tree asks the addons nothing. |

## Conversion

Details in [Playback](playback.md) and
[Hardware acceleration](hardware-acceleration.md).

| Variable | Default | Meaning |
| --- | --- | --- |
| `FFMPEG_READRATE` | `1.5` | How far ahead of real time conversion may run. |
| `FFMPEG_READRATE_REMUX` | `3` | The same for remux only. Lower it to `2` if the NAS chokes on write bursts. |
| `FFMPEG_BURST` | `30` | Seconds read at full speed before the read rate applies, so the first segment is ready quickly. |
| `FFMPEG_PRESET` | `veryfast` | `libx264` preset. Software fallback only. |
| `FFMPEG_CRF` | `23` | `libx264` quality. Lower means better and heavier. Software fallback only. |
| `FFMPEG_PATH` | *(unset)* | Full path to the `ffmpeg` executable to run. Unset or empty, `ffmpeg` from `PATH` is used. |
| `FFPROBE_PATH` | *(unset)* | The same for `ffprobe`. |
| `PLAYBACK_LEAD_CAP_SECONDS` | `0` | High mark, in seconds, for the conversion lead over the furthest segment the player fetched. `0`, a negative value or a non-number turns the cap off. POSIX conversion processes are suspended at this mark and resumed below 60% of it. Windows lacks `SIGSTOP`, so the cap stays off there. A film sent over AirPlay with its subtitles is held at 120 seconds even when the cap is off. |
| `VAAPI_QP` | `23` | Hardware CQP quality. Lower means better and more bitrate. |
| `VAAPI_DEVICE` | *(unset)* | Render node, usually `/dev/dri/renderD128`. |
| `VIDEOTOOLBOX` | `1` | macOS only. `0` stops the desktop backend probing or using VideoToolbox. |
| `VIDEOTOOLBOX_QUALITY` | `60` | macOS constant-quality value (`-q:v`, 1–100). Higher means better and more bitrate — the opposite of `VAAPI_QP`. |
| `NVENC` | `1` | Linux and Windows. `0` stops the server probing or using an NVIDIA encoder (`h264_nvenc`). It is only probed when no VAAPI device is set. |
| `NVENC_CQ` | `23` | NVENC constant-quality value, used when no target bitrate applies. Lower means better and more bitrate. |
| `MEDIAFOUNDATION` | `1` | Windows only. `0` stops the desktop backend probing or using Media Foundation. |
| `MEDIAFOUNDATION_QUALITY` | `60` | Windows constant-quality value (1–100), used when the graphics card's encoder takes it. Higher means better and more bitrate. |
| `RENDER_GID` | *(unset)* | GID owning the render node. Without it the process cannot open the device. |
| `LIBVA_DRIVER_NAME` | *(auto)* | Force `iHD` (Gemini Lake and newer) or `i965` (older Braswell). |

## Restricted / demo mode

| Variable | Default | Meaning |
| --- | --- | --- |
| `RESTRICTED_MODE` | `0` | `1` locks the whole instance for a shared demo. Addons, settings, passwords and secret export become read-only, and the account list is visible but unchangeable. Guests can still browse, play, download to the library and save to their own device. Create the account (or inject `ADMIN_USERNAME` / `ADMIN_PASSWORD`) and confirm sign-in, then set `1` and recreate the container — not merely restart. For real separation between people use an account, not this: see [Accounts](users.md). |
| `TEST_INSTANCE` | `0` | `1` marks an instance that runs on a copy of another instance's data. Everything done by hand still works, but nothing that starts on its own reaches outside: unfinished downloads come back paused, followed series are not checked, Trakt is neither read nor written, the library is not scanned on a timer, addon manifests and Home catalogues are not refreshed in the background, and no notification is sent. The iPhone app takes it for a different server, so the films saved from the real one stay apart. Remote media servers are still contacted when someone browses or plays from them. See [A test instance beside the real one](install-synology.md#a-test-instance-beside-the-real-one). |

## Remote media servers

| Variable | Default | Meaning |
| --- | --- | --- |
| `MEDIA_SERVER_KEY_FILE` | *(unset)* | Path to the key that encrypts saved Jellyfin, Emby, Plex and Trakt sign-ins. Leave it unset and the server creates `DATA_PATH/media-server.key` on startup: 32 raw random bytes, owner-only (`0600`), owned by the process user. That happens only when the install has no saved remote login yet. An existing file is kept byte for byte, including a short, loose or symlinked one, and a missing key is never replaced once a login has been stored. Set the variable to opt out and point at a file you manage yourself; that file is not created or repaired. The key is read on every operation, so replacing it without signing in again makes the stored tokens undecryptable by design. Back it up with `DATA_PATH`; see [Remote media servers](media-server-management.md). |

With the variable unset there is nothing to generate by hand. The file appears in
the data directory the first time the server starts, and the same file is reused
after that. Copy it with the rest of `DATA_PATH`.

A shared folder can ignore the mode requested at creation. Synology's `docker`
share grants Everyone read on every new file. Startup tightens the new key to
owner-only, and the same happens for the vault directory and each stored token.
When the folder will not keep that restriction, the key is removed and a remote
login cannot be saved.

Set the variable only when the key should live somewhere else. The file must
already exist, be a regular file of exactly 32 raw random bytes, owner-only
(`0600`) and owned by the process user. Compose passes the variable through and
mounts nothing for it:

```sh
node -e 'const {randomBytes}=require("node:crypto");require("node:fs").writeFileSync(process.argv[1],randomBytes(32),{flag:"wx",mode:0o600})' ./data/media-server-secret.key
```

```dotenv
MEDIA_SERVER_KEY_FILE=/data/media-server-secret.key
```

The encrypted tokens live under `DATA_PATH/media-server-secrets`. A read-only
mount of your own file is optional; the default path needs no extra mount
because the data directory is already mounted.

## Account fallback

| Variable | Default | Meaning |
| --- | --- | --- |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | *(unset)* | Seeds the first administrator on an install that has never had an account, so a container can come up ready to use. They are not a way to sign in afterwards: once the account exists, its own password is the only one accepted. Further accounts are made in **Settings → Users**; see [Accounts](users.md). |
| `ADMIN_PASSWORD_RESET` | *(unset)* | Recovery for a forgotten password or a lost phone. With `ADMIN_USERNAME` naming the account, the next boot sets this as its password, turns its two-factor sign-in off, lifts a pending password change, signs its devices out and logs a warning naming it. The supplied Compose files do not pass either variable on; add both under `environment:`. A name that matches no account is logged as a warning; a value already applied is logged as such and does nothing. The value is recorded in the state, so the same one does nothing on later restarts and a variable left behind cannot silently reset the account on every container update. Clear it once you are back in: anyone who can read the configuration can read it. The password follows the same rules as one chosen in the app: at least 12 characters for an administrator, and not a common one. A value that breaks them changes nothing and is logged as an error naming the rule. |

This unattended operator reset remains available on desktop installations that
have no recovery key prepared. It is separate from the manual recovery form in
the desktop app's Settings window: that form requires the account's one-time
desktop recovery key and never falls back to `ADMIN_PASSWORD_RESET` when the key
is missing, invalid or already used. The key is created in the web interface
under **Settings → Account** while signed in; its digest is stored in
`state.json` and it is never included in a settings backup. An operator or
administrator password reset invalidates an outstanding key.

## Development only

`PLEX_DEV_PLEXTV_URL` and `PLEX_DEV_ALLOW_HTTP` are read once at start-up and
only when `NODE_ENV` is exactly `development`. The Docker image sets
`NODE_ENV=production`. An unset `NODE_ENV`, `production`, `test`, and every
other value ignore both variables completely. Do not set them on a shared
instance. When either one is active the server logs one warning: "Plex
development overrides are active; never use them in production".

| Variable | Default | Meaning |
| --- | --- | --- |
| `PLEX_DEV_PLEXTV_URL` | *(unset)* | Replaces both `https://plex.tv` and `https://clients.plex.tv` with this one origin. The paths stay the same. `http` and loopback are allowed for those plex.tv requests only. |
| `PLEX_DEV_ALLOW_HTTP` | *(unset)* | Set to `1` to accept an `http:` Plex server address and any host name. The address policy (`allowLan` / `allowLoopback`) still applies, as it does for Jellyfin. Resource lists then also keep `http` connections. |
