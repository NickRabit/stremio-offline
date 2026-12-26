# Install on a Synology NAS

The container can run as your own user, so shared-folder permissions do not have
to be rewritten. The steps work with or without SSH.

## Without SSH, through Container Manager

The NAS only needs two files, and nothing is built there — the image comes
ready from GHCR.

1. In **File Station**, create a folder for the project, for example
   `/volume1/docker/stremio-offline`.
2. Download [`compose.pull.yml`](../compose.pull.yml) from the repository and
   upload it into that folder **renamed to `docker-compose.yml`**. Container
   Manager looks for that name; under any other one it will not find the
   project. Keep it the only compose file there.

   Do not use `compose.yml` on the NAS. It builds the image locally, which is
   slow, and Container Manager's classic builder silently leaves the VAAPI
   drivers out.
3. In the same folder, create a `.env` file (Create → Text file) with at least
   this:

   ```dotenv
   DOWNLOAD_PATH=/volume1/video/downloads
   DATA_PATH=/volume1/docker/stremio-offline/data
   ALLOW_ADDON_HOSTS=192.168.1.205
   PUID=1000
   PGID=100
   ```

   The rest is optional and defaults sensibly — the full list with comments is
   in [`.env.example`](../.env.example) and
   [Configuration reference](configuration.md).
4. In **Container Manager → Project → Create**, pick that folder. The compose
   file is detected; the wizard offers to start the project right away.

   **Container Manager accepts only one compose file**, so the
   `compose.synology.yml` override is ignored there. The pull file already maps
   `/dev/dri`; for hardware acceleration add `VAAPI_DEVICE=/dev/dri/renderD128`
   and `RENDER_GID` to `.env` — see
   [Hardware acceleration](hardware-acceleration.md).
5. After the first start, open the container **Terminal** in Container Manager
   and see who owns the download folder:

   ```bash
   ls -nd /downloads
   ```

   The first two numbers are uid and gid. Write them into `.env` as `PUID` and
   `PGID` and restart the project. For this purpose the Container Manager
   terminal is a full substitute for SSH.
6. Open `http://NAS:8090`. A fresh install has no account and asks you to choose
   a name and password; until then the server serves nothing else. The first
   start also writes `media-server.key` into the data folder. Leave it there and
   back it up with that folder; it is what later unlocks a saved Jellyfin or
   Emby login. No separate folder or command is required.

To update later, use **Action → Build** on the project. With no `build:` section
in the file, that only pulls a newer image. Note that `:latest` is the last
*released* image, not the last commit; to pin a version, append a commit SHA to
the image name, for example `:a1b2c3d`. Browser tabs and the home-screen app that
are already open reload themselves at the next safe screen change after they
notice the update.

## One file, no `.env`

If you would rather not keep two files, Container Manager can run a single
compose file with the values written into it. In **Container Manager → Project
→ Create**, choose the project folder, pick **Create docker-compose.yml** and
paste this:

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

