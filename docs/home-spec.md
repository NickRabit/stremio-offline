# Home page: design specification

Status: slices 0 to 5 shipped in 0.5.25, with a per-account Start page setting
(Catalogue by default) and a Show on Home switch on every library and add-on;
the built-in rows are Continue watching, Favourites, Tonight, New episodes,
Ready to play, Recently added and then the Downloads strip. Each enabled catalog
feed from an add-on shown on Home can also contribute its own carousel. To confirm is a count in the
heading, not a shelf, and Downloads is a one-line summary unless a job has
failed or is blocked. Slice 6 shipped a personal Home layout: each account orders
and hides its rows and adds catalogue feeds for itself, on top of the instance
defaults, and an account that never arranged one sees the page exactly as before.
Continue watching is also **one section in the navigation**, like Favourites:
Home's `resume` row is its first page, and the library's own shelf and the
catalogue's `▸ Continue watching` entry that drew the same list are gone.
Written 2026-10-05 and revised the
same day against `main` at 0.5.8, which already ships Following and owner-scoped
duplicate checks. The [roadmap](roadmap.md) owns priority; this file owns the shape of the
page. Every claim about current behaviour was checked against the source. An
independent review (the closed PR #303) found the contract gaps folded in below.

## What it is

An additional **Home** view for an account. The catalogue and the library stay
exactly as they are: same navigation entries, scroll restoration and API
contracts, and the app still opens on the catalogue. Local Home rows are built
from state the app already holds and never scan a disk. Add-on catalog carousels
make bounded requests to their selected manifest catalogs when requested.

Add-on carousels load lazily: each one is a titled placeholder until it comes
within about 800px of the screen, and the carousels revealed together go out in
one request separate from the built-in rows, so a slow add-on never delays
Continue watching. The server remembers every catalog answer for 20 minutes and
serves an older one (up to 12 hours) at once while it refreshes it in the
background; it asks one add-on at most six catalogs at a time. A first lookup
that misses the 1.5 s deadline keeps running and fills the memory, the row comes
back partial, and the client asks again after 2.5 s (three times at most).
Opening Home fetches every carousel of the account in the background, and a
warm-up at start and every 20 minutes keeps them filled while Home has been
opened within the last 12 hours.

A Home shelf with cards that has not come within 800px of the screen mounts only
the cards its strip shows plus two, and mounts the rest when it comes near.

The stored Home is drawn only after `/api/auth/me` has confirmed the account,
never before. Drawing it earlier would save one request at start, but on a
shared browser whose session expired on the server it would show the previous
account's Home until the sign-in screen replaced it; no other account's data
may reach the screen, even for a moment.

A catalog that lists bare names without artwork (Torrentio's debrid downloads,
for example) has the first 100 such titles looked up through the add-on's own
`meta` resource; the artwork found is kept for a day.

Home leads with Continue watching. The queue stays on the page as a one-line
summary unless a job needs attention. The official Stremio home
is deliberately not the model. Ideas taken from Jellyfin, Plex and Infuse:
short horizontal rows, one merged Continue watching row that mixes movies and
episodes, progress drawn on the tile, and removal from the row on the card
itself. A full-width resume hero was considered and rejected: on a phone on its
side (802x293) it would take the only visible band.

## Spotlight

An adult account may put a **spotlight** above the rows: a slow slideshow of
large landscape pictures from up to three of the rows it shows, chosen in
Settings → Home and stored as `homeLayout.spotlight`. It is off by default, so
the rejected full-width resume hero above stays rejected for everybody who does
not ask for it, and it is never drawn for a child account.

- `GET /api/home` flags the chosen rows in `order` with `spotlight: true`, only
  when they are shown (never `confirm`, at most three). `GET /api/home/layout`
  returns the choice in `layout.spotlight`. A save that leaves `spotlight` out
  keeps the stored one; a layout reset drops it.
- Slides take the cards with a `wide` picture from the flagged rows, one row
  after another, without repeated titles, twelve at most. A flagged add-on
  carousel loads at once instead of waiting to come near the screen.
- Only the shown picture and its neighbours are fetched. A slide whose picture
  does not load is left out until its row is answered again.
- The picture changes every 8 s with a cross-fade. It stands still while the
  pointer or the keyboard focus is on it, while the page is hidden, after Pause, and
  under reduced motion. Previous, Next, Pause and a dot per slide are buttons.
  A phone draws a count instead of the dots, and a sideways swipe turns the slide;
  a swipe from the edge of the screen stays the system's Back.
- A click opens the title exactly as its Home card would (`openHomeCard`).
- On a screen up to 700 px wide it is 190 px tall, so the first row stays in
  view; wider screens get `clamp(220px, 30vw, 420px)`.
- The Android TV Home has no spotlight; the television's idle screen draws
  library artwork instead.

## Rows

Built-in rows have a default order, and each account may reorder and hide them and
add catalogue feeds of its own (see Personal layout in the Server section); a row an
account never placed keeps its default position. Selected add-on catalog feeds appear
after Tonight in add-on and manifest order. A row with nothing in it is not drawn.
Downloads sit last, so a busy queue does not push Continue watching down. Nothing is
re-ordered by a heuristic, which keeps scroll restoration honest.

| # | Row | Contents | Status |
| --- | --- | --- | --- |
| 1 | Continue watching | Library files with a stored position, catalogue progress and next-episode rows. The first page of `GET /api/resume`, which the one Continue watching section pages and filters. | Ready |
| 2 | Favourites | Library favourites and starred catalogue titles, merged into one list and filtered by grant. | Ready |
| 3 | Tonight | Unstarted whole titles from the libraries Home shows, in a per-day order. | Ready |
| 4 | Add-on catalogs | One seeded random selection per selected manifest catalog feed from enabled, granted add-ons shown on Home. | Ready; bounded request per feed |
| 5 | New episodes | The account's own `NewEpisode`s, the same cards the planner's New episodes section draws. | Ready, reuse |
| 6 | Ready to play | The account's own completed downloads that resolve to a file that can be opened now. | Small server change |
| 7 | Recently added | Files first seen by a library scan. | Needs new persisted data |
| 8 | Downloads | The account's own jobs. A one-line summary, unless one has failed or is blocked, in which case only those jobs are cards. | Ready: the client already holds and polls the queue |

Catalog feeds default to all selected, including catalogs a later manifest
refresh adds. The add-on settings dialog can select individual feeds or none, and
its **Select all** goes back to that "all" (`homeCatalogs: null` in the PATCH, which
removes the stored list); the Show on Home switch in the same section header
remains the master switch, and the list is greyed out while it is off. These
settings are shared by accounts, while `allowedAddons`
filters each viewer's feed list and results by their current grant.

Following is its own destination and is not rebuilt here, but its Overview tab now leads with
a **New episodes** section: the account's `NewEpisode`s, the same cards the Library shelf used
to draw. A `NewEpisode` carries no library path (neither does the Home `episode` card), so the
one action it can offer is to open its series; there is nothing to play from the library
directly. The section is hidden when nothing is new.

Tonight tops up from the account's unfinished favourites when fewer than 12 unstarted titles are eligible.

**Because you watched.** The built-in row `because`, right after Tonight, on
by default for adults and arranged and hidden like the others; a child never
gets it. Its source is one of the three titles the account finished most
recently in the last 14 days (a film, or a series with a finished episode),
taken in turn on each Home load. Its cards are `list-title` cards of TMDB's
recommendations for that title, without the source, titles watched or in
progress and series already started, local copies first, at most 20. The row
carries `title`, the source's name, and is headed "Because you watched
*Dune*". Clients ask for it alone (`GET /api/home?rows=because`) after the
rest of Home, so a slow TMDB never holds the other rows; a bare `/api/home`
leaves it out. The server waits at most 8 seconds and answers an empty,
`partial` row past that; TMDB failing or no TMDB key also give an empty row,
never an error. Nothing is drawn while it loads or when it is empty. The
recommendations are kept in memory for 24 hours per title and language.

**Lists.** A list the account pinned (its own, or one shared with it that it
may still read) is a row `list:<listId>` titled with the list name, placed
after the catalogue feeds and arranged and hidden like them; unpinning or
losing the share removes it without touching the stored layout. Its cards are
`list-title` cards of the titles this account may see, in the list's own
order, at most 20. A child account gets no pinned rows; its administrator's
**Home list** is its fourth row, after the three fixed ones, built only from
titles available in the child's libraries (each card names the local copy or
media-server item to open) and left out when empty.

