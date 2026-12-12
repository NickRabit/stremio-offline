# Watch history: watched state per film and episode

Status: built (slices 1 to 3, 0.7.235; the library's own details in 0.7.237). Written on 2026-12-10 against `main` at 0.7.230 and revised
the same day after a fresh-context review. It comes
before [Trakt and Simkl](trakt-simkl-spec.md), which reads and writes this
state. Roadmap row: [Trakt and Simkl](roadmap.md#trakt-and-simkl).

Related: [Home page](home-spec.md), [following](downloads.md),
[title detail](title-detail-spec.md), [Android TV](android-tv-spec.md),
[accounts and child accounts](users.md).

## Why

Today the app does not know which episodes an account has watched. It knows
roughly where the account is in a show: one marker per show, "finished up to
S2E5", and nothing about episodes watched out of order, skipped or watched
twice. The other apps the household uses keep more:

| App | What it keeps per account |
| --- | --- |
| Jellyfin, Emby | Per film and episode: played, play count, last played, position. Episodes are marked watched or unwatched one by one. |
| Plex | The same per item, plus a dated log of every view. |
| Stremio | Per series a watched flag for every episode, the play count and the position in the current episode. |
| Nuvio | Watched episodes one by one, synced through its account or Trakt. |
| Trakt | Every view with its date. |
| This app | One marker per show (newest 60), finished films (newest 2 000), unfinished positions (newest 60). Marking watched by hand only for Jellyfin, Emby and Plex items (`remoteMedia`). |

The owner decided on 2026-12-10 to build this first, so that the Trakt import
is exact and the household gets watched marks without Trakt too.

## Product contract

- **Watched marks.** Every episode in the full title detail and the episode
  picker shows whether it was watched, on the web, the desktop apps and
  Android TV. A film shows it in its detail.
- **Watched by playing.** A film or episode played past the finished
  threshold (`PROGRESS_DONE`, 94 %) becomes watched. One playback counts as
  one play, however many reports arrive after the threshold (see
  [Counting a play](#counting-a-play)).
- **Marked by hand.** *Mark watched* and *Mark unwatched* for a film, an
  episode, a whole season and "everything up to here", in the title detail and
  the episode menus, for catalogue titles and library files.
- **One unwatched action.** The existing *Mark as unwatched*
  (`detail.action.unwatched`, `library.markUnwatched`, the TV's `forgetKeys`
  action) today only forgets the position. It becomes the new action: it
  forgets the position **and** marks the title unwatched. No second action with
  a similar name (the owner's rule of one action per purpose). *Remove from
  Continue watching* on a Home card stays what it is and keeps every mark.
- **Rewatching counts.** Finishing a watched title again adds a play; it never
  removes the mark.
- **Nothing invented.** The migration never claims more than the app counts
  as seen today, and nothing after the migration infers episodes that were not
  played or marked.
- **No bound.** Watched state is not trimmed to the newest N.
- **Shuffle and tracking off.** A shuffled play, or any play while
  **Remember where you stopped** is off, records nothing, as today. Marking by
  hand still works with tracking off (it is a deliberate act, not tracking).
- **Clearing.** The existing clearing of the watch history
  (`DELETE /api/progress`) clears watched state, floors and markers together.
- **Children** get marks from their own playing and may mark by hand.
- **Media-server marks count.** A Jellyfin, Emby or Plex item marked watched
  in `remoteMedia` reads as watched wherever its catalogue identity is shown,
  as films already do today through `watchedFilmIds`.
- **Without SQLite** (the JSON-only fallback in `storage/storage-mode.ts`)
  watched marks and the actions are hidden; nothing degrades silently.

### Not in this step

A dated log of every view (Plex, Trakt), writing our marks back to Jellyfin,
Emby or Plex, statistics built on the history, and inferring older episodes
from a single marked one.

## Three things, kept apart

1. **Watched rows** — new: per account and per film or episode, watched or
   explicitly unwatched, plays, last played. The truth for every mark.
2. **The inferred floor** — new: per account and series, the episode up to
   which the account counted as having seen everything **at migration time**.
   Written once by the migration from the old marker, never moved afterwards
   except by clearing. It exists only so that the migration invents nothing and
   loses nothing.
3. **The pointer** — today's `watchedSeries` marker, unchanged in meaning:
   "where the account is in this show", read by Continue watching (Up next),
   the New episodes row, following (download ahead, the audio wait, retention)
   and "Because you watched". It keeps every behaviour it has today: a progress
   report deletes it, a finished episode overwrites it (even an earlier one),
   a special sets it to season 0, a show that runs out of episodes or a
   forgotten card deletes it, and only the newest 60 are kept. None of that
   touches watched rows or floors.

The pointer was the only memory of "seen" until now, which is why it cannot
also be the basis of the marks: it loses ground in six ways listed above.

### How marking by hand moves the pointer

Following deletes completed downloads at or before the pointer once
`afterWatchedDays` have passed since `pointer.updatedAt`
(`server/src/follows.ts`, retention). A careless pointer move deletes files.
Rules:

- *Mark watched* on one episode or one film never moves the pointer.
- *Mark watched* on a season or *everything up to here* moves the pointer
  forward to the end of the run of watched episodes that is contiguous from
  the current pointer (or from the first regular episode), computed from the
  episode list; never past a gap. Its `updatedAt` is now.
- *Mark unwatched* on an episode at or before the pointer moves the pointer
  back to the episode before it, across seasons, from the episode list
  (today's code only steps back within a season), or deletes it when there is
  none.
- Retention additionally skips any episode with an explicit unwatched row.

## Storage

Two new SQLite tables, outside `personal_rows`, because they are unbounded
and read per title rather than loaded whole into memory:

```
watched_items (
  user_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,     -- movie | episode
  title_id    TEXT NOT NULL,     -- canonical id, see Identity
  season      INTEGER NOT NULL,  -- 0 for a film
  episode     INTEGER NOT NULL,  -- 0 for a film
  played      INTEGER NOT NULL,  -- 1 watched, 0 explicitly unwatched
  plays       INTEGER NOT NULL,
  last_played TEXT,              -- absent on an explicit unwatched row
  origin      TEXT NOT NULL,     -- play | manual | import:<provider> | migration
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, title_id, season, episode)
) STRICT, WITHOUT ROWID

watched_floors (
  user_id  TEXT NOT NULL,
  title_id TEXT NOT NULL,
  season   INTEGER NOT NULL,
  episode  INTEGER NOT NULL,
  at       TEXT NOT NULL,
  PRIMARY KEY (user_id, title_id)
) STRICT, WITHOUT ROWID
```

Ids and paths may contain `:`, so the parts are columns, never a joined key.

### Identity

- A film known both as `tt…` and as `tmdb:N` would otherwise get two rows.
  Writes canonicalise to the IMDb id when the `tmdb_ids` / `external_ids`
  tables know the mapping; reads also check the alias.
- Add-on ids that are neither (`kitsu:…` and the like) are stored as they
  are; a later mapping does not merge them in this step.
- An unbound library episode uses the local series id (`local:<path>`, from
  `localSeriesId`). Those rows are re-keyed when the folder is bound to a
  catalogue title or moved inside the app or detected as moved by the file
  fingerprint, in the same write that moves the other path-based records.

### Writing in the store's chain

User-data mutators are synchronous over `UserData`. Watched state lives in the
optional `watched` and `watchedFloors` maps there, and `writePersisted` diffs
those maps alongside the personal maps. The watched diff becomes upserts and
deletes for `watched_items` and `watched_floors`, appended to the same
`database.batch` as the personal changes. When the batch fails, memory is
rolled back as for any write. The crash journal keeps those changes under
`watchedPending`, never inside `personalPending`, whose domains an older
version validates.

The finished transition is written at once, never through the deferred
`updateDataLater` path; only positions stay deferred. The `unchanged` check of
`POST /api/progress` includes the watched transition, so a report that changes
nothing still writes nothing.

### Counting a play

Every periodic report after 94 % counts as "finished" in today's code. A play
is counted only on the transition: when the row has no `last_played` within
the last three hours. Later reports of the same playback change nothing and
write nothing (the owner's rule of no needless NAS writes).

### A bounded summary in memory

Home filter rows, "Because you watched" and the film-series row read watched
films synchronously from memory today. The store keeps a per-account summary
in memory, loaded at start and updated with every write: the set of watched
film ids and, per series, the set of watched episodes and the floor. Per-title
reads (detail, episode picker) may read the table; Home never queries it per
card.

## Reading "is this watched"

One shared server function decides, and every client only renders its
answer:

1. an explicit row: `played = 1` is watched, `played = 0` is unwatched;
2. else a `remoteMedia` watched flag for the same catalogue identity (and
   season and episode);
3. else the series floor covers the episode (season 0 covered only by a
   season-0 floor, as `markerCovers` does today);
4. else unwatched.

The spoiler setting blurs an episode that is neither watched by this rule nor
started.

## Migration

- The tables come from an SQL migration in the worker. Filling them runs in
  `Store.load`, after `loadPersonalRows`, the journal replay and the claim of
  pre-accounts data, from the in-memory maps, once per account, guarded by a
  `meta` key per account.
- Every `watchedTitles` entry becomes a watched row (`plays = 1`,
  `last_played = finishedAt`, `origin = migration`).
- Every marker becomes a floor at its episode. No episode rows are written
  for it.
- A finished show whose marker was already deleted (the show ran out of
  episodes, or the card was forgotten) has no memory left to migrate; it
  starts without marks.
- The old maps stay and keep their present roles.
- **Rollback**: a new SQL migration raises `user_version`, and an older build
  refuses a newer database (`newer-schema`). Going back after this release
  needs the pre-upgrade `application.sqlite` from a backup, as for every
  schema bump; the release notes say so.

## API

- `GET /api/watched/title/:type/:id` — the account's answer for one title: a
  film's state, or for a series the state of every episode the reading rule
  decides plus the floor and pointer. A library detail names its title as
  `local:<wire path>` (the series folder, a folder inside it, a file, or a
  film's file or folder). The server resolves it: a path bound to a catalogue
  title of the requested type answers as that title; an unbound series
  answers under the series unit a play records under (`localSeriesId`); an
  unbound film has no history and answers `{ enabled: false }` (a mark is
  400). A path the account cannot see is 400.
- `POST /api/watched` — `{ type, id, scope, season?, episode?, watched, episodes? }`
  where `type` is `movie` or `series`, and `scope` is `title`, `episode`,
  `season` or `upTo`. A film accepts only `title`. `season` is required for
  `episode`, `season` and `upTo`; `episode` is also required for `episode` and
  `upTo`. For a `local:` series, `episodes` supplies the numbered list to
  expand, as up to 5,000 `{ season, episode }` entries; catalogue series read
  their list from cached metadata. The write is one transaction, and it
  refuses a season or range whose expanded list is empty and an episode that
  the list does not contain.
- *Mark as unwatched* in a title detail forgets the position and marks the
  title unwatched in one write: `DELETE /api/progress/:key?unwatched=1` on the
  web, and `POST /api/progress/forget` with `{ keys, unwatched: true }` on
  Android TV. Without the flag both only forget positions, which is what a
  Home card's *Remove from Continue watching* sends.
- Routes go into `USER_ALLOWED` in `server/src/roles.ts` and into the child
  allow-list.

## Account lifecycle

Rows in separate tables are not part of the personal diff, and the store keeps
rows of accounts `state.json` does not name. Deleting an account deletes its
`watched_items` and `watched_floors` in the same journaled write that deletes
the account.

## Consumers to switch in slice 2

`because.ts`, the filter rows' watched condition (`routes/home.ts`), the
film-series row (`routes/film-series.ts` through `watchedFilmIds`) and the
library browser's progress for unbound episodes (`routes/content.ts`, which
today shows `1/1` from marker coverage) read the shared rule. The pointer's
readers (Up next, New episodes, following) keep reading the pointer.

## Clients

- **Web and desktop**: a watched check per episode row in the full detail and
  the episode picker, a season state, the actions in the episode menu, the
  season menu and the title actions; a watched badge in film detail.
- **Android TV**: the same marks and the long-OK actions.
  `CatalogDetailScreen.kt` already reached the ART register limit
  (VerifyError), so the marks live in their own small composables, and the
  result is checked on an emulator at API 28 (the owner's Philips runs
  Android 9), API 31 and API 34, not only in Robolectric.
- Strings go into all ten web catalogues and the TV `strings.keys`.

## Acceptance tests

Each is written to fail before the change:

- Web Playwright: a finished play shows the check; *Mark watched* on an
  episode shows it; a season mark checks every episode.
- Removing a card from Continue watching keeps every check.
- Rewatching S1E1, finishing a special, or a show running out of episodes
  unchecks nothing.
- Fifty reports past 94 % count one play and write once.
- A follow with retention plus a hand-marked finale deletes no file; a
  season mark deletes only up to the contiguous end.
- *Mark unwatched* on S2E1 with the pointer at S2E5 moves the pointer to
  S1E-last, and retention keeps S2E1 to S2E5.
- A film known as `tt…` and as `tmdb:N` shows one mark.
- A shuffled play and a play with tracking off record nothing.
- TV D-pad: long OK on an episode, *Mark watched*, the check is visible and
  focus returns to the episode.

## Slice plan

1. **Storage and recording** — the tables, the store method and journal key,
   the migration, recording finished plays with play counting, clearing,
   account deletion, `GET /api/watched/title`, the in-memory summary. No
   visible change.
2. **Marks and actions on the web and desktop** — `POST /api/watched` with
   the pointer rules and the retention guard, the merged *Mark as unwatched*,
   the checks and menus, the spoiler rule, and the consumers above.
3. **Android TV** — marks and actions.
4. **Trakt** — continues with [Trakt and Simkl](trakt-simkl-spec.md).

## Decisions

Decided by the owner on 2026-12-10:

1. **The pointer and marking by hand**: a single marked episode never moves
   it; a season or "up to here" moves it to the contiguous end.
2. **Shows seen before this release** keep what the marker implied, through
   the floor.
3. **The existing *Mark as unwatched*** becomes the new unwatched action.
4. **Tracking off**: marking by hand is still allowed.
5. **Media-server marks** count in the shared reading.
6. **Rollback** after this release needs a database restore; accepted.