Create the data and download folders in File Station first. After the first
start, run `ls -nd /downloads` and `ls -n /dev/dri` in the container's
**Terminal**: the download folder's two numbers go into `PUID` and `PGID`, the
group of `renderD128` into `RENDER_GID`. Then **Action → Build** recreates the
container with them. Without an Intel GPU, remove the `devices` block and both
VAAPI lines; without a second disk, remove its volume line and `LIBRARY_ROOTS`.
Every setting left out keeps its default from the
[configuration reference](configuration.md). The same file is on the
[Docker Hub page](https://hub.docker.com/r/nickrabit/stremio-offline).

## With SSH

```bash
cd /volume1/docker
git clone https://github.com/NickRabit/stremio-offline.git
cd stremio-offline
cp .env.example .env
# set DOWNLOAD_PATH, ALLOW_ADDON_HOSTS, and PUID/PGID from:
stat -c '%u %g' /volume1/video/downloads
docker compose -f compose.pull.yml pull
docker compose -f compose.pull.yml up -d
```

`compose.pull.yml` already maps `/dev/dri`, so hardware acceleration needs only
`VAAPI_DEVICE` and `RENDER_GID` in `.env`, no override file. Update later with
the same two commands.

To build on the NAS instead — rarely worth it, and slow — use `compose.yml`
with the Synology override, which adds the device and the render group:

```bash
docker compose -f compose.yml -f compose.synology.yml up -d --build
```

## When writes fail

The server logs at start if it cannot write to `/downloads`. Three options,
gentlest first:

- **`PUID` and `PGID`** matching the real folder owner. Nothing is rewritten.
- **In File Station**, grant read and write on the folder and apply that to
  subfolders.
- **`FIX_PERMISSIONS=1`** in `.env`. On start, once, it chowns the whole
  download folder. On a large library that takes a while, so it is not the
  default.

## Access from outside

On the home network the steps above are enough.

**Do not publish the app directly to the internet.** Login exists, but over
plain HTTP the session cookie travels in the clear. Use DSM's reverse proxy with
an HTTPS certificate; once the server sees `X-Forwarded-Proto: https`, it marks
the cookie `Secure` itself. [Post-quantum readiness](post-quantum.md#checking)
shows how to check that the proxy uses a post-quantum key exchange.

The rule also offers **Enable HSTS**. It covers every service on the same name, so
read [Always HTTPS](configuration.md#always-https-hsts) before you tick it.

## Keeping the NAS responsive

Playing a large file can freeze Synology for minutes. Two causes, both fixable.

**Write burst.** During remux, FFmpeg runs faster than real time so seeking
stays snappy, and it dumps segments into `/data`. At the old 8× rate that was
over 300 MB in twenty seconds; a weaker NAS chokes pushing dirty pages to disk.
The default is therefore `FFMPEG_READRATE_REMUX=3` — seeking stays as fast,
because that is decided by the initial burst, but writes drop to a third. If
that is not enough, set it to `2`. Session segments are cleaned up when the
session ends; an idle session stops after five minutes.

**Saturated CPU.** Without acceleration, software transcode takes every core and
DSM stops responding. `compose.yml` has a commented `cpus` limit so you can
leave one core for the system. The lasting fix is QuickSync — see
[Hardware acceleration](hardware-acceleration.md). If the log says
`gpuScaling:false`, a slice of the scaling work stays on CPU; that is expected.

## A test instance beside the real one

A second instance can follow every release while the real one is updated once
a night, and start each new version on a fresh copy of the real instance's
data. [`deploy/synology/test-instance/`](../deploy/synology/test-instance/)
holds its compose file, an `.env.example` and `pre-deploy.sh`, which takes the
copy. No SSH is needed; the scheduled tasks run as root.

1. Create a project folder, for example `/volume2/docker/stremio-test`, and put
   the three files into it, `.env.example` renamed to `.env`. Check the paths:
   `SOURCE_DATA_PATH` is the real instance's data folder, and the two media
   folders are mounted read-only at the paths the real instance uses.
2. Run `sh pre-deploy.sh` from that folder once (Task Scheduler, as root), then
   create the project in Container Manager.
3. Keep it current with `auto-update.sh` from the
   [my-pleasure-addon](https://github.com/NickRabit/my-pleasure-addon/tree/main/deploy/synology)
   repository: the test project in `auto-update.conf` (every ten minutes), the
   real one in a second list run nightly with `--wait --conf`. That script calls
   `pre-deploy.sh` before each redeploy of the test project, and only then.

`pre-deploy.sh` reads the real database through SQLite's online backup and
copies the rest with `cp --reflink`, which on Btrfs shares the blocks instead of
writing them again. Caches, the log and the state of work in progress are left
out. A failure leaves the running test instance as it was.

The compose file sets `TEST_INSTANCE=1` (see the
[configuration reference](configuration.md)), so the copy does not repeat the
real instance's downloads, follow checks, Trakt sync or notifications. It still
holds every account, password hash and saved login of the real instance: if it
gets an address of its own, put an access gate in front of it.

## Where data lives

Beside downloaded films, the server keeps its own data: the accounts, addon list,
libraries, artwork, stats, and the download queue. That lives in `/data`, and
`DATA_PATH` points at it — by default a `data` folder next to `compose.yml`.

It is an ordinary folder, not a hidden Docker volume. Copy it to back it up;
delete it to return the server to a fresh install (you lose the accounts and
addons, downloaded files stay). On Synology, put it in a shared folder so it
shows up in File Station.

Older installs kept data in a named volume `stremio-offline-data`. Move it over
SSH with one command — `docker volume ls` shows the volume name:

```bash
docker run --rm -v stremio-offline_stremio-offline-data:/from -v /volume1/docker/stremio-offline/data:/to alpine sh -c 'cp -a /from/. /to/'
```

Without SSH it is simpler to start over: addons are re-added, and downloaded
files stay because they sit outside this folder.