**Rows from a filter.** An adult account may define up to 10 rows `filter:<id>`
in its Home layout (`prefs.homeLayout.filters`): a name, films or series,
libraries, genres, watched state, maximum length (films), year range and an
order (newly added, newest year, or random for the day with a shuffle button).
Its cards are the library title cards Tonight draws, one per title from the
first copy that exists, at most 20. Genres and runtimes come from the cached
TMDB facts (`title_facts`) a background pass fills, so a Home request never asks
TMDB or writes to disk; a title without facts is left out only when a genre or
length condition is set. The web Home layout dialog adds, edits and deletes
them, and Reset to default keeps them; Android TV draws, moves and hides them.
A child gets none. See [step 4 of the specification](collections-lists-spec.md#step-4-rows-from-a-filter).

## Rules that apply to every row

- Per account, always. Home is personal even for an administrator: the queue row
  shows only the viewer's own jobs, unlike the Downloads view.
- Filter before counting. A library or addon the account has lost must not leak
  through a poster, title, count, suggestion or cache. Use `pathVisible`,
  `libraryVisible` and `allowedAddons`, and answer "no access" the way the
  server already answers "does not exist".
- Bounded: at most 20 cards per row, with "Show all" opening a list that holds
  the same items in the same order rather than loading more on Home.
- A completed queue record is not proof of a playable file. Resolve it with
  `describeLibraryPath` and `pathVisible`; a disabled library, a lost grant or a
  missing file is not a card (see Ready to play).
- One row failing shows its own error and a retry and leaves the others alone.

### Row header

Every carousel header in the web app has one shape: Home's shelves and the
title detail's rows alike.

- On the left, the row's heading as plain text, never a button. A long heading
  ellipsizes on one line. The partial-row mark and the confirm count sit beside
  it.
- On the right, where the row leads somewhere, exactly one "Show all ›"
  (`resume-show-all`): borderless accent text with a chevron at every width,
  its 44×44 target in the padding. Its label names the destination only where
  that is not the row's own list (New episodes: "Open Following").
- An addon catalogue shelf's Show all opens that catalogue, with "Open in
  catalogue" as its tooltip. It is there while the shelf still waits to load.
- Shuffle, where a row has it, sits just before Show all.
- A row with nowhere to go has the heading alone. Never two controls in one
  header that lead to the same place.

| Row | Show all leads to |
| --- | --- |
| Continue watching | The Continue watching page |
| Favourites | The Favourites page |
| New episodes | Following ("Open Following") |
| Ready to play | Downloads, when the row has more |
| Recently added | The library, when the row has more |
| Addon catalogue shelf | That catalogue |
| Downloads | Downloads |
| Tonight, Because you watched | No Show all |
| Title detail: addon rows, More like this | Their full grid |
| Title detail: cast, videos, film series | No Show all |

The items to confirm are not a shelf: they are the chip in the page heading,
which opens the confirm list.

## Downloads row

Text-first cards, not posters. A card shows the title, the episode when known,
the state, a progress bar only when the size is known, and one primary action.
Wide screens may add the rate and the destination. No ETA is invented when size
or rate is unknown.

Order: failed or blocked, manually paused, checking or downloading, waiting,
queued. Within a group keep the persisted queue order, then the job id, so a
changing byte count never reorders cards. Completed jobs leave the row.

| State | Action |
| --- | --- |
| Failed | Retry, with the failure reason as text |
| Manually paused | Resume |
| Paused for space, a missing library or a lost permission | The reason, and Open downloads. Home cannot repair a grant or a disabled library, so it must not offer Resume |
| Checking, downloading, waiting, queued | Pause where the existing action allows it |

The title and the action are sibling buttons, never a clickable parent holding
another button. Only the card whose action is pending is disabled; a failure
stays on that card and restores its state. Cancel stays in Downloads. "Show all"
opens Downloads, filtered to the account's own jobs even for an administrator.
Screen readers hear the result of an action and real state changes, not every
progress poll.

## Continue watching: identity and truthful actions

A local file in progress says **Resume** and shows its progress. A catalogue
entry says **Open episode** (or **Open title** for a film), because opening the
title does not guarantee that playback starts. A pending next episode says
**Next episode** and has no invented 0% bar. Episode numbering is shown whenever
it is known. Home's `resume` row is bounded by each library's and add-on's Show
on Home switch; the Continue watching section drawn from the same cards honours
only their `showInContinueWatching`.

Today the two sources do not share an identity: `/api/progress` awaits
`cachedMeta` for every owed marker before it slices to 40, `/api/library/resume`
resolves stored paths before paging and drops the show key from its response.
So a merged row needs a server contract with a stable card id, a source, the
progress keys it represents, an optional canonical series identity, a target
and a freshness time. Rules:

1. Apply permissions and visibility first, on the server, before selecting or
   counting. That includes stored catalogue progress, whose current filter checks
   paths and not `addonKey`. A client-side filter is presentation, not permission.
2. Deduplicate identical local files on the qualified library id plus path.
3. Group a show only on a verified series identity. Never match names, guess
   seasons or strip metadata namespaces; unknown identities stay separate.
4. For a known show the newest real playback wins. A playable local copy wins
   only when its episode and time agree. A pending next episode never replaces
   unfinished playback of the same show.
5. Sort by playback or marker time descending, break ties by id, then take 20. A
   download's completion time is not a viewing time.

If the identity contract is not in the first Continue watching slice, show
**In library** and **In catalogue** as labelled groups and do not promise a
merged count or de-duplication. "Show all" must open a list with the same items
and order, paged. That list now exists as the one Continue watching section --
the same merged cards, filtered by card kind -- and Home's "Show all" opens it;
the library's `:resume` list and the catalogue's virtual entry are no longer the
destination.

**Forget progress.** `DELETE /api/progress/:key` forgets the saved position and
can remove a next-episode marker, so the action is called Forget progress, says
that the position will be lost and asks for confirmation. A later Hide from
Home needs its own per-account dismissal that keeps the position. For a merged
card, all represented keys are forgotten in one owner-scoped operation, and a
failure must not leave a show that looks removed and returns on the next poll.

## Ready to play

Only playable, accessible files belong here, so a missing file is not a card.
It stays actionable from Downloads. A card that goes stale after it was drawn
shows an inline "no longer available" result and refreshes the row. "Show all"
opens the same resolved, owner-scoped list, not the library root.

## Card behaviour

| Card | Click | Notes |
| --- | --- | --- |
| Queue job | Title and Show all open Downloads | See the Downloads row. Pause, resume and retry are guarded by `requireOwnJob`. |
| Library file in Continue watching | `playLocal`, resuming at the stored position | The overflow button is a sibling of the play control. Menu: Show in library, Forget progress |
| Catalogue entry or next episode | `openMeta` on the remembered episode | The episode list is the alternative picker. Numbering is never guessed: `nextEpisodeOf` needs a season and an episode. |
| Ready to play | `playLocal` on the resolved file | |
| Favourite file or folder | Opens the folder or plays the file | |
| Starred catalogue title | `openMeta` on the title | The star with no identified local copy. |
| Catalogue star with an identified local copy | Opens the local copy | The fold: the card is also the library entry, and it answers the library's filter too. |

Every Continue watching card (library file, catalogue entry, Jellyfin or Emby
version) follows the account's **Selecting a Continue watching card** choice in
**Settings → Appearance** (`resumeOpen`, on the TV in Settings): `detail`, the
default, opens the title detail on the version it was played from and keeps
Play in the card menu; `play` plays at once from the stored position and the
menu offers Open detail instead. A pending next episode always only opens its
detail. On Android TV the detail opens and presses Play itself, so closing the
player lands on the detail.

"Download next episode" on a Continue watching card reuses the series download
dialog and bulk route. The owner-scoped duplicate check has landed
(`ownedBy` in `server/src/downloads.ts`); recheck it and its cross-account
tests when starting that slice, rather than treating it as a blocker.

## States

- Nothing at all, and every applicable source has answered empty: one empty
  state pointing at the catalogue. Only an administrator also gets the setup
  shortcut. A source that failed or is still loading is not an empty account.
- A restricted account does not mount Home and does not issue its requests.
- A single empty row is omitted. A shelf that loads as it nears the screen can
  come back empty while it is already in view and the viewer is scrolling (a
  slow server); it then keeps its place, still as a skeleton, until it scrolls
  out of view -- shifting the page by its height when it leaves over the top, so
  nothing in view moves -- or until the page has been still for 1.5 s. A row
  that turns empty while nobody is scrolling (a first load) goes at once.
- A row answers `ok`, `partial` or `error`. A partial row keeps its usable local
  cards while catalogue enrichment is unavailable, and its Retry retries only the
  missing source. The partial notice is a small warning icon in the row heading,
  so it never pushes the cards down on its own; a click unfolds a short
  explanation under the heading, and its Try again button retries. An error row
  shows no invented empty count.
- First load: a fixed-height skeleton per row, built-in rows included, and addon
  shelves only once the saved row order is known -- nothing above the fold moves
  when the rows arrive. Continue watching is asked on its own, so a slow resume
  source does not hold back the other rows. Refresh: keep the cards on screen
  with a quiet loading state.
- A refresh that fails keeps the cards too, with the warning icon and its Try
  again; what only a media server can confirm is hidden, as in the stored Home. A
  row that was empty before the failed refresh draws no error line while other
  rows have cards. Because you watched never draws an error.
- Home asks for its rows again when somebody comes back to a page left open for
  more than five minutes, at once when a row had failed, and when a server that
  stopped answering is back.
- The start page and the tile size and shapes last seen in the settings are
  remembered in the browser, so a returning visitor sees that page at its final
  size at once instead of a loading screen while settings arrive. A browser
  that has never seen them keeps Home's rows hidden (laid out and loading)
  until the settings answer. Home waits for the build's status, so a
  restricted build never draws it.
- On an account switch, discard all Home state and in-flight responses. On a lost
  grant, remove the cards, artwork, counts and cached totals of that source
  before rendering another stale response, and check permission again at every
  action.

## Server

Home opening starts no scan and no follow-discovery cycle. The honest claim is
"no recursive scan and no new addon discovery": resolving a stored path may
touch storage and cached metadata may miss, so the read path is bounded
explicitly. A client-side slice to 20 is not a server work bound. Candidate
reads, metadata concurrency and each dependency's timeout get separate numeric
budgets, chosen from measurement on the NAS before the endpoint is written. A
timeout leaves a next-episode marker intact.

Slice 1 adds no server code. From the first row that needs server resolution,
add `GET /api/home`, one envelope per row, `Cache-Control: private, no-store`:

```ts
type HomeRowId = "resume" | "favorites" | "recent" | "completed";
interface HomeRow { status: "ok" | "partial" | "error"; error?: ApiError; items: HomeCard[]; hasMore: boolean; total?: number }
interface HomeResponse { generatedAt: string; rows: Partial<Record<HomeRowId, HomeRow>> }
```

`HomeCard` is a discriminated union (download, local resume, catalogue resume,
next episode, completed file, favourite), each with the actions valid for its
kind, and it never exposes a server filesystem path. `total` is present only when
it was computed over the complete eligible set after visibility and identity
resolution; otherwise return `hasMore` and omit it. `?rows=resume` re-requests
one row. Local and catalogue sources are fetched independently so a slow addon
cannot hold the page.

The client keeps the last Home per account in `localStorage` under
`home-cache:<account>`, tagged with `HOME_CACHE_FORMAT` rather than the app
version, so it survives releases. The number is raised when the stored shape
changes. A card that fails validation discards the stored Home.

No aggregation cache at first. If measurement asks for one, key it by account and
permissions version and invalidate it on a progress write, a download completing,
a library change and a grant change.

**Personal layout (slice 6).** One personal setting, `homeLayout` in
`PERSONAL_SETTINGS`, carries `{ order, hidden, feeds }`: the row ids the account
placed, the rows it hid and the extra feeds it added, each feed keyed
`addonKey:type:id` the way `homeCatalogSelectionKey` encodes one. `GET /api/home`
builds both the order it states and the rows it builds from one function, so the
two cannot disagree: a hidden row is not built and its add-on is not called, and a
feed an account adds is a catalogue from an enabled add-on it may use. `GET
/api/home/layout` answers everything the account can arrange -- the built-ins it may
have, the instance feeds and every catalogue its usable add-ons offer -- with each
row's id, kind (`builtin` | `feed`), label (the i18n key for a built-in, the add-on
and catalogue name for a feed), whether it is shown and its position, plus the
account's current layout; `?rows=` keeps working. The PATCH goes through the
existing `PATCH /api/settings`, which refuses a malformed body with 400 and drops a
feed from an add-on the caller may not use. Ids the server no longer offers are
dropped on read and a row the account never placed keeps its default position, so a
new built-in or a newly offered feed still appears. An absent `homeLayout` is
exactly the instance's Home, and `confirm` stays administrator-only whatever a
layout names.

