# Watch history: watched state per film and episode

Status: proposed. Written on 2026-12-10 against `main` at 0.7.230. Nothing here
is built yet. It comes before [Trakt and Simkl](trakt-simkl-spec.md), which
reads and writes this state. Roadmap row:
[Trakt and Simkl](roadmap.md#trakt-and-simkl).

Related: [Home page](home-spec.md), [following](downloads.md),
[title detail](title-detail-spec.md), [Android TV](android-tv-spec.md),
[accounts and child accounts](users.md).

## Why

Today the app does not know which episodes an account has watched. It knows
where the account is in a show: one marker per show, "finished up to S2E5",
and nothing about episodes watched out of order, skipped or watched twice.
The other apps the household uses keep more:

| App | What it keeps per account |
| --- | --- |
| Jellyfin, Emby | Per film and episode: played, play count, last played, position. Episodes are marked watched or unwatched one by one. |
| Plex | The same per item, plus a dated log of every view. |
| Stremio | Per series a watched flag for every episode, the play count and the position in the current episode. |
| Nuvio | Watched episodes one by one, synced through its account or Trakt. |
| Trakt | Every view with its date. |
| This app | One marker per show (newest 60), finished films (newest 2 000), unfinished positions (newest 60). Marking watched by hand only for Jellyfin, Emby and Plex items. |

The owner decided on 2026-12-10 to build this first, so that the Trakt import
is exact and the household gets watched marks without Trakt too.

## Product contract

- **Watched marks.** Every episode in the full title detail and the episode
  picker shows whether it was watched, on the web, the desktop apps and
  Android TV. A film shows it in its detail and, optionally, on its tile.
- **Watched by playing.** Playing a film or episode past the existing
  finished threshold (94 %) marks it watched, adds one play and sets the last
  played time, exactly where the app decides "finished" today.
- **Marked by hand.** *Mark watched* and *Mark unwatched* for a film, an
  episode, a whole season and "everything up to here", in the title detail and
  in the card menus, for catalogue titles and library files alike.
- **Rewatching counts.** Finishing a watched title again adds a play; it never
  removes the mark.
- **Nothing invented.** Moving to this model never claims an episode was
  watched that the app had not recorded or inferred before (see
  [Migration](#migration)).
- **No bound.** Watched state is not trimmed to the newest N; it stays until
  the account clears it.
- **Clearing.** The existing clearing of the watch history
  (`DELETE /api/progress`) clears watched state too, as it clears markers and
  films today.
- **Children** get the same marks from their own playing and may mark by hand;
  it is their own state.

### Not in this step

A dated log of every view (Plex, Trakt), watched state shared with Jellyfin,
Emby or Plex items in both directions, and statistics built on the history.

## Two concepts, kept apart

1. **Watched state** — new: per account and per film or episode, is it
   watched, how many plays, when last played. This is the truth for every
   watched mark.
2. **Where the account is in a show** — today's `watchedSeries` marker, kept
   as it is: the latest finished episode, used by Continue watching ("Up
   next"), the New episodes row, following (download ahead of viewing, the
   audio wait, delete after watching) and "Because you watched". Forgetting a
   Continue watching card forgets this pointer, not the watched state.

Keeping the pointer means the six server places that read markers today
(`routes/home.ts`, `routes/follows.ts`, `routes/content.ts`,
`routes/personal.ts`, `because.ts`, the follow adapter in `index.ts`) need no
rewrite in the first slices. The pointer moves as today when an episode is
finished by playing; marking by hand moves it forward only when the marked
episode is later than the pointer, and *Mark unwatched* on the pointer's own
episode moves it back to the previous watched episode or removes it.

## Storage

A new SQLite table, not part of `personal_rows`, because it is unbounded and
read per title rather than loaded whole into memory:

```
watched_items (
  user_id     TEXT NOT NULL,
  key         TEXT NOT NULL,   -- movie:<imdb | tmdb:N>, series:<id>:<season>:<episode>
  played      INTEGER NOT NULL, -- 1 watched, 0 explicitly unwatched (see below)
  plays       INTEGER NOT NULL,
  last_played TEXT,             -- ISO time, absent for an explicit unwatched row
  origin      TEXT NOT NULL,    -- play | manual | import:<provider> | migration
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
) STRICT, WITHOUT ROWID
```

- Keys follow the existing progress keys, so a title has one identity across
  progress, watched state and markers. A library episode not bound to a
  catalogue title uses the local series id markers already use
  (`localSeriesId`), so library-only shows get marks too.
- Writes are row-level and skip unchanged rows (the owner's rule of no
  needless NAS writes). A playback report that changes nothing writes nothing.
- The primary key serves the per-title read as a key-prefix range
  (`series:<id>:`).
- Deleting an account deletes its rows. The rows are personal data: not in the
  settings backup, like progress today.

### Reading "is this episode watched"

An episode is watched when it has a row with `played = 1`, **or** it has no
row and lies at or before the show's marker. The second clause keeps every
episode the app counts as seen today looking seen, without writing rows for
episodes it never saw played. An explicit *Mark unwatched* on such an episode
writes a row with `played = 0`, which beats the marker.

## Migration

One migration in the SQLite worker, run once per account, idempotent:

- every `watchedTitles` entry becomes a row (`played = 1`, `plays = 1`,
  `last_played = finishedAt`, `origin = migration`);
- every `watchedSeries` marker becomes a row for its own episode only, with
  the marker's `updatedAt`.

Episodes before a marker get no rows; the reading rule above covers them. The
old maps stay in place (markers remain the pointer; `watchedTitles` stays the
input of "Because you watched" until slice 2 reads films from the new table),
so a rollback to an older version loses nothing.

## API

- `GET /api/watched/title/:type/:id` — the account's watched state for one
  title: for a film its row; for a series every row under it plus the marker,
  so the client applies the reading rule without a second call.
- `POST /api/watched` — `{ items: [{ type, id, season?, episode? }],
  watched: boolean }`, at most 500 items per call (a whole long series fits),
  written in one store transaction. Season and "up to here" are expanded by
  the client from the episode list it already shows.
- Library files are addressed through their bound title; an unbound library
  episode through its library path, resolved on the server like progress.
- All routes go into `USER_ALLOWED` in `server/src/roles.ts` and into the
  child allow-list (a child marks its own state).
- The existing playback route `POST /api/progress` writes the row inside the
  same `updateData` call that writes the marker today.

## Clients

- **Web and desktop**: a watched check on each episode row of the full detail
  and the episode picker, a season-level "all watched" state, the mark
  actions in the episode row menu, the season menu and the title actions; a
  watched badge on film detail. The spoiler setting keeps working: an episode
  counts as unwatched for blurring only when the reading rule says so.
- **Android TV**: the same marks in `CatalogDetailScreen` and the episode
  list, and the actions in the existing long-OK menus. A D-pad test fails
  first on the missing mark, then passes.
- Strings go into all ten web catalogues and the TV `strings.keys`.

## Slice plan

Each slice ships on its own and leaves the app consistent.

1. **Storage and recording** — the table, the migration, recording from
   `POST /api/progress`, clearing with the watch history, and
   `GET /api/watched/title`. No visible change except that nothing is lost.
2. **Marking by hand and the web marks** — `POST /api/watched`, the pointer
   rules above, the checks and menus on the web and desktop, "Because you
   watched" and the filter rows' watched condition reading the new table.
3. **Android TV marks** — the checks and the long-OK actions.
4. **Trakt** — continues with [Trakt and Simkl](trakt-simkl-spec.md), which
   imports into this table and sends from it.

## Risks

- **Two ideas of "seen"** while slices 1–3 land: the reading rule must be one
  shared function on the server and the clients only render its answer.
- **Pointer drift**: marking by hand must not push the pointer past an
  episode the account has not reached, or following would delete or skip
  downloads. The rule "forward only when later than the pointer" plus tests on
  the follow eligibility path cover it.
- **Large imports later**: Trakt can bring thousands of episode rows; the
  table and the per-title read are sized for that, the in-memory personal maps
  are not, which is why the table is separate.
