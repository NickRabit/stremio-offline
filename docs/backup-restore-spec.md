# Restoring a server backup from the app

An administrator picks one of the server's own backups in **Settings → Backup**, confirms it
with a password, and the server restarts into it. How to use it is in
[backup.md](backup.md#restoring); this is how it works and why.

## The course of a restore

While the server runs:

1. **Check.** The version, every file against the backup's list, the database
   (`PRAGMA quick_check` and its schema number) and `state.json`. The dialog opens only when
   this passes, and says what will happen to the accounts.
2. **Confirm.** The administrator's current password, and a two-factor code when the account
   has one. The restore then runs on its own; the page only watches.
3. **Safety copy.** An ordinary backup of the current data, marked `beforeRestore`.
4. **Staging.** The backup is copied to `DATA_PATH/.restore/incoming`, checked again and
   synced to the disk. The original stays where it is.
5. **Plan.** `DATA_PATH/.restore/plan.json` is written. Until this moment nothing has changed,
   and any failure ends with the staging folder deleted and a reason on the page.
6. **Restart.** The usual shutdown, then the process ends.

At the next start, before anything else opens a file in `DATA_PATH`:

7. The current files are renamed into `.restore/previous`.
8. The accounts of today are written into the staged `state.json` (see below).
9. The staged files are renamed into `DATA_PATH`.
10. The server loads. Once every store has loaded, `previous` is deleted and
    `.restore/result.json` says how it went.

Everything after step 4 is a rename within one disk, so a big database costs nothing extra and
there is no moment with half a file.

## What makes it safe to interrupt

`plan.json` holds a phase and the exact names to move. It is replaced atomically and synced
before each phase starts, and every phase can be run again from its beginning:

| Phase | What a start does |
| --- | --- |
| no plan | Deletes a leftover `incoming`; the current data was never touched |
| `ready` | Checks that the staged files are all there. If not, gives up and starts with the current data |
| `out` | Renames each listed file that is not in `previous` yet |
| `in` | Renames each listed file that is still in `incoming` |
| `started` | The restored data is in place, but no start has finished with it yet |
| `undo-out`, `undo-in` | The same two steps backwards |
| `done` | Deletes what is left |

A plan that cannot be read stops the start: guessing could put two servers' files together.

**A backup that will not start is taken back.** When the first start with the restored data
fails, the next one puts the previous data back and says so in Settings. A failure is a process
that ended by itself with an error; a crash or a power cut leaves no such trace, so those get
three attempts. A server that fails right before it starts to listen ends itself for the same
reason. A file that refuses to move is handled the same way, at once.

## Which files belong together

| | What happens |
| --- | --- |
| `application.sqlite` | Replaced. `-wal`, `-shm` and `-journal` always leave with the old one |
| `state.json`, other files at the top of `DATA_PATH`, `library/`, `avatars/` | Replaced. A file the backup does not have is not kept |
| `media-server-secrets/`, `tracker-secrets/` | Replaced, together with the state that names them |
| `media-server.key` | Replaced only when the backup has one. A key kept elsewhere (`MEDIA_SERVER_KEY_FILE`, the desktop apps) is never touched |
| `library-ops.json`, `library-rename-intents/`, `remote-moves.json` | **Kept as they are.** They describe files on the disk, and the disk does not go back |
| `library-scan.json`, `playback-handover.json`, `device-tickets.json` | Dropped. A scan can run again, and nobody is watching or saving to a phone any more |
| `images/`, `artwork/`, `remote-images/`, `mosaics/`, `title-extras/`, `client-logs/`, `migration-backup/`, `app.log`, `*.bak`, `*.damaged-*`, `backups/` | Left alone. The caches tidy themselves up at the start |

The dialog warns when the backup holds sign-ins to media servers or Trakt that the key in place
will not open.

A `DATA_PATH` in which one of the replaced items is a symbolic link or a mount of its own cannot
be swapped by renaming. The restore is refused and the manual way in `backup.md` remains.

## Versions, damage, room

- **Older version:** fine. The migrations run at the start, as after an update.
- **Newer version:** refused, by the version in the backup, the schema number inside the
  database and the one in `state.json`. Updating the server first is the way.
- **Damaged or incomplete:** refused before the dialog. Backups made from this version on list
  every file with its size and SHA-256. For older ones the check is that `state.json` reads and
  the database passes `quick_check`.
- **Room:** the disk with `DATA_PATH` needs twice the size of the backup, and the disk with the
  backups twice the size of the current data, which is what a backup asks for anyway. On one
  disk it is the sum. Checked first, and nothing is written when it does not fit.
- **`BACKUP_DIR` on another disk:** the staging copy is what makes the swap a rename there too.
  On one Btrfs volume the copy shares its blocks, so it writes almost nothing.

## Accounts and sign-ins

Going back in time must not let anybody back in. Signed-out devices, changed passwords and
removed accounts are all in the files being replaced. So:

- **An account that exists today stays exactly as it is:** name, password, two-factor, PIN, role,
  rights, addon link, calendar link and signed-in devices. Nobody has to sign in again. Its
  history, favourites and settings come from the backup.
- **An account deleted since the backup comes back switched off**, with its data. An
  administrator can turn it on.
- **An account made since the backup stays**, without its history, which the backup cannot know.
- A phone or a browser that no longer gets notifications does not get them again.
- `ADMIN_PASSWORD_RESET` that was already used is not used again.

All this needs the two servers to be the same one, which is so when they share an account. When
every account of the backup has been replaced since, it counts as another one, and the dialog
says why. A **backup of another server** -- the old disk died and this is a new installation -- brings its
accounts as they were, passwords included, and the account that ran the restore is gone. The
dialog names the administrators who will be able to sign in, and refuses a backup without one.

Who may open a library or use an addon is written with the library or the addon. For those that
exist in both, people with an account today keep the access they have today: what was taken away
stays away. One removed since comes back with the access it had. The rule that administrators
need two-factor sign-in is today's as well.

## What was going on

- **Playback** ends with the restart.
- **Downloads** come back as they were at the time of the backup, but paused. Some of them have
  finished since and some were removed on purpose; a person decides.
- **Library moves and copies:** a restore is refused while one is under way. One recorded in the
  backup is not carried out: its files have moved on. The record of today's changes stays.
  Files renamed or moved since the backup are matched again by the next scan.
- **What waited to be sent** to Trakt or as a notification at the time of the backup was sent
  long ago and is not sent again, and neither are marks for a media server. Episodes that came
  out before the restore are not announced again. Trakt and the media servers themselves do not go back. Trakt
  changes its keys often, so it may ask to be connected again.
- **No other backup** starts during a restore, and one already running does not delete the one
  being restored.

## Restarting

The server ends its own process with exit code 75.

- **Docker:** `restart: unless-stopped` in the Compose files brings the container back, as do
  `always` and `on-failure`. A container with no restart policy stays stopped.
- **Desktop app:** the server announces the restart to the app, which starts it again on the same
  port instead of reporting a crash, and once more when the first start fails.
- **Run by hand** (`npm start`): nothing brings it back. The terminal says to start it again.

The page asks until the server answers. After ninety seconds it says that the server has not come
back and to start it by hand; the restore finishes on its own then, and the page keeps asking.

Replacing the process with `process.execve` would not need a restart policy at all, but Node still
calls it experimental and Windows does not have it.

## Getting back

The safety copy is in the same list, marked **Before a restore**, and is restored like any other.
The newest two are kept, apart from the four ordinary backups, so a restore never pushes one of
those out and a second thought still has somewhere to go. It does not count as a backup for the
schedule either. It is taken a moment before the restart, so the last few seconds before it are
not in it.

## Who may do it

Administrators only, with their password; not in restricted mode.

| Route | |
| --- | --- |
| `POST /api/backups/:name/check` | Checks a backup and says what it would do to the accounts. After twenty seconds it answers 202 and the page asks again, because proxies cut long silent requests |
| `POST /api/backups/:name/restore` | Password and code; answers at once |
| `GET /api/backups` | Also the progress, the last failure and the result of the last restore |

Only the web has this. Android TV and Kodi have no server administration, so they are left out.

## Left for later

- Blocked addresses come from the backup, so a block made since has to be made again.
- An older image started in the middle of a swap does not know the plan. Finish the restore first.