The stored arrangement is bounded and narrowed to what the account can see: `order`
and `hidden` keep only the built-ins it may have and the feeds it may add,
deduplicated, at most 200 each, and `feeds` holds at most 50; a body that names
more than that is refused with 400 rather than persisted.

The queue row needs `ownerUserId` and the `"permission"` pause reason on the
client's `Download` type; the server already sends both.

**Favourites (one list).** `GET /api/favorites?filter=all|library|catalog&skip&limit`
answers one list for the signed-in account, and Home's `favorites` row is its first
page. A library star and a catalogue star are stored in two maps and merged in one
place ([`server/src/favorites.ts`](../server/src/favorites.ts)), so the web, Home
and the TV read the same order:

- the account's own library stars first, newest star first by the stored order;
  a library star carries no time of its own and the storage stays as it is;
- then the catalogue stars no local copy answers, newest `addedAt` first.

A catalogue star whose type and IMDb id match an identified library item the
account can see folds into that item: one card, which opens the local copy. The
fold resolves the starred key through its title unit, so a starred episode folds
with its show's folder and the card is that folder, the way the library groups an
episode under its show. The folded card carries the catalogue id and answers
`filter=catalog` as well as `filter=library`; a library star no catalogue star
names is not a catalogue entry. Several identified copies of one title answer
with the shortest path, then the first by name. `total` counts only entries that
can be returned, so a key the disk no longer answers cannot make a page repeat or
stall. Nothing here touches the stored maps: no migration, and the watchlist is
still not filtered by which add-ons the account may use.

