# Libraries

A **library** is one folder on disk the app reads: a root, a type and its own
scan. A fresh install has exactly one, the download directory, and it looks and
behaves the way it always has. Add more when your media does not all live in
that one tree — an archive on another disk, films and series kept apart, a
friend's folder mounted read-only.

Everything else in the app spans all of them: Continue watching, favorites,
search, the metadata scan and the queue.

## Connecting media you already have

There are two good ways to do it under Docker. Both are a few lines in `.env`.

| | A: look, don't touch | B: one shared folder |
| --- | --- | --- |
| Good for | A folder that Plex, Jellyfin or somebody else looks after | A library this app may organise |
| Existing files | Mounted read-only; the app cannot change, rename or delete them | The app can rename, move and delete them when you ask it to |
| Downloads | In a folder of their own | In the same tree as the library |
| Moving a download into the library | Not possible, the library is read-only | Instant, nothing is copied |

**A: look, don't touch**

```dotenv
DOWNLOAD_PATH=/volume1/downloads
EXTRA_LIBRARY_PATH=/volume1/video
EXTRA_LIBRARY_MODE=ro
LIBRARY_ROOTS=/downloads,/libraries/datacenter
```

Then add `/libraries/datacenter`, or a folder in it, under **Settings →
Libraries**. Posters and metadata go to `DATA_PATH`, never next to your files.

**B: one shared folder**

```dotenv
DOWNLOAD_PATH=/volume1/media
```

with, for example, `/volume1/media/films`, `/volume1/media/series` and
`/volume1/media/downloads` inside. In the app they are `/downloads/films` and so
on; add the ones you want as libraries and choose where each addon saves in its
rules.

A move is instant only inside **one mount**. Two mounts are two filesystems to the
container even when both folders are on the same disk, and the file is then copied
and the original deleted. On a Synology with Btrfs the same goes for two shared
folders, so keep everything for variant B inside one of them.

The user from `PUID`/`PGID` has to be able to read the library in A and to write to
it in B. After changing `.env`, run `docker compose up -d`; a restart alone doesn't
pick it up.

## Adding a library

**Settings → Libraries → Add library**, or the library tools menu in the
Library view. The picker walks the folders this install is allowed to read.

- **Granted roots.** Under Docker the operator grants them with `LIBRARY_ROOTS`
  (see [configuration.md](configuration.md)); a folder outside every grant is
  refused with *"outside every granted root"*, however it is typed. A root you
  grant from the picker itself can be revoked there again — the libraries under
  it are switched off, and nothing on disk is deleted.
- **New folder.** The picker names a folder that does not exist yet and the
  library brings it into being, inside the granted root, when you add it. A flow
  you cancel leaves nothing behind.
- **Name and type.** The type decides how the files inside are read as titles:

| Type | What it means |
| --- | --- |
| Movies | Every file or folder is one film, whatever its name suggests. |
| Series | Files are episodes; season and episode numbers come from the names. |
| Mixed | The app decides per folder, the way it does for the download directory. |

- **Estimate.** Before anything is written, the picker counts the titles and
  files the scan would look at, and how many of them are already identified.
  A huge folder stops counting early and says so.
- **Automatically look up metadata** is on by default. Turn it off for a library
  whose titles are not in your catalogues; scheduled scans then skip it. You can
  still run **Scan this library** or find metadata for one item manually.
