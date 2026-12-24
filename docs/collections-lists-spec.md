# Film series, lists and smarter Home rows

Status: implemented (steps 1–4, 0.7.187–0.7.191). Item 1 of the [roadmap](roadmap.md#direction-and-delivery-order).
The owner settled the decisions below on 2026-12-04, after an analysis that
compared Plex, Jellyfin, Emby, Stremio and Nuvio.

## Goal

Three things that the roadmap row called "Collections, lists and smarter Home
rows", delivered as four separate steps in this order:

1. **Film series.** A film that belongs to a TMDB collection shows the whole
   series in its detail, with what this account can play and what it has
   watched. Later in the same step, a library view can fold the films of one
   series into a single tile.
2. **Lists.** An adult account makes named lists of titles, shares one with
   chosen adult accounts as read-only, and pins lists to Home. An
   administrator can give a child account one list as a fourth Home row.
3. **Because you watched.** One Home row built from the TMDB recommendations
   for something the account finished recently.
4. **Rows from a filter.** A Home row defined by library, genre, watched state,
   length, year and sort. It needs genres and runtime stored with the library
   records first.

Each step is its own pull request. Step 4 gets a short specification of its own
before it starts; this document fixes only its shape.

## How the others do it

| App | Film series | Hand-made lists | Sharing | On Home | Dynamic |
| --- | --- | --- | --- | --- | --- |
| Plex | Automatic from metadata, plus smart collections | Lists (March 2026) beside the Watchlist, collections and playlists, which did not change | Friends, by link; managed users cannot see lists | A collection can be pinned to Home, also for shared users | Smart collections from a filter |
| Jellyfin | The TMDb Box Sets plugin builds them in a scheduled task, with a minimum number of films | Manual collections and playlists | Whoever can see the library | Through plugins | No |
| Emby | Collections; 4.10 shows the missing items | Collections and playlists | By library | Per-user Home sections | Dynamic sections (4.10) |
| Stremio | No | Library only; lists through addons | No | Addon catalogues on the Board | Through addons |
| Nuvio | No | Watchlist, manual, external, dynamic and liked lists through MDBList | Through MDBList | Lists as rows, chosen in settings | MDBList dynamic lists |

What this means here: nobody mixes hand-made lists with automatic series, and
Favourites stay a separate thing everywhere. Jellyfin users complain about
"series" of a single film and about deleted automatic collections coming back
on the next run, so a library tile needs at least two distinct films, and
nothing about a series is stored as something a person could delete.

## What exists today

| Piece | Where | What matters here |
| --- | --- | --- |
| Star | `routes/personal.ts` `POST /api/watchlist`, `POST /api/library/favorite`; `favorite-identity.ts` | Catalogue titles are starred by `type:id`; library paths are folded to the title they are bound to. Favourites are all of these together. |
| Home rows | `server/src/home.ts` `HomeLayout`, `HOME_BUILTIN_ROWS`, `homeCatalogRowId`; `routes/home.ts` `arrangementOf`, `/api/home?rows=` | Each account orders and hides rows; addon catalogue rows are `catalog:<addon>:<type>:<id>` and are offered per account. A child gets the fixed `CHILD_ROWS`. Rows can be requested one by one. |
| TMDB detail | `tmdb.ts` `tmdbTitleExtras`, `title-extras.ts` `tmdbRelated` | `/movie/{id}` with `append_to_response=…recommendations…`; up to 12 related titles mapped to IMDb ids. Only runs when someone opens the detail. The plain `/movie/{id}` answer carries `belongs_to_collection`, which nothing reads yet. |
| TMDB id mappings | `tmdb-ids.ts`, table `tmdb_ids` | IMDb ↔ TMDB in both directions, persisted. |
| Owned titles | [person-filmography-spec.md](person-filmography-spec.md#owned-titles), `localCopies` in `index.ts` | Local library records the viewer may see, matched by TMDB id, computed per request. Jellyfin and Emby are not consulted: there is no index of their provider ids. |
| Library record | `library-match.ts` `LibraryMetaRecord` | Type, id, name, year, description. No genres and no runtime. |
| Library "collection" | `library.ts` `LibraryKind` | Already means a folder holding several films. The new feature is called **film series** in code and interface to avoid the clash. |
| Views | `views.ts` `parseViews` | Per-account sort, filter and layout of each library. |
| Child account | [users.md](users.md#child-accounts), `roles.ts` `CHILD_ALLOWED` | Three fixed Home rows, a title page without similar titles, no downloads. |
| Allow-lists | `roles.ts` `USER_ALLOWED`, `CHILD_ALLOWED`, `CHILD_CATALOGUE_ALLOWED` | Every new `/api` route a non-administrator uses must be listed, or it answers 403. |

## Decisions

1. **Four steps, in this order:** film series, lists, Because you watched, rows
   from a filter.
2. **The film series section shows from the first part.** An adult viewer with
   one film of a series in the library sees the whole series in that film's
   detail, which is when it helps most. Child accounts do not get the section,
   as they do not get similar titles.
3. **A part's state is two independent facts:** where this account can play it
   (local library, Jellyfin, Emby, or nowhere) and whether this viewer has
   watched it. Unreleased parts are marked as such.
4. **A missing part leads to To library** through its own detail, which is
   the existing source choice and offers To library only when the account may
   download to the library. Whether anything downloads depends on the sources
   found. No new button kind on the tile. Since 0.8.30 one button beside the
   row's heading downloads several missing parts at once, see
   [1c](#1c-downloading-the-missing-films).
5. **Grouping library tiles is off by default**, a per-account view option.
   With it on, a tile appears only for at least two distinct films of one
   series that the account sees in the current view; two copies of the same
   film count once.
6. **The first delivery is the detail section alone.** Grouping follows in the
   same step once series membership is known for films whose detail nobody has
   opened.
7. **Every adult account can make lists** and share each with chosen adult
   accounts. A recipient decides whether to pin a shared list to its Home.
8. **The owner edits, recipients read.** Every reader, adult or child, sees
   only the items it may see. On Android TV an adult opens its own and shared
   lists, pins them and adds titles to its own; lists are created and renamed
   on the web.
9. **Favourites do not change.** The star stays its own action; a title can be
   a favourite and in several lists at once.
10. **A child's fourth Home row is chosen by an administrator**, one optional
    list per child account. In this version it shows only titles available in
    the libraries granted to the child. The server derives the count and the
    preview posters from that filtered set. When access is removed and no
    visible title is left, the row disappears.
11. **Because you watched is not promised as the cheapest step.** It has to
    find recommendations for titles whose detail nobody opened, and it loads
    on its own so a slow TMDB never holds up Home.

## Step 1: film series

### 1a. The section in the title detail

Implemented as described here; this text records what was built.

**Route.** `GET /api/meta/:type/:id/film-series`, beside `/extras`, loaded
apart from the detail so the detail never waits for it. Adults only: it is in
`USER_ALLOWED` and in no child list, and the web client refuses it for a child
too. Without a TMDB key, for a type other than `movie`, for a film in no
series, or when TMDB fails, it answers `200 { series: null }` and the interface
shows nothing.

**Answer.**

```ts
interface FilmSeriesResponse {
  series: null | {
    tmdbId: number;
    name: string;
    poster?: string;      // proxied
    backdrop?: string;    // proxied
    parts: FilmSeriesPart[];   // by release date, undated last
    partial?: true;       // at least one part's availability could not be checked
  };
}
interface FilmSeriesPart {
  tmdbId: number;
  id?: string;            // IMDb id when known; without it the part cannot be opened
  name: string;
  year?: string;
  poster?: string;
  released: boolean;
  current: boolean;       // the film whose detail asked
  available: Array<"local" | "jellyfin" | "emby">;
  availabilityUnknown?: true;   // a granted remote library did not answer for this part
  watched: boolean;
  download?: "queued" | "downloading";   // this account's own unfinished download
  downloadable?: true;    // confirmed missing, released, with an IMDb id, not on its way
}
```

A part says where the account can play it, not how: opening a part opens its
own detail, which already lists its local copies and media-server sources.

**Data.**

- The film's TMDB id comes from `tmdbIdOf`, which keeps the pairing in
  `tmdb_ids`.
- Membership comes from `belongs_to_collection` on a plain `/movie/{id}`,
  kept in memory for seven days (ten minutes for a failure).
- The parts come from one `/collection/{id}` request, kept in memory for seven
  days per collection, language and API key, with concurrent requests sharing
  one call, the way the person filmography cache works. A collection in which
  an IMDb id lookup failed is kept for ten minutes only.
- IMDb ids of the parts go through `tmdb_ids` and `tmdbExternalIdResult`, at
  most four at a time. A part whose IMDb id is not found is still listed,
  without `id`.

**Per viewer, never cached with the series.**

- *Local:* the library records the viewer may see, matched by TMDB id exactly
  as [owned titles](person-filmography-spec.md#owned-titles) are.
- *Jellyfin and Emby:* for each enabled film or mixed remote library visible
  to the viewer, `matchingItems` per part with an IMDb id, at most two calls in
  flight per request, each answer kept in memory for ten minutes per viewer,
  library and IMDb id (Jellyfin since 0.8.30 by the ids of the whole library, see
  [1c](#1c-downloading-the-missing-films)). A call that throws marks the part `availabilityUnknown`
  and the series `partial`; it never fails the whole answer. No provider
  accepts a list of ids through the existing matching, so the lookup is one
  per part.
- *Watched:* the viewer's `watchedTitles` (below), or a media-server record of
  the viewer for that IMDb id marked watched.

**Watched films.** Before this step a finished local or catalogue film was
only removed from Continue watching, and nothing remembered it was watched.
A progress report that finishes a film now records `movie:<imdb> →
{ finishedAt }` in the account's personal `watchedTitles` map (newest 2,000
kept), one more row in the same write. **Clear watch history** empties it.
**Mark watched** on a library film still only clears its position.

**Interface.** Web and desktop: a **Film series** row inside the title extras
of the catalogue, library and media-server detail, after the videos and before
More like this, shown for a series of at least two parts. Each tile shows one
state line, in this order: not released yet, availability could not be
checked, where it can be played (in library, in Jellyfin, in Emby), else not
available; and "Watched" as a second line. The current film is outlined and
not a button; a part without an IMDb id is disabled; any other part opens its
detail, where the existing sources and **To library** are (a media-server
detail opens it with that server's copy first). Since 0.8.30 a part on its way
says that it is queued or downloading, and a part without an IMDb id says why it
cannot be opened. The catalogue side panel is unchanged. Android TV: the same row in the catalogue detail, in its own
composable (`FilmSeriesRow.kt`), with the D-pad running cast, videos, film
series, More like this, and focus returning to the part that was opened.

### 1b. Membership for every film, and grouped tiles

**Membership store.** A SQLite table, written once per successful membership check:

```sql
CREATE TABLE film_series_members (
  tmdb_movie_id INTEGER PRIMARY KEY,
  series_id INTEGER,          -- NULL: checked, in no series
  checked_at INTEGER NOT NULL -- epoch milliseconds
) STRICT, WITHOUT ROWID;
```

The series names and posters are not stored; they come from the memory cache
or a `/collection/{id}` request when a grouped tile needs them.

**Backfill.** A background task walks the library films that have a TMDB id
and no row, or a row older than 90 days, and asks `/movie/{id}` without
appended data, one request at a time with a pause between them, stopping on a
TMDB rate-limit answer until the time it names. Every successful check
writes its `checked_at`, changed answer or not, so a restart does not make the
films just checked look stale again; that is one row write per film every 90
days. A failed request writes nothing. A film the detail opened updates its
row at no extra cost. Jellyfin and Emby films are not backfilled yet.

**Grouping.** A view option, **Group film series**, in the library view menu of
film and mixed libraries, stored in the account's views. When on:

- the server works in this order over the whole library view, never inside one
  page: grants and the view's filters, then folding the films of one series
  into one tile when at least two distinct films (by TMDB id) remain, copies of
  one film counting once, then sorting the resulting tiles, then paging;
- the tile shows the series name and a mosaic of the parts present. It sorts by
  its newest part under a date sort and by its smallest part label under a name
  sort; the series name is neither stored nor fetched while browsing. The first
  browse response uses the first part's label while the name is fetched in the
  background for the next response;
- opening it shows the parts present in this view, and a link to the full
  series in the detail of the first one.

### 1c. Downloading the missing films

Implemented in 0.8.30 on the web and desktop.

**What counts as missing.** A part is `downloadable` only when every library
the account may see was asked and none has it, it is released, it has an IMDb
id, and the account has no unfinished download of it. A part whose availability
or IMDb id could not be checked is `availabilityUnknown` and is never offered; so
is every part while an enabled library granted to the account cannot be asked,
because its server is signed out or of a kind this version does not know. A
library file that has not been matched to a title cannot be recognised as a part.

Jellyfin has no filter for one exact id, so an empty match there proves nothing.
Its films are read in pages of 200 into a set of ids, at most 20,000 films, kept
for ten minutes per viewer and library; a larger library leaves the parts
unknown. A Plex library over the same size has no index either, so there only
the server's own id filter decides.

**Interface.** An account that may download sees **Download N missing films**
beside the heading of the **Film series** row. It opens a confirmation that
lists the films, all ticked, and the other parts that are in no library with the
reason each is left out. Below are the [download rules](downloads.md#download-rules)
and the place to save. Unticking films leaves the ones wanted, down to one.
Nothing is queued before **Add to queue**.

**Route.** `POST /api/downloads/film-series`, body
`{ id, parts, selection, target? }`: the film whose detail is open, the TMDB ids
of the chosen parts, and the rules and place as in `POST /api/downloads/bulk`.
It is in `USER_ALLOWED`, in no child list, and refuses an account that may not
download. The server works out again which parts are missing, asks the media
servers afresh for the chosen ones and trusts nothing else from the page, so a stale page cannot queue a film twice. It answers `201`
with `{ added, skipped, results }`, one outcome per chosen part. The films
become ordinary jobs whose source is chosen when their turn comes, the same as
[seasons and whole shows](downloads.md#seasons-and-whole-shows), and are saved
with one write.

**Android TV.** The row shows the queued, downloading and no-IMDb-id states. The
download itself is not there: the television's download panel serves the one
title on screen, and nothing on it lets a person tick films in a list. A
missing part downloads from its own detail.

## Step 2: lists

Implemented in 0.7.189 as described here, with these details settled while
building it:

- Each item records where it was added from (`origins`): a catalogue, a local
  library copy, or the Jellyfin or Emby libraries it came from. A catalogue
  item is visible to every adult reader; any item is visible to a reader with
  a local copy it is granted, or with one of the item's remote libraries
  enabled and granted. No media-server request decides visibility.
- A child's Home list card names what to open: the local copy, or the
  media-server item found by one lookup per remote-only title (two at a time,
  remembered for ten minutes, within Home's lookup deadline).
- `lists.pinned` holds the owner's own pin; a recipient's pin stays in
  `list_shares.pinned`.
- The television cannot create lists; with none of its own, **Add to list**
  says that lists are made on the web.

### Storage

Rows in `application.sqlite`, not `state.json`. Covered by the existing
database backup; not part of the configuration export, like favourites.

```sql
CREATE TABLE lists (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  sort TEXT NOT NULL,            -- manual | added | year | name
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE list_items (
  list_id TEXT NOT NULL,
  type TEXT NOT NULL,            -- movie | series
  title_id TEXT NOT NULL,        -- the star's key: IMDb id or the addon's id
  name TEXT NOT NULL,
  year TEXT,
  poster TEXT,
  position INTEGER NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (list_id, type, title_id)
);
CREATE TABLE list_shares (
  list_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (list_id, user_id)
);
```

Limits: 200 lists per account, 1,000 items per list, a name of 1 to 100
characters, a description up to 1,000. An item is a title identified the way
the star identifies it. A library item or a Jellyfin or Emby item is added as
the title it is bound to; one that is not identified cannot be added, and the
interface says why. IMDb ids as the key keep a later import from IMDb or
Letterboxd simple.

### Who sees what

- Only the owner changes a list's content, name, sort and shares.
- A list shared with an account is readable by it while that account is an
  enabled adult. Sharing with a child or a disabled account is refused; an
  account that later becomes a child stops seeing lists shared with it, and
  the share rows stay for when the switch is cleared.
- Anything else answers exactly as a list that does not exist, as every
  per-account route does ([users.md](users.md#what-an-administrator-grants)).
- **Visibility first, for every reader.** The server first picks the items
  this viewer may see, then builds everything else from that set alone: the
  list detail, the item count, the four preview posters, the Home row and its
  count. An item the viewer may see is one with a catalogue identity it can
  open, or one available in a library granted to it; an item the owner added
  only from a library the viewer has not been granted is left out entirely,
  not shown as unavailable. The child's Home row below applies the same rule
  with the narrower child grants.
- Where a visible title can be played is computed per viewer, as for film
  series: a list never tells a recipient what is in a library it has not been
  granted.
- Deleting an account deletes its lists and its shares, and clears any child
  Home row that pointed at one of its lists.

### Routes

All in `USER_ALLOWED`; none in the child lists.

| Route | What it does |
| --- | --- |
| `GET /api/lists` | The viewer's own lists and those shared with it, with counts, pinned state and four preview posters each. |
| `POST /api/lists` | Create `{ name, description?, sort? }`. |
| `GET /api/lists/:id?offset&limit` | The list with its items for this viewer, availability per item. |
| `PATCH /api/lists/:id` | Owner: `{ name?, description?, sort?, shares? }`. |
| `DELETE /api/lists/:id` | Owner. |
| `POST /api/lists/:id/items` | Owner: `{ type, id, name, year?, poster? }`. |
| `DELETE /api/lists/:id/items/:type/:titleId` | Owner. |
| `PUT /api/lists/:id/order` | Owner, manual sort: the full ordered key list. |
| `PUT /api/lists/:id/pin` | Recipient or owner: `{ pinned }`, which adds or removes the Home row. |
| `GET /api/lists/containing?type&id` | Which of the viewer's own lists hold a title, for the add dialog. |
| `GET /api/share-targets` | The enabled adult accounts the list may be shared with, by name. |

### Home rows

- A pinned list is a row `list:<id>` in the account's Home layout, offered
  beside the `catalog:` rows and placed, hidden and ordered the same way.
  A row whose list was deleted or unshared is dropped where the offer set is
  built, as an unconfigured addon row is today.
- **Child accounts.** An administrator sets **Home list** in **Settings → Users
  →** child account: none, or one of the lists that administrator owns. It is
  stored on the child's account record. The row comes fourth, after the three
  fixed rows. Its cards are the list's items available in a library granted to
  the child, local or remote; catalogue-only items are left out in this
  version, even with *Catalogue browsing*. The count and posters are derived
  from that filtered set; with none left, the row is not sent. The child gets
  no `/api/lists` route; the row arrives through `/api/home` like the other
  three.

### Interface

- **Web and desktop:** a **Lists** page in the navigation (in More on phones):
  own lists, then shared ones with the owner's name. A list page with its items,
  sort, and for the owner rename, description, share, reorder and remove. Both
  pages draw the same cards, toolbar and portrait/landscape toggle as Favourites,
  with a shape of their own (`listsTileShape`, per account). **Add
  to list…** in every title detail beside the star, opening a dialog of the
  account's own lists with checkboxes and **New list**. Dialogs follow
  [ui-conventions.md](ui-conventions.md).
- **Android TV:** a **Lists** screen in the rail that opens the account's own
  lists and those shared with it, each list as a grid of its visible items,
  with **Pin to Home** and **Unpin**; pinned lists as Home rows; **Add to
  list** in the title detail, choosing among the account's own lists. So
  pinning stays optional for someone who only uses the television. No
  creating, renaming or sharing on the television.

## Step 3: Because you watched

Implemented in 0.7.190 on the web, desktop and Android TV.

- **Source title:** the viewer's movies and series finished in the last 14
  days, newest first; each Home load picks one of the last three in turn. A
  series counts when an episode was finished. No source, no row.
- **Recommendations:** one TMDB request, `/movie/{id}` or `/tv/{id}` with
  `append_to_response=recommendations`, which also gives the source's own
  name. The result is kept in memory for 24 hours per title and language (at
  most 200 titles); a failed build is kept for 10 minutes. IMDb ids come
  through `tmdb_ids` as `tmdbRelated` does today, at most four lookups at a
  time, up to 20 cards. A lookup that fails costs only its card. Nothing is
  written to disk.
- **Order and filtering:** titles available in this viewer's libraries first,
  then the rest; titles watched or in progress and the source itself left out.
- **Row:** built-in id `because`, titled "Because you watched *Dune*", on by
  default for adults and arrangeable like the other rows. It is requested on
  its own with `/api/home?rows=because`, after the rest of Home, so a slow or
  failing TMDB only leaves this row empty. The server waits for TMDB at most
  8 seconds; past that the row is empty for this load and the next Home has
  it from memory. An empty row is not drawn. Not offered to child accounts.
- **Clients:** web, desktop and Android TV, which already draw Home rows from
  the same answer.

## Step 4: rows from a filter

A Home row an adult defines from its local libraries, such as unwatched
comedies under 100 minutes. It replaces Nuvio's dynamic lists and Plex's smart
collections as a row, not as another kind of list.

### Title facts

- **What:** the genres and the length of every film and series in a local
  library. Genres are kept as language-free keys (`action`, `comedy`,
  `scifi`, …, the keys `web/src/genres.ts` already translates as `genre.*` in
  all ten languages), mapped from TMDB genre ids; the length is minutes (a
  film's `runtime`, a series' typical episode length).
- **Where from:** TMDB, by title. A film's genres and length come with the
  `/movie/{id}` answer the film series backfill already asks for, so a film
  costs no extra request; a series costs one `/tv/{id}` request.
- **Where kept:** a SQLite table `title_facts` keyed by type and TMDB id, one
  row per title whatever number of copies the libraries hold, loaded into
  memory at start. A row is written only when its facts change or when it is
  checked again after 90 days, never on a Home request.
- **When:** the background pass that learns film series also fills missing
  facts, paced, pausing for playback and scans, honouring TMDB's 429 answers.
  It runs at start, every six hours, and right after each finished library
  scan, so a new download reaches a filtered row the same day.
  Until a title's facts are known, a row that filters by genre or length
  leaves it out.
- **Without a TMDB key** there are no facts: genre and length conditions are
  disabled in the dialog, with a line saying they need the key. Year, watched
  state and order work without it.

### The definition

Stored in the account's Home layout (`prefs.homeLayout.filters`), at most 10
per account, row id `filter:<id>`:

| Field | Values |
| --- | --- |
| Name | 1–80 characters, the row's heading |
| Show | films or series (one per row) |
| Libraries | chosen local libraries; none chosen means every library the account sees on Home |
| Genres | any of the chosen genre keys; none means any genre |
| Watched | all, not started, or started or watched |
| Length | at most N minutes (films only), 1–600 |
| Year | from and to, each optional |
| Order | newly added, newest year first, or random |

- **Not started** means no position and never finished; **started or
  watched** is the rest. A film counts as finished when this account finished
  it here or a Jellyfin or Emby copy is marked watched (the same lookup the film
  series and Because you watched use), by IMDb id or, for a film matched
  straight to TMDB, by `tmdb:N`; a series counts as started when an episode
  has a position or a finished marker.
- **Random** is seeded by the account, the day and the row, so the order holds
  for the day and the row's shuffle button changes it; **newly added** is the
  time the library first recognised the title.
- **Cards:** the library title cards Tonight draws, at most 20, only from
  libraries the account may see and that show on Home. A child account gets no
  filter rows.
- **Jellyfin and Emby** libraries are not included in this step.

### Editing and clients

- **Web:** the Home layout dialog gains **Add a filtered row**, a form with the
  fields above; each filter row in the dialog has **Edit** and **Delete**, and
  moves and hides like any row. **Reset to default** restores the order,
  hidden rows and added feeds but keeps the filters, each in its default place.
  Switching a filter between films and series unticks the libraries the other
  type does not offer.
- **Android TV** draws the rows with their names and moves and hides them in
  its layout panel; it does not edit them.
- **Performance:** a filter row walks the library records in memory once per
  request, like Tonight; no disk read or write and no TMDB request on a Home
  request.

## Tests

Per step, before its pull request is ready. UI tests must fail on the bug they
guard before the fix, not only unit tests.

- **Step 1a:** series parts in release order with unreleased last; local,
  remote and watched states for one viewer and their absence for a viewer
  without the grant; a failing provider gives `availabilityUnknown` on its
  parts and "availability could not be checked" in the interface only when no
  source was confirmed (a local or other server's copy still shows), and no To
  library; a part without an IMDb id is still asked by its TMDB id; no section without a TMDB key; a child gets 403 on the route and no
  section; a missing part opens its detail, where To library is. Web Playwright test of the section; Android TV
  test of the row with D-pad focus and opening a part.
- **Step 1b:** the backfill records `checked_at` for an unchanged answer and,
  after a restart, does not ask again about a film checked within 90 days;
  writes nothing for a failed request; stops on a rate limit and resumes;
  grouping needs two distinct films after filters; two copies of one film give
  no group; two parts that would fall on either side of a page boundary still
  make one tile; option off by default.
- **Step 2:** every route through the real middleware for owner, recipient,
  stranger, child and disabled account; a stranger gets the same answer as for
  a missing list; an item the owner has only in a library the recipient is not
  granted is absent from the recipient's list detail, count, preview posters
  and Home row; limits;
  pin and unpin change the Home offer; deleting an account; the child row
  filtered to granted libraries, disappearing when the last visible title
  goes. Web tests for the Lists page and the add dialog; Android TV tests for
  the Lists screen, pinning and unpinning, a pinned row and adding to a list
  with the remote.
- **Step 3:** the source rotation, exclusions, local first, the row requested
  alone, and Home answering without it when TMDB fails.
- **Step 4:** the facts mapping and backfill (no write without change, pacing,
  no key), each condition and order on its own, the limit of 10, invalid
  definitions refused, a child without rows; web tests for the form and the
  dialog; Android TV tests for a filter row's heading and its layout entry.

## Documentation to update

- [roadmap.md](roadmap.md): the row and the sections, as each step ships.
- [users.md](users.md): sharing lists, the child's Home list.
- [libraries.md](libraries.md): grouping film series.
- [home-spec.md](home-spec.md): list rows, the child's fourth row, Because you
  watched.
- [backup.md](backup.md): lists in `application.sqlite`.
- Web i18n: every new key in all ten catalogues; Android TV strings through
  `strings.keys`.

## Linked lists and file import

An adult can link a public MDBList list from **Lists → Add from outside**. A
linked list uses the ordinary list model, so it can be renamed, shared and
pinned to Home like any other list. Its titles belong to MDBList: reads answer
with the stored titles immediately and schedule one bounded, lazy refresh when
the list is more than twelve hours old. The owner can refresh it manually or
unlink it; unlinking keeps the current titles and makes them editable again.
IMDb, Letterboxd and Trakt lists added to MDBList use the same path.

The same menu imports the CSV exports from IMDb lists and watchlists and from
Letterboxd lists and data exports. IMDb rows use their IMDb ids directly.
A file a spreadsheet saved again, with semicolons or tabs, is read the same way.
Letterboxd rows are matched through TMDB and require a TMDB key. An import
creates an ordinary list or adds to one of the caller's unlinked lists, counts
duplicates and titles that did not fit, and lists a sample of unmatched titles.
Neither path reads IMDb or Letterboxd pages.

## Out of scope

- A public network of lists, reactions and comments (declined in the roadmap).
- Lists edited by several accounts.
- Play queues and playlists.
- Automatic MDBList row kinds. MDBList lists reach Home by being linked and
  pinned like any other list.
- Trakt integration beyond Trakt lists already added to MDBList.
- Collections read from Jellyfin or Emby (box sets), after step 1.
- Catalogue-only titles in a child's Home list.