**Continue watching (one list).** `GET /api/resume?filter=all|library|catalog&skip&limit`
answers the same merged, de-duplicated, newest-first list Home's `resume` row builds,
pageable past the row's bound. Home's row is its first page, save that it also applies the
Home switch; both read one builder, so they cannot disagree about the cards. Each item
keeps the Home card shape
(`resume-file` | `resume-catalogue`, with `forgetKeys` and the progress, numbering and
artwork the card draws). `filter` selects by card kind, and a folded show that kept a local
copy counts under both -- the kind that won the card does not decide it. The only
difference from Home is the Home switch: Home's row drops a library or add-on switched
off the Home page, while this section honours only `showInContinueWatching`, so such a
library or add-on is still listed here. Forgetting a card is the same owner-scoped
`POST /api/progress/forget` Home uses. The library's own `:resume` list and the
catalogue's virtual entry are no longer entry points; the library root draws no shelf.

## Client

- `type View` gains `"home"`. It scrolls on the document like Downloads and
  Settings, so `scrollByView` and `openView` need no new branch.
- `type View` gains `"resume"` for the one Continue watching section, a secondary
  destination beside Favourites: filter pills (All / In library / From catalog),
  a grid of the same `HomeCard`s, Load more and an empty state per filter. Home's
  `resume` row "Show all" opens it.
