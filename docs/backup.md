# Backing up and restoring

The server backs itself up once a week, without stopping. What you still have to do
is get those copies onto another disk, because a backup on the disk that just died
is no use.

There is also a settings export, which is something else:

| | Server backup | Settings export |
| --- | --- | --- |
| Where | **Settings → Backup → Server backup** | **Settings → Backup → Export settings** |
| Holds | Accounts, settings, watch history, library matches, lists, followed series and the download queue | App settings, addons and their order, save rules, source selection rules, library names and folders, media servers without their sign-ins, the administrator's own preferences |
| Accounts, favourites, resume positions | Yes | No |
| Match history, followed series, queue | Yes | No |
| Films and pictures | No, back your library folders up separately | No |
| Good for | Getting this server back after a disk failure | Moving the settings to a new server, or showing them to somebody |

A server backup has secrets in it: addon URLs with your keys, the Real-Debrid token,
the TMDB and MDBList keys, password hashes, and usually the key to your media server
sign-ins. Look after it like a password. The export can be locked with a password or
made without secrets; see
[Backing up the configuration](downloads.md#backing-up-the-configuration).

## Server backups

**Settings → Backup → Server backup** lets you choose **Every week** (the default),
**Every day** or **Never**, shows the last backup, and has a **Back up now** button.
If the last one failed, it says so there and the log has the reason. Administrators who
have [notifications](notifications.md) set up also get a message when a scheduled backup
fails: one message, not one for every new attempt, until a backup succeeds again. If it
keeps failing, a reminder comes after about a month.

Each backup is a folder named after the date and time, such as
`2026-12-23_030000`, in `DATA_PATH/backups`. The newest four are kept, and next to them
two copies taken before a [restore](#restoring) and one
[added from a file](#a-backup-as-a-file). A backup is about as big as your
`application.sqlite` plus a few small files, usually tens of megabytes. If there isn't room for at least two such copies, the backup is refused
rather than filling the disk.

While the server runs, the database is copied with SQLite's own backup, so the copy
is complete even if somebody is watching or downloading at that moment. Then it is
checked. A backup that didn't finish never appears in the list.

Not included: films, pictures the server can get or make again, the log, and
`migration-backup/`. If you set `MEDIA_SERVER_KEY_FILE`, the key stays where you put
it and you have to back it up yourself. The desktop apps keep theirs outside the
data folder too, in a file named `media-server.key` right next to it. Without it the saved sign-ins to media
servers and Trakt can't be read, and you would sign in again.

### Getting them off the machine

On a Synology, add `docker/stremio-offline/data/backups` to a Hyper Backup task.
You don't have to stop anything. Elsewhere, point your backup tool or `rsync` at the
same folder:

```sh
rsync -a --exclude '.partial-*' --exclude '.upload-*' data/backups/ user@other-machine:/backup/stremio-offline/
```

A folder starting with `.partial-` or `.upload-` is a backup that is just being made or
uploaded. If one ends up in your copy, ignore it.

Or let the server write them straight to another disk:

1. Create the folder, for example `/volume2/stremio-offline-backups`. The user from
   `PUID`/`PGID` has to be able to write to it. Every server needs its own.
2. In your Compose file uncomment the line with `/backups` under `volumes:`

   ```yaml
   - "${BACKUP_PATH:-/volume2/stremio-offline-backups}:/backups"
   ```

3. Add this to `.env`:

   ```dotenv
   BACKUP_DIR=/backups
   BACKUP_PATH=/volume2/stremio-offline-backups
   ```

4. Run `docker compose up -d`, then press **Back up now** and look into the folder.
   Without the volume line the backups would stay inside the container and disappear
   with it.

## What lives in `DATA_PATH`

| Path | Holds | Back it up? |
| --- | --- | --- |
| `application.sqlite` (with `-wal`/`-shm`) | The image link registry, hourly picture and provider-call counts, activity history, traffic events, library match history and episode metadata, library file facts, `file_fingerprints`, artwork recency, first-seen library file dates, external id links, film series membership, lists with their titles and shares, followed series and automatic-download decisions, the download queue and history, TMDB id mappings, and each account's favourites, resume positions, watchlist, watched-series markers and remote-media state | **Yes** — never by copying the live file; use a server backup or stop the server first |
| `state.json` | Accounts, grants, libraries, settings, addons, and each account's preferences, addon order, browse and search history, and follow defaults. When `application.sqlite` exists, the hot personal collections live in the database instead | **Yes** — cannot be rebuilt |
| `media-server.key` | Key that decrypts saved Jellyfin, Emby, Plex and Trakt sign-ins. Present only when the server created it; a deployment that sets `MEDIA_SERVER_KEY_FILE` keeps the key at that path instead | **Yes** — without it those logins cannot be read |
| `media-server-secrets/`, `tracker-secrets/` | Encrypted sign-ins to media servers and to Trakt | **Yes** — together with the key and `state.json` |
| `library/<library id>.json`, `library/episodes.json`, `follows.json`, `downloads.json` | Library match history and episode metadata, followed series and automatic-download decisions, and the download queue and history, from before the move to `application.sqlite`. Once their one-time import has run they are moved to `migration-backup/` | **Yes** while there is no `application.sqlite`: a first start that could not open SQLite keeps running on these files, and they are then the only copy. **No** once they have been moved to `migration-backup/` — the current data is in `application.sqlite` |
| `library-ops.json` | Queued and recent library operations, and the record of a move in progress | Yes |
| `library-scan.json` | Progress of an interrupted library scan | Optional — a scan can run again |
| `artwork/index.json`, `library-seen.json`, `external-ids.json` | Old indexes for artwork recency, first-seen dates and cached catalogue identifier links; only present while there is no `application.sqlite`, or until their one-time import moves them to `migration-backup/` | **Yes** while there is no `application.sqlite`; no once they have moved. First-seen dates cannot be rebuilt exactly, while artwork recency and external ids can be lost |
| `library/file-facts.json`, `tmdb-ids.json` | Old cache files; only present until their one-time import moves them to `migration-backup/` | No — both caches now live in `application.sqlite` and are safe to lose |
| `title-extras/` | Cached cast, similar titles and ratings of opened titles | **No** — refetched on demand |
| `artwork/` | Thumbnails the server generated from the media | Optional — regenerated, which takes ffmpeg time |
| `images/*.jpg`, `images/*.png`, and other image files | Cached posters and backgrounds from the catalogues | Optional — the links are in `application.sqlite`; the bytes are refetched on demand |
| `migration-backup/` | The pre-migration `state-*.json`, `images/index.json`, `image-stats.json`, `provider-stats.json`, `stats.json`, `activity.json`, `follows.json`, `downloads.json`, `artwork/index.json`, `library-seen.json`, `external-ids.json` and library metadata files | Optional — safe to delete once the migration is satisfactory |
| `remote-images/` | Cached Jellyfin and Emby posters | **No** — refetched on demand |
| `app.log` | The log | No |
| `.restore/` | Working files of a [restore](#restoring), and a note of how the last one went | No |
| `backups/` | The server's own backups | **Yes** — this is the folder to copy elsewhere |
| `*.damaged-*` | A state file that could not be read at start, kept aside | Keep until you have looked at it |
| `state.json.v1.bak` and other `*.bak` | Copies taken before a migration | Keep while a rollback is possible |

The media folders behind your libraries and the download directory are not in
`DATA_PATH`. `state.json` stores each library's root as a path, so restore the
media to the same paths, or point the libraries at their new folders afterwards
([Libraries → Re-root](libraries.md#re-root)).

## Copying the whole folder instead

If you also want the pictures and caches, or your version is older than 0.8.8, copy
all of `DATA_PATH` with the server stopped. Don't copy it while the server runs: one
file could be from before a change and another from after it.

```sh
docker compose stop
cp -a data /backup/stremio-offline-data-$(date +%Y%m%d)
docker compose start
```

On a Synology the same thing can run by itself. In **Control Panel → Task
Scheduler** create a scheduled task with a user-defined script, run it as `root`,
and change the two paths:

```sh
#!/bin/sh
DATA=/volume1/docker/stremio-offline/data
TARGET=/volume2/backup/stremio-offline

set -e
[ -f "$DATA/state.json" ] || { echo "No server data in $DATA"; exit 1; }
[ -d "$TARGET" ] || { echo "$TARGET does not exist"; exit 1; }
NEW="$TARGET/$(date +%Y-%m-%d_%H%M%S)"

trap 'docker start stremio-offline' EXIT
docker stop --time 60 stremio-offline
rsync -a --exclude backups/ "$DATA/" "$NEW.unfinished/"
mv "$NEW.unfinished" "$NEW"
```

Create the target folder first. Every run makes a new dated copy and never touches the
older ones, so delete those you no longer need. The server starts again even when the
copy fails. Give it the few seconds it takes to stop, because that is when it writes
down what it still has in memory. Put `TARGET` on another disk, or let Hyper Backup
pick it up from there.

### What is in the database

The picture and provider-call statistics, traffic events, activity history,
library file facts, TMDB id mappings, film series membership, artwork recency,
first-seen library file dates, external id links and each account's hot
personal collections live in `application.sqlite`. The first personal-data
import leaves a copy of the
state file, with every personal collection still in it, in
`migration-backup/state-*.json`. For an install from before accounts it is the
file after its account was created, so putting it back keeps the account id the
rows belong to. The file facts
and TMDB id mappings are caches and safe to lose, as are film series memberships,
which the backfill rebuilds. Copy `application.sqlite` and
its `-wal` or `-shm` files whenever they are present, together with the rest of
`DATA_PATH`, while the server is stopped. The image files under `images/` remain
optional to back up and can be left out to keep the backup small.

If `application.sqlite` exists but cannot be opened, the server refuses to start
instead of falling back to JSON. Do not delete it to work around that failure:
migrations may already have moved authoritative data into the database. Restore
the whole data folder from a backup, including `application.sqlite` and its
`-wal` and `-shm` files when present.

## A backup as a file

Without another disk in the server, keep a copy on your computer. In **Settings → Backup →
Server backup** press the arrow next to a backup, type the password to your account, and choose a password for
the file. The browser then saves the whole backup as one file ending in `.sobackup`.

Write that password down. Without it nobody can open the file, and neither can the server that
made it. If you set `MEDIA_SERVER_KEY_FILE`, or you use a desktop app, the key to your media
server sign-ins isn't in the backup and so not in the file either.

To go back, press **Add from a file** on the same page, on this server or a new one, and type the
file's password. The backup appears in the list marked **from a file**, and you
[restore](#restoring) it like any other. One such backup is kept; the next one takes its place.

If the page says that something on the way doesn't let such a big file through, it is usually the
proxy in front of the server. Open the app at the server's local address, or raise the limit; in
nginx it is `client_max_body_size`.

How the file is made is in [its specification](backup-file-spec.md).

## Restoring

**Settings → Backup → Server backup** lists the backups. Press **Restore** next to one. The
server first reads the whole backup to see that nothing is missing or damaged, and tells you
what will happen. Then you type your password, and the code if you sign in with one.

The server saves today's data as another backup, restarts, and is back with the old data in
a few seconds, or a few minutes when the database is big or the disk slow. You can leave the
page open; it says when it is done.

What comes back and what doesn't:

- History, favourites, lists, followed series, libraries, addons and settings are those from
  the backup.
- **Accounts stay as they are today:** passwords, rights, who may open which library, and
  signed-in phones and televisions. Nobody has to sign in again. An account you have deleted
  since comes back switched off, and one you have added stays, only without its history. A
  library or an addon you have removed since comes back open to the people it was open to.
- A phone or browser where notifications were turned on after the backup has to turn them on
  again.
- Films and other files on the disk don't move. If you have renamed or moved some since the
  backup, run a library scan afterwards.
- Downloads come back paused, because some of them have finished since. Resume or remove them
  yourself.
- Trakt changes its keys as it goes, so you may have to connect it again.

**Changed your mind?** The data from just before the restore is in the same list, marked
**before a restore**. Restore that one. The last two of these are kept.

**If the server can't start with the backup**, the next start puts today's data back and the
backup page says so. Docker and the desktop app start the server again by themselves. If you
run it with `npm start`, or your container has no `restart:` policy, start it again by hand and
the restore finishes.

A restore is refused when the backup is damaged, when it comes from a newer version than the
one you run, when there isn't room for two copies, and while files are being moved or copied
in a library. A backup from another server, say after you have replaced the disk and
installed again, can be restored too: [add it from a file](#a-backup-as-a-file), or copy its
folder into the backup folder, and it shows up in the list. Its accounts and passwords then
replace the ones you have now.

How it works inside is in [the specification](backup-restore-spec.md).

### When a restore gets stuck

If the server doesn't start and the log says that `.restore/plan.json` cannot be read, it
doesn't know which files it has already swapped, so it leaves them alone. The data from before
the restore is complete in the newest folder in `backups`. Restore that one by hand, as below.

### By hand

You need this when the server doesn't start at all, or when a folder inside `data` is a link
or a mount of its own. From a server backup:

1. Stop the server.
2. Rename the current data folder, for example to `data-old`, and keep it until you
   know the restored server works. Create an empty `data` folder in its place.
3. Copy everything **from inside** the backup folder (`2026-12-23_030000/`) into
   `data`. Don't copy it over the old folder: a leftover `application.sqlite-wal`
   belongs to the old database and would damage the restored one.
4. If you keep the key elsewhere, or you are restoring a desktop app, put
   `media-server.key` back where it was.
5. Put the media back at the same paths, if you lost it too.
6. Start the server. Posters and thumbnails come back by themselves.

The same in a terminal, in the folder with your Compose file. `BACKUP` is wherever the
backup is now:

```sh
BACKUP=./data-old/backups/2026-12-23_030000

docker compose stop &&
mv data data-old &&
mkdir data &&
sudo cp -a "$BACKUP/." data/ &&
sudo test -f data/state.json &&
docker compose start
```

If any step fails, the rest doesn't run and the server stays stopped. If there already
is a `data-old`, move it away first. The container gives the files back to
`PUID`/`PGID` when it starts.

From a copy of the whole folder, put the copy in place of `data` while the server is
stopped.

A move or copy that was running when the backup was taken is finished from its
record, an interrupted scan resumes, and queued downloads continue from their `.part`
files if those survived.

A backup restored onto a newer version is migrated on start. Restoring a backup
onto an *older* version than the one that wrote it is not supported; see
[Rolling the image back](troubleshooting.md#rolling-the-image-back).

If a state file turns out to be damaged after a restore, see
[When a state file is damaged](troubleshooting.md#when-a-state-file-is-damaged).