- **Read NFO files** is off by default. Turn it on when Jellyfin, Emby or Kodi
  already looks after the folder, and the first scan uses what they identified;
  see [NFO files](library-metadata.md#nfo-files).
- **Scan metadata now** is a separate, one-time choice and is on by default:
  the new library is matched against your catalogues straight away. Untick it
  and the scan waits for an automatic run only when automatic lookup is enabled
  for that library; otherwise it waits for a manual scan.

Where a download lands is a property of the addon that offered the stream: each
stream addon sets a library and a subfolder for films and for series, and the
library switched to **Default for movies** or **Default for series** in its row
is what a rule that says *Default* means (see
[downloads.md](downloads.md#where-files-are-saved)). The queue resolves that
choice when a job starts, so a library that is switched off, read-only or on a
disk that has gone pauses the job rather than sending the file somewhere else.

## The library row

Each card in **Settings → Libraries** summarizes the name, type, root and
counts. **Edit library** opens the settings dialog. Changes to the name, type,
availability, defaults and presentation are staged until **Save changes**;
closing the dialog without saving discards them. Scan, folder-change and removal
are separate actions. The cards also let you reorder libraries.

The dialog contains these controls:

| Control | What it does |
| --- | --- |
| Type | Change it at any time. A `mixed` library that becomes typed is re-read at the next scan, and titles that no longer fit keep their match but are flagged. |
| Enabled | A switched-off library keeps its place, its metadata and its row. It is skipped by the scan, and it does not open. |
| Automatically look up metadata | Whether startup, periodic and filesystem-triggered scans search this library. Off skips automatic lookups and metadata refreshes; manual scans and item identification still work. The instance-wide automatic scan setting and `LIBRARY_AUTO_SCAN=0` also apply. |
| Read NFO files | Whether a scan uses the `.nfo` files Jellyfin, Emby or Kodi left beside the videos to identify titles. Off by default. They are only read, and artwork for a title that has one stays under `DATA_PATH`. See [NFO files](library-metadata.md#nfo-files). |
| Write NFO files | Whether a match you confirm is also kept in a small `.nfo` file beside the video, so a later installation can read it back. Off by default, and locked where the root cannot be written. Files of other programs are never changed. See [Keeping matches in NFO files](library-metadata.md#keeping-matches-in-nfo-files). |
| Default for movies / Default for series | Where that kind lands when a save rule says *Default*. One library holds each kind, so switching it on here takes it from whoever had it, and switching it off leaves the kind to the fallback: the first enabled library of that type, then the first `mixed` one. The switch is locked on a library the kind cannot land in, and a type change that narrows the library out of a kind gives that default up. |
| Write artwork next to the media | Where a poster or thumbnail we generate goes: beside the video, or under `DATA_PATH/artwork/<library id>/`. Off by default — a new library often points at a tree somebody else keeps, and a `poster.jpg` written into it cannot be taken back. Turn it on per library, for instance so a media server scanning the same folder finds the posters. Forced off and locked where the root cannot be written. A `poster.jpg` that is already in the folder is never touched or overwritten. A title with an NFO file keeps its artwork under `DATA_PATH` while **Read NFO files** is on. |
| Name | The name in the app. Nothing on disk moves. |
| Show a mosaic of covers | Uses up to five title covers for the library card. Off uses plain folder artwork. Individual titles or folders can also be kept out of the mosaic from their item menu or a bulk selection. |
| Show in Continue watching | Hides or shows this library in resume lists; stored playback positions are kept. |
| Show on Home | Keeps this library's titles off the Home page (Continue watching, Ready to play, Recently added, Tonight, To confirm and Favourites). Nothing is deleted, and the library itself is unchanged. |
| Show in Favourites | Starred titles from this library appear in the library Favourites shelf and on Home Favourites. Off hides them in both places and does not delete the stars. Browsing inside the library still shows them. |
| Scan this library | Matches this one library now instead of waiting for the automatic scan. |
| Change folder | Choose whether to point at another folder only or move the content along — see below. |
| Remove / Remove and forget | See *Removing a library*. |

The browse root follows a simple rule: with exactly one **configured** library
the Library view opens straight into it, and with two or more it lists them
first. A library that is switched off or whose disk is unplugged is still a
configured library, and still counts.

Sorting, the favourites-only filter and the grid/list layout are remembered per
library and per account, so one person's choice does not follow another's.

**Group film series** in the toolbar folds films of one TMDB series into a
single tile in movie and mixed libraries. Opening the tile shows the parts in
the current view, and **Whole series** opens the first part's detail. Leaving
the group through the breadcrumb returns to the grouped listing. That detail
also shows which films of the series are missing and offers to
[download them](downloads.md#missing-films-of-a-series).

Continue watching groups episodes into one tile per series. A catalogue series
that finishes an episode can offer **Next episode** with that episode
preselected; this uses the addon's available episode list, not a subscription
to future releases. Libraries and addons each have their own **Show in Continue
watching** switch. Hiding a source preserves its resume positions.

### Stored artwork galleries

A title's gallery button opens saved pictures with arrows and thumbnails.
Downloads retain catalogue galleries; identification can add TMDB pictures.
Galleries live under `DATA_PATH/artwork/<library id>/`, follow moves/copies and
are cleaned up with the title. They are never written beside media.

## Types, moves and the queue

Kinds are enforced where a mistake would be expensive. Moving a film into a
`series` library (or an episode into a `movie` one) is refused; a `mixed`
library takes anything. Moving or copying a title between libraries carries its
match, its episode rows and its thumbnails across, so nothing is identified
twice, and on one volume a move is an ordinary `rename` — instant, no matter how
large the file.

One item and a selection of five hundred take the same road: move, copy and
delete all run in the queue. The dialog is out of the way as soon as the job is
accepted, the strip under the toolbar shows its progress and its **Cancel**
stops it, and the guards that apply to a bulk operation apply to a single file
too — it waits for playback, for a download writing into the destination, and
for a disk that is away. Two operations cannot work on one path at the same
time: a job that is still running covers every item it was given, and the file
inside a folder it holds, so a second move, rename or delete of any of them is
refused rather than racing it.

A title can also be deleted from its own detail, by an account with **Manage
files** and only in a library that is not read-only. The app always asks first.
At a show, and at a film with more versions, the dialog lets you choose one file
or the whole folder, with the file on the screen picked beforehand. The detail
stays open until the queue has deleted the file. Then a film returns to the
listing, and a show opens the next episode of the season.

Before a queued move or copy starts, it records the source object's filesystem
identity. For a folder this includes the identities, names, sizes and modification
times of its descendants. The check reads filesystem metadata without hashing
video contents. A copy also records the completed staging object's identity before
publishing it. On restart, the server checks the source and destination against
the saved operation before it updates matches, favourites, progress or artwork.

Some volumes hand out new inode numbers for an object that has not changed:
Docker Desktop's bind mounts (virtiofs) and FUSE mounts such as sshfs or rclone.
On Linux, the server leaves the inode number out of the identity on those
volumes and relies on the birth time instead, which a replaced file or folder
does not keep, plus a digest of the first and last 64 KiB of each file, so a
different file of the same size written back with the old dates is still told
apart. Other volumes, including the NAS's own disks and macOS, keep the
inode number in the identity. An operation interrupted on such a volume before
this change cannot be verified and stays pending.

If recovery reports a conflict, the batch stops at that item. This can happen
when a file was replaced, the NAS cannot supply a stable identity, or an older
server wrote the interrupted operation. Check both locations and the operation
results before deciding which items still need moving. Keep both versions if
their origin is uncertain. A zero-byte file or an empty folder can belong to
another application. Items completed earlier in the batch stay where they landed.

### Renaming an item

Before renaming a file or folder, the server saves both names, the filesystem
identity and a list of its subtitles and cached pictures under
`DATA_DIR/library-rename-intents/`. Startup replays unfinished renames before
scanning the library. Each account keeps its favourites and resume positions.
A subtitle whose new name is already occupied stays under its original name.

A conflicting picture or a replaced video leaves the rename pending. The server
log identifies the operation and both paths. Keep the journal and both versions
while inspecting the files. If a share was unavailable, restore it and restart
the server to retry recovery. A NAS that cannot supply a stable identity may
refuse a rename before any files move.

### Renaming by pattern

In the Library view, **Select items → Rename by pattern…** renames many titles
at once. There is one pattern for films and one for series episodes, built from
four fields only: `{title}`, `{year}`, `{season}` and `{episode}`. A number after
a colon pads with zeros, so `{episode:2}` writes `07`. The defaults are
`{title} ({year})` and `{title} - S{season:2}E{episode:2}`. A file keeps its
extension.

The values come from the identification alone. What is renamed is the title's
own item: a film's folder, or its file when the film sits beside others, and
every episode file of a series. Subtitles beside a video are renamed with it.

The preview lists every old and new name. A row is left alone, with its reason,
when the title is not identified or lacks a field the pattern uses, when the name
cannot be used on disk, when the item is busy, when the name already exists, when
two selected items would get the same name, or when the name belongs to another
selected item (a swap or a chain; rename those one at a time). Nothing is ever
overwritten. Only the rows that passed are queued, each is checked again right
before it is renamed, and each goes through the same journaled rename as a single
one, so an interruption is finished at the next start.

## Files moved outside the app

The next maintenance walk, normally within six hours, recognizes a file renamed or
moved by hand. It carries the manual match, favourites, resume positions,
thumbnails and first-seen date to the new path, including moves between libraries.
A completely moved folder carries its folder match and folder artwork once instead
of carrying every file separately.

A new path matches a vanished file only when their sizes are equal and their
modification times or stored content hashes are equal. The match must be unique in
both directions. Ambiguous matches, and files still being written in the last ten
minutes or named with a `.part` suffix, are left alone. Fingerprints and content
hashes use SQLite; when the database is unavailable this feature is off.

## When a root is away or read-only

A pulled disk, an unmounted share and a revoked grant are ordinary states, not
errors:

- The row says **not reachable** and stays where it is. The library is skipped
  by the scan, by the thumbnail sweep and by bulk operations. Its metadata file
  and thumbnails stay in `DATA_PATH`, and the media is untouched. A download
  bound for it — an addon's save rule names it — waits in the queue and says so,
  rather than landing in another library where nobody expects it. Plug the disk
  back in and everything is there again, the download included.
- A root that cannot be written (a read-only mount, a wrong `PUID`) is flagged
  **read-only**. Nothing is written into it: posters and thumbnails go to
  `DATA_PATH/artwork/<library id>/` instead, and the artwork switch is locked
  off. Moves and copies into it are refused.

Nothing is ever destroyed because something is absent. Only an explicit
**Remove and forget** drops remembered data.

## Removing a library

The last configured library cannot be removed; change its folder instead.
With several libraries, the dialog offers two removal actions.

Both actions leave every file on disk alone; the app never deletes media as a
side effect of a library edit.

- **Remove** takes the library out of the app and leaves its stored metadata and
  thumbnails in `DATA_PATH`. The folder keeps its identity for a month: add the
  same folder again — the same path, however it is mounted — and it is the same
  library, with its match history, its thumbnails, its favorites and its resume
  positions exactly where they were. Twenty removed folders are remembered at
  once; add *and* remove more than that and the oldest note is forgotten.
- **Remove and forget** also drops that stored metadata, the thumbnails under
  `DATA_PATH/artwork/<library id>/`, and the favorites and resume rows that
  pointed into it. The media itself still stays.

To take a disk out of service without losing anything, *disable* the library
instead: the row stays, the counts stay, and re-enabling it restores it exactly.

A download that was already queued for a library you remove waits for it rather
than landing somewhere else — the same rule as a disk that is unplugged. Add the
folder back and the job continues into it. If the library never comes back, the
job takes the default for its kind after half an hour and the log says so.

## Splitting the download directory

The common case: `/downloads` has grown into a mixture of films and series, and
you want them as two libraries — `/downloads/Films` and `/downloads/Series` —
without moving anything and without losing a single match.

### Guided split

**Settings → Libraries → Split…** on a mixed library walks through the steps
below in three steps; the same card is offered above the list while a mixed
library holds both films and series and has no library inside it yet.

1. **New libraries.** For films and for series, pick a library that already
   sits inside the root or a new folder. An existing folder full of titles is
   not turned into a library where it stands: its titles move into the new one,
   because only a move carries their identification, favourites and progress. New
   film and series downloads can be pointed at the new libraries in the same
   step (the *Default for movies/series* switches); an addon whose storage rule
   names a library of its own keeps it. Libraries the wizard creates are
   granted to the same accounts as the original, and read NFO files if it does.
2. **What goes where.** Identified titles go to their kind. A folder whose
   files carry episode numbers is guessed to be a series and marked as a guess.
   Anything else unidentified stays in the original library unless you choose a
   destination. A title that is being downloaded, or that another library
   operation holds, is left alone and can be moved later.
3. **Summary**, then the moves run through the operations queue like any
   **Move**: identification, artwork, favourites and progress travel with each
   item, and on one volume a move is a `rename`. The original library stays;
   remove it yourself once it is empty.

A failed item is listed with its reason. Nothing is rolled back: open the split
again and it continues from the libraries and moves that are already done. The
moves keep running on the server if the dialog is closed.

### Split from inside by hand

A library may sit inside another library's root; the parent stops counting what
the child owns.

1. **Settings → Libraries → Add library**, browse into `downloads` (or
   `DOWNLOAD_PATH`), and use **New folder** to make `Films`. Name it, set the
   type to *Movies*, and add it.
2. Do the same for `Series`, with the type *Series*.
3. Open the parent library in the Library view, turn on **Select items** (or use
   a single title's menu), pick what belongs to the new library, press
   **Move**, choose the new library in the destination dialog and confirm.

There is no downtime, each move carries the metadata with it, and on a single
volume every move is a `rename` — the file never changes place on disk. Nothing
is ever copied twice, and the parent's own listing shrinks as it should.

### Re-root

**Change folder** offers two choices:

- **Only point at the new folder** (default): move no media; use after relocating
  the tree yourself. Relative metadata and resume paths keep working when the
  folder layout stays the same.
- **Move the content along**: queue the transfer, then switch the root after
  every item arrives. Progress and cancellation appear in the operation strip.

A content move refuses nested libraries, overlapping source/destination paths,
colliding names and an empty source. Failure or cancellation keeps the old root,
but does not roll back files already moved; check both folders before retrying.

If another library takes the new folder while the content is moving, the root is
not switched: two libraries never share a folder. The job ends as failed, the
library dialog says which folder now holds the content, and the switch is tried
again on the next start. Free the folder, then use **Change folder → Only point
at the new folder** to finish it by hand.

For manual relocation, stop the server, move the whole tree, restart and choose
**Only point at the new folder**.

## Where the state lives

Library configuration stays in JSON; matches and episode metadata use the
shared SQLite database:

| Path | Holds |
| --- | --- |
| `DATA_PATH/state.json` | The library records and the grants made from the picker. |
| `DATA_PATH/application.sqlite` | Library matches and suggestions keyed relative to each root, shared episode metadata and cached file facts, alongside other server data. |
| `DATA_PATH/artwork/<library id>/` | The thumbnails the server generated for that library. |
| `DATA_PATH/library-scan.json`, `library-ops.json` | An interrupted scan or bulk job, so it resumes instead of restarting. |

Before SQLite migration, matches lived in `library/<library id>.json` and
`library/episodes.json`; the one-time import moves them to `migration-backup/`.
They remain authoritative only when a first start falls back to JSON without
a database.

Back up `DATA_PATH` with the server stopped and you have the accounts, addons,
libraries and what they remember. The media is a separate question. What to copy, what to leave
out and how to restore is in [Backing up and restoring](backup.md).

With more than one account, a library is also something an administrator grants:
it is visible only to the accounts ticked for it, and one that was not granted
answers exactly as one that does not exist. See [Accounts](users.md).

## Related

- [configuration.md](configuration.md) — `LIBRARY_ROOTS`, `ARTWORK_CACHE_MB`,
  `LIBRARY_META_TTL_DAYS`.
- [library-metadata.md](library-metadata.md) — how folders become titles.
- [users.md](users.md) — accounts and which libraries each of them sees.