- Navigation is a single permission-aware destination model that every
  presentation renders, see Layout. A second activation of Home resets the page
  and each shelf's offset.
- `web/src/home-rows.ts` holds the pure logic (queue ordering, the attention
  order, the owner filter, card identity) and is unit-tested without a DOM. The
  `Home` component sits in `App.tsx` beside the other views; do not split
  `App.tsx` as part of this.
- Reuse `TileArt` and the tile-shape rules, the `.resume-bar` overlay,
  `.resume-strip` and `.row-strip`, `Empty`, `queueDestination`, the existing
  download actions.
- Rows are horizontal shelves, never wrapping grids, so a row keeps a constant
  height. A shelf is a keyboard-reachable scroll region.
- Preserve each shelf's horizontal offset when returning from playback and the
  page's vertical offset when returning from another view. A poll never reorders
  a focused or touched card; a pending reorder applies when the interaction ends.
- The selected view is not persisted today. A landing preference would live in
  `UserViews` (`server/src/views.ts`), written on change with no save button, and
  stay out of the settings backup. The row order, hidden rows and extra feeds are
  the personal `homeLayout` setting instead, written the same way and read back
  through `GET /api/home`.
- Settings gains a personal **Home** section for every account: the arranged list
  with a show/hide switch and move up/down buttons, **Add a catalogue** for the
  usable catalogues not yet on Home, Remove for a feed the account added, and
  **Reset to default**. Changes save on their own, coalesced; `Home` redraws from
  the server's order on the next visit, and the instance-level add-on switches
  remain the default the personal layout sits on top of. A feed row is named with
  its catalogue's type beside the add-on and catalogue names (`Cinemeta · Popular
  (film)`), the way the catalogue picker tells two catalogues of the same name
  apart; `confirm` gets its show/hide switch but no move buttons.

## Layout

### Navigation

Destinations for an administrator are now Home, Catalogue, Library, Favourites,
Following, Downloads, Addons, Settings and Statistics: nine. Today seven already do not
fit the compact chrome: the phone bar gives each a 68 px minimum, and the
landscape rail squeezes seven icons into about 229 px, roughly 32 px each.

- **Wide** (the labelled sidebar on desktop and tablet landscape): every allowed
  destination, Favourites between Library and Downloads, with the Following and
  Downloads badges. In its collapsed state it stays labelled by icon and tooltip as
  today.
- **Tablet held upright** (701-980 px portrait): the existing collapsed sidebar
  rail, 76 px wide, with every destination and the label under the icon. Nine
  items at about 49 px fit the 1180 px height, so nothing needs a More menu.
- **Compact** (up to 700 px, and a phone on its side, the short-landscape rule):
  exactly five slots, **Home, Catalogue, Library, Downloads, More**. Icon and
  label in every slot. Today the phone bar hides its labels at 420 px and below
  because seven items do not fit; with five they do (about 59 px each at 320 px),
  so the labels come back at 10 px. A label may use two lines and then an
  ellipsis. The accessible name is the full string, so a long translation
  ("Herunterladen", "Stahování") does not have to fit. The bar does not scroll
  sideways, and its outer height stays the existing `68px` plus the safe area.
  Catalogue and Library already subtract that constant from `100dvh`; labels
  must not make the bar taller. Favourites and Continue watching are not among the
  five: they fold into More, where the phone can still reach them.
- **More** holds Favourites, Continue watching, Following, Addons, Settings and, for an administrator,
  Statistics. It is marked active while one of them is open and says which. It
  carries the new-episodes and attention indicator that Following shows, built
  only from the account's visible data. On a phone it opens a sheet; on a rail it
  opens a menu anchored to the trigger. It uses the existing dialog focus
  handling, closes on Escape, on a choice, or when the breakpoint changes
  (rotation, resize, zoom), because a bottom sheet and a rail menu are not the
  same anchor. It returns focus to the trigger and scrolls itself in a short
  viewport. Account and sign-out stay reachable from it wherever the top bar
  chrome is suppressed. The sign-out icon that the top bar already shows stays
  there too.
- **Wide and short** (wider than 980 px, height at most 500 px): a desktop
  window dragged short. This is not the five-slot bar. Width can hold every
  destination, so the labelled sidebar stays, scrolls inside itself if eight
  items do not fit, and keeps the active item in view. While more destinations
  sit below the fold, the trailing edge fades, and the fade goes away at the
  end. The content rules of the
  short band do apply at any width: a 54 px top bar, no page heading, no
  addon-status block.
- **Medium landscape** (wider than 700 px, height 501–680 px): an iPad in
  Safari, a 1024×600 tablet, a window that is not maximised. Again not five
  slots. Drop the eyebrow and the lead, keep a single-line title, and hide the
  addon-status block before hiding a destination. The nav scrolls if it must.
- **Narrow and tall** (width at most 700 px): the phone bar, even when the
  device is a tablet in a split view. The pane is phone-shaped. The icon rail
  starts only above 700 px.

This changes the existing chrome for every account, not only for Home, so it
ships first and on its own.

### Row anatomy and sizes

| Viewport | Navigation | Cards |
| --- | --- | --- |
| Desktop 1440x900, 1280x760 | Labelled sidebar | Queue ~264 px wide, media 16:9 ~208 px |
| Tablet upright 820x1180 | Collapsed rail, all destinations | Queue ~264 px, media ~184 px |
| Tablet landscape 1180x820 | Labelled sidebar | As desktop |
| Phone upright 390x844 (and 320) | Five-slot bottom bar | 16 px gutters, 12 px gaps, media ~144 px (about 2.3 cards at 390, 1.9 at 320), queue ~244 px |
| Phone landscape 844x390 and 802x293 | Five-slot rail | 12 px gutters, media 144-168 px, queue ~232 px |
| Browser, wide and short, 1280x450 | Labelled sidebar, scrolling if needed | Desktop card sizes, no page heading |
| Medium landscape 1024x640 | Labelled sidebar, no addon block, one-line title | Desktop card sizes while the content width allows them |
| 200% of 1440x900, which is 720x450 | Five-slot rail | Phone-landscape sizes |

Use the existing 700 px and 980 px breakpoints and the short-landscape rule, and
use available width and height, never device detection. 200% zoom is a smaller
CSS viewport, not its own layout: 1440×900 becomes 720×450 and takes the
short-landscape rail, while 2560×1440 becomes 1280×720 and stays the labelled
sidebar. Every card action is at
least 44x44 CSS px even when the artwork shrinks, including Show all, which is
borderless text with the hit target in the padding at every width. Media cards use the wide
artwork the resume strip already generates, with the existing fit rules as a
fallback. Leave safe-area space at the rail, the bottom bar and the content
edges, and include the bottom bar in the scroll padding. At 200% zoom a heading
wraps rather than forcing a heading, a count and Show all onto one line.

### Tile shape

Catalogue and Library each have their own portrait or landscape tile setting
(`catalogTileShape`, `libraryTileShape`). Home gets the same choice for its
shelves, `homeTileShape`, in the same place in Settings, defaulting to landscape.
The existing Continue watching strip in the library is always 16:9 and ignores the
setting; Home deliberately does not.

- Landscape: 16:9 tiles, 208 px on desktop and tablet landscape, 184 px on a
  tablet held upright, 144 px on a phone.
- Portrait: 2:3 tiles, 148 px on desktop, 132 px on a tablet, 120 px on a phone,
  with the caption allowed two lines instead of one. `TileArt` already letterboxes
  the other artwork variant over a blurred copy, so a title with only one picture
  still fills its tile.
- **Short landscape under 981 px wide forces 16:9 whatever the setting.** A 2:3
  tile with its caption needs about 240 px, and that band has about 231 px for
  everything. Say so beside the setting. A wide short window keeps the portrait
  setting when that shelf is the first row and the card still fits. Measured,
  the card ends at 387 px, so 400 px of viewport height holds it. Below that the
  same force to 16:9 applies, or the caption runs past the fold.
- The queue cards are not tiles and ignore the setting.

### Short landscape (802x293, 844x390)

This is where the page can break, so it is designed first.

- The top bar is 54 px and `main` starts at 62 px, leaving about 231 px of content
  at 293. The page eyebrow, title and lead are dropped there: the rail already
  says Home, and the first thing on screen is the first row.
- The rail needs 5 x 44 px plus 5 px padding at each end, about 230 px, against
  the 239 px below the top bar. In a Home Screen app the bottom inset takes about
  21 px more, so the targets may shrink to 40 px and the rail may scroll as a last
  resort. Labels there stay one line. That is the only place the 44 px rule gives
  way, and it is verified in the standalone orientation. The rail's own scroll
  uses `overscroll-behavior: contain` so it does not drag the page.
- A queue card stays text-only. A thumbnail beside the text squeezes the title,
  and one above the text spends height this band does not have. The title's hit
  target is 44 px, the state stays one line, the bar stays thin, and the action
  stays one line at 44 px. The meta truncates before the action does; a long
  translation ellipsizes inside the button rather than growing the card. Show all
  is 44 px too, so the heading row is 44 px rather than 28. The first complete
  row still ends inside the band and the next heading still peeks in. Lower rows
  scroll with the document; nothing scrolls inside a nested box.
- With an empty queue, Continue watching comes first: heading plus a ~152 px
  wide card with a two-line caption fits in the same band.
- Show the right edge of the next card (a fraction of a card) so the shelf reads
  as scrollable. When the last visible card would otherwise end flush, add a
  short fade on the trailing edge. A shelf that fits has neither.

802×293 is a budget for the layout viewport after browser chrome, in CSS
pixels, not a device name. The same queries decide a toolbar showing or hiding.
On a phone both states stay inside this band. Safe-area insets follow `env()`
on whichever edge they land, including after a rotation that moves the notch
from the left to the right.

### Shelves, the pointer and the keyboard

A shelf is a horizontal scroller on a page that scrolls vertically. The axes
stay separate, in a browser as on a tablet.

- A vertical wheel scrolls the page, including while the pointer is over a
  shelf. Home does not turn a vertical wheel into a horizontal scroll.
- A horizontal wheel, or shift plus the wheel, scrolls the shelf.
- A drag claims the shelf only once it is clearly horizontal. The browser's own
  axis lock does this. There is no custom drag, and no `touch-action` that
  blocks vertical panning: a finger that starts on a card must still scroll the
  page.
- `scroll-snap-type` stays `proximity`. Mandatory snap fights a vertical flick.
- `overscroll-behavior-x: contain` on the shelf, so a trackpad swipe at the end
  of a row does not navigate the browser history. The shelf does not run under
  the screen edge. The gutter is at least 16 px, and in landscape the rail
  already insets the content, which leaves the system back gesture its edge.
- No long-press menu. A held finger is a scroll. The overflow control is a
  sibling button of the primary control, always visible, at least 44×44, in the
  caption row. It does not cover the progress bar and it is not revealed by
  hover. The play glyph on the artwork is decorative; the artwork is the target.
- Tab moves through the header (partial mark, Shuffle, Show all) to the shelf,
  then to the next row. The heading itself is not a Tab stop. Inside the shelf,
  Left and Right move a roving tabindex across cards, Home and End jump to the
  ends, and Enter activates the focused card. Tab from the focused card reaches
  that card's overflow button and the next Tab leaves the row. Focus does not
  wrap and is not trapped. The focused card scrolls into view with its ring
  unclipped.
- `prefers-reduced-motion: reduce` disables smooth scrolling. Snap stays.
- The page's vertical offset and each shelf's position survive rotation and a
  resize that crosses a breakpoint. Restore a shelf by card identity. A stored
  pixel offset is wrong once the card width changes. Closing More, above, is
  the exception: the menu does not try to follow an anchor that moved.
- The tablet-portrait rail is a presentation of the breakpoint. It does not
  write the account's collapsed-sidebar preference, and rotating back to a wide
  landscape restores that preference.

### Measured

A prototype, [docs/home-prototype](home-prototype/README.md), built on the real
`style.css` and markup, was measured in a browser at the sizes below. None had page-level
horizontal overflow.

| Viewport | Measured |
| --- | --- |
| 802x293 | Rail 64 px, five items at about 46 px; queue card 232x127 with a 44 px title and a 44 px action; Show all 44 px; first row ends at 250 px and the next heading runs 276–293 px; portrait setting forced to 16:9 (152x86); the overflow control sits in the caption and misses the progress bar |
| 844x390 | Same card geometry; the second shelf starts at 315 px, so it reaches the screen |
| 320x640 | Bar stays 68 px; queue card 244 px, media 144 px; the long row heading stays one line and ellipsizes |
| 390x844 | Three shelves clear of the 68 px bar; labels fit the five slots |
| 720x450 | 200% of 1440x900. Same five-slot rail as a phone on its side |
| 820x1180 | Rail 76 px, all eight destinations; queue 264 px, media 184 px |
| 1024x640 | Medium landscape: 82 px top bar, one-line title, labelled sidebar, desktop card size |
| 1180x820 | Labelled sidebar 226 px and all eight items fit without scrolling; media 208 px |
| 1280x450 | Wide and short: 54 px top bar, no page heading, sidebar 226 px scrolls (Statistics sits below the fold); no page-level horizontal overflow |
| 1280x320 | Same chrome, sidebar 266 px tall and scrolling; the queue row still ends at 250 px, so the next heading peeks |
| 1280x400, empty queue, portrait tiles | Continue watching is first and the 2:3 card ends at 387 px, so it fits. At 360 px it does not, and the wide-short rule forces 16:9 |

Two phone details came out of it: "Show all" is borderless (now at every
width, see Row header) and the count sits under the heading, because a bordered button
wrapped onto its own line and cost a whole row, while the hit target stays 44 px; and the heading row must not wrap at all
below 700 px, so a long Czech title ellipsizes instead.

### What was taken from the mockups, and what was not

Taken: the five-slot compact navigation with labels, the text-first queue card
with a coloured state line and a thin bar, the "N jobs, M need attention" count in
the queue heading, wide artwork with the progress bar on the tile, and a "More"
sheet and menu.

Not taken: the avatar circle in the page header (the account lives in the top bar
and the sign-out control), the marketing sub-line under the title (our pages have
an eyebrow and a title and no slogan), and a progress bar on a favourite, which
is not progress. A waiting job gets Pause, not Open downloads; Open downloads is
for a job that Home cannot fix. The sample data and the artwork in the mockups
are illustrative, and the mockups are layout proposals, not evidence that the
application has passed any of the checks below.

## i18n

Every shipped locale is enforced by the type system and `i18n.test.ts`, ten today.
Do not hard-code the count in code or tests. New keys: `nav.home`, `nav.more`,
`home.eyebrow`, `home.title`, `home.downloads`, `home.attention`,
`home.readyToPlay`, `home.recent`, `home.nextEpisode`, `home.openEpisode`,
`home.openTitle`, `home.pickEpisode`, `home.downloadNext`, `home.forget`,
`home.forgetConfirm`, `home.source.library`, `home.source.catalogue`,
`home.partial`, `home.unavailableFile`, `home.rowFailed`, `home.emptyTitle`,
`home.emptyText`, `home.emptyAdminHint`. The one Continue watching section
adds `nav.resume`, `resume.title`, `resume.filterAll/Library/Catalog` and
`resume.emptyAll/Library/CatalogTitle/Text`. Reuse equivalent existing keys first:
`library.showAll`, `library.showInLibrary`, `downloads.retry` and the
`downloads.status.*` labels.

## Tests

Functional gates, at the domain layer first (copy the two-account harness in
`server/src/routes/personal.test.ts`): two accounts, and an administrator's
ownership; a revoked library; a revoked addon, covering stored catalogue progress
as well as markers; the same show in local and catalogue records; an unknown
identity; a next episode against an unfinished episode; a missing completed file;
one source timing out; a queue mutation failing; an account switch during a
fetch; each Show all target; forgetting a merged card without losing unrelated
progress; a total that is exact only when it was computed over the eligible set.

Client: the pure queue and identity logic, with the network mocked at the
boundary.

End to end, three journeys: two accounts see only their own rows; a finished
download becomes a playable Ready to play card; Continue watching resumes at the
stored position. Add Home and the More menu to the view lists in
`invariants.spec.ts` and `accessibility.spec.ts`, and replace the index-based
Settings lookup in `locales.spec.ts` with a name-based one, since the navigation
changes under it.

Visual and accessibility checks run once, after the functional gates are stable,
across the viewport matrix above plus the existing WebKit landscape project: 44 px
targets including Show all and the title of a queue card, the phone bar staying
`68px` plus the safe area, keyboard access as the roving shelf above, More focus,
Escape and dismissal when the breakpoint changes, long German and Czech labels
on two lines inside the five slots, 200% zoom landing on the band its CSS
viewport selects, a 1280×450 window keeping every destination, safe areas, no
page-level horizontal overflow, a vertical wheel over a shelf scrolling the
page, restored offsets after playback, rotation and a breakpoint resize, and
the busy, empty, partial, failed and revoked states.

## Slices

All six slices have shipped. 6 (row order, visibility and extra feeds) landed as
the personal `homeLayout` setting below.

0. **Compact navigation with More.** Its own PR: the five-slot navigation for
   phones and short landscape, the wide-short and medium-landscape chrome, the
   labelled tablet rail, the More sheet and menu, and the updated layout tests.
   It fixes today's squeeze and changes chrome for everyone, so it does not
   travel with Home. The phone bar keeps its current outer height.
1. **Home shell and Downloads.** The view, the queue row from existing client
   state with the owner filter, and the type additions. No new server code.
2. **Continue watching.** Fix stored-addon visibility first. Then either the
   server identity contract and unified list, or labelled In library and In
   catalogue groups and truthful action labels.
3. **Ready to play.** `GET /api/home`, the resolved row, its full-list route and a
   refresh when a job completes.
4. **Favourites**, and optionally a New episodes row beneath it.
5. **Recently added.** A write-once first-seen index written by the scan walk
   (`library/seen.json`), remapped on move and rename, with entries that predate
   it left out.
6. **Order, visibility and extra feeds.** Owner-gated; shipped. Each account's
   `homeLayout` orders and hides its rows and adds feeds of its own, on top of the
   instance's Show on Home and catalogue defaults. A landing view stays an open
   question (see below); the layout does not choose it.

## Open questions for the owner

- A catalogue star is not filtered by which addons the account may use: the
  watchlist stores no addon key. Left as it is until the storage changes.
- Should Home ever be the landing view? Recommended: no, until slice 6 and then
  only as an opt-in.
- Cancel on a queue card? Recommended: no, cancel stays in Downloads.
- A `homeTileShape` setting, default landscape, forced to landscape on a short
  screen. Recommended; the alternative is a fixed 16:9, which is simpler.
- Should Continue watching ship with the full identity contract, or with the two
  labelled groups first? The groups are smaller and honest; the contract gives
  the merged row the mockups show.
