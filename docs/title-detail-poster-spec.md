# Title detail: poster column and episode cards

This document is the contract and the running log for a chain of changes to
the full title detail and the library grid. It is written so that any agent can
pick the work up where it stopped: read **Progress log** and **Next step**
first.

## Goal

- The full title detail shows the title's poster beside the title, the facts and
  the actions, the way a media library presents a title, instead of a small
  gallery tile in the corner.
- A series lists its episodes as cards: a frame from the episode, the code, the
  title, two lines of synopsis and the facts as chips.
- The phone layout of the detail stops breaking: facts split inside a value,
  a hole in the chosen-episode card, a full-width orange "Watched" bar.
- Later: an unwatched-episode count on series posters, quality chips on library
  posters and episode cards, library filters by resolution and audio language,
  and the poster beside the title on Android TV.

## Constraints (owner decisions, do not re-open)

- The catalogue's side panel (click a poster in the catalogue grid, sources
  beside it) stays as it is. Only the full detail changes.
- The split buttons (Play ▾, To library ▾), start over, watched, save to device
  and the row naming the source that will play keep their place, size and
  layout. The poster column must never wrap or shrink the action row; the
  poster gives way first.
- Trailer, Favourite and Add to list stay both in the hero's top row and in the
  action row under Play.
- The season and whole-series download buttons stay in the episode header.
- Picking an episode selects it in place (Play, the chosen-episode card and the
  source row follow it); it never navigates to a page of its own.
- With "hide spoilers" on, an episode the viewer has neither watched nor started
  shows no frame and no synopsis, in the card list as in the chosen-episode card.
- Every new user-visible string goes into all ten web catalogues
  (`web/src/i18n/{en,cs,sk,de,es,fr,it,pl,ptBR,ru}.ts`).
- Docs, commits, pull requests, tests and comments describe the design on its
  own terms. They name no other product or service as its source.

## Pull requests

| PR | Content | Status |
| --- | --- | --- |
| A | Slices 0 and 1: poster column, episode cards in every full detail, phone fixes, tests | open (this document's PR) |
| B | Unwatched-episode count on series posters | not started |
| C | Quality summary per file and remote item; chips on posters and episode cards; library filters | not started |
| D | Android TV: poster beside the title in the catalogue detail | not started |

B, C and D are separate PRs, one after another, each merged before the next
starts unless the owner says otherwise.

## Slice 0 -- web, done (commit on this branch)

Files: `web/src/LibraryTitleDetail.tsx`, `web/src/EpisodePicker.tsx`,
`web/src/CatalogueTitleDetail.tsx`, `web/src/TitleExtras.tsx`,
`web/src/style.css`, `web/src/CatalogueTitleDetail.test.tsx`.

**Poster column.** `LibraryTitleDetail` wraps the top block (hero, chosen-episode
card, hints, saved position, actions, source box) in
`.detail-top > .detail-top-grid > .detail-main`. `.detail-top` is the size
container `detail-top`. When the gallery trigger is a portrait picture
(`trigger && !trigger.wide`) the detail gets `.has-poster`. The chips and
actions span the full width above both columns. A wrapped chip row pushes
the title and poster down together.

- At least 1000 px wide, the title and controls occupy the left column.
  The right column holds `button.detail-poster` and measures
  `clamp(140px, calc(100cqw - 866px), 220px)`. The 866 px allowance covers
  the action row and the column gap.
- Below 1000 px, `button.detail-heading-poster` sits to the right of the
  title, facts and ratings. The title is level with the
  poster's top edge and the ratings sit on its bottom edge. A title longer than
  28 characters gets `.long-title` and a smaller size under 520 px.
- Both posters open the same gallery as the old corner tile. With a poster the
  corner tile (`.gallery-open`) is hidden at every width, and so is the phone's
  "N pictures" pill. A detail whose only picture is wide (no poster) keeps the
  corner tile as before.
- Every `.library-title-detail>.X` rule was rewritten to
  `:is(.library-title-detail,.detail-main)>.X` so the moved children keep their
  styles.

**Episode cards.** `EpisodePicker` takes `cards?: boolean` and
`PickerEpisode.still` / `PickerEpisode.overview`. With `cards` each episode is
`button.episode-card-row`: `.episode-row-still` (frame, or the code when there
is none, and the progress bar), `.episode-row-code`, the title, a two-line
`.episode-row-overview`, and `.episode-row-chips` with `.episode-length`,
`.episode-rating` and a watched chip carrying `svg.episode-watched`. The class
names match the compact row's on purpose, so tests and styles that look for
them keep working. `CatalogueTitleDetail` passes `cards`, the video's
`thumbnail` and `overview` (a translated overview from the season texts when
there is one), and leaves both out under the spoiler rule above.

**Phone fixes.**
- Facts line: `LibraryTitleDetail` splits a string `facts` on ` · ` into
  `span.meta-fact` pieces (nowrap); the dot stays with the fact before it.
- Next-episode line: the date is `span.next-episode-date` (nowrap).
- Chosen-episode card on a phone: the frame sits beside the title and facts,
  the synopsis spans the card under them.
- Watched menu in the episode header: a quiet button with a chevron (it opens a
  menu, it is not a state); on a phone it shares the row with the season
  select instead of a full-width bar.
- The ratings row no longer has a negative margin beside the heading poster.

## Slice 1 -- web, done

Implementer: DeepSeek through ai-team, task id `DETAIL-CARDS-1`. Cold review of
the finished branch: Grok, read-only, fresh context.

1. Episode cards in the other full details:
   - Remote libraries (`RemoteLibraryBrowser`, the `EpisodePicker` built from
     `pickerEpisodes`): `still` from `RemoteItem.wide ?? RemoteItem.poster`, `overview` from
     `RemoteItem.overview` (skip it when it equals the episode name), `cards`
     on.
   - Local library series (`App.tsx`, the `EpisodePicker` passed as
     `episodes` to `LocalLibraryDetail`): `still` from `BrowseFile.wide`,
     `overview` from `BrowseFile.description` (skip when equal to the episode
     name; the list does not know the series synopsis, the chosen-episode card
     still drops that one), progress from `BrowseFile.progress`, `cards` on.
   - Both under the same spoiler rule when the host has a hide-spoilers setting
     and a started/watched answer; where a host has none, show both.
2. Tests for slice 0 and for 1, each one failing on `origin/main` first:
   poster column and heading poster render and open the gallery; no poster and
   the corner tile stays for a wide-only gallery; cards render frame, synopsis
   and chips; spoiler rule hides frame and synopsis; `meta-fact` pieces keep
   `textContent` unchanged; watched-menu button keeps its accessible name.
3. Long seasons: cards render every episode of the active season with lazy
   images. Measure a 170-episode season (one season of a long anime in the
   catalogue) for scroll and render cost; if it is slow, propose (do not build)
   paging in the report.

Out of scope for slice 1: per-episode quality chips (PR C), anything on TV.

## PR B -- unwatched count on series posters (to specify)

Known: library tiles draw `i.browse-badge` with the file count
(`web/src/library-tile.tsx`, `App.tsx` series and collection tiles); the remote
browser draws a "watched" badge from `RemoteItemState.watched`. Open questions
for the specification: where the per-series unwatched count comes from for a
local series (watch marks by season/episode) and for a remote series (the
provider's unplayed count, if the server projects it), and whether the badge
replaces the file count or sits in the other corner.

## PR C -- quality summary, chips and filters (to specify)

Known: neither `LibraryFile`/`BrowseFile` nor `RemoteItem` carries resolution,
audio or subtitle languages in a listing; the detail's source box reads them on
demand (`inspect`). PR C needs a bounded summary per local file (stored with
the scan, written only when it changes, see the NAS write rules) and per remote
item (projected from the provider's media streams), then:

- chips on library posters (for example `4K`, `CZ audio`);
- chips on episode cards, showing only what differs from the season's usual
  value, never the same chips on every row;
- library filters by resolution and by audio language.

## PR D -- Android TV poster (to specify)

`CatalogDetailScreen` sits at ART's method register limit
(`docs/android-tv-development.md`, `VerifyError` only on a device): the poster
goes into a new composable in its own file, called with as few arguments as
possible. TV episode rows already show frames (`SeriesRows.kt`). Verify on the
API 28, 31 and 34 emulators and the owner's Philips TV profile (minSdk 24).

## Design reference

What the owner approved, with the values that came out of the review rounds.
Change none of it without asking.

### Full detail, wide (container `detail-top` >= 1000 px)

```
+--------------------------------------------------------------------------+
| [SERIES] [trailer] [IMDb] [TMDB] ...                          [i] [x]   | chip row, full width
| Title                                                       +----------+ |
| 2017-2026 · Drama · 25 min                                  |          | |
| IMDb 8.1  TMDB 8.0                                          |  poster  | |
| Two-line synopsis, max 760 px wide ... more                 | 140-220  | |
| Next episode 01x05 on 19. 12. 2026                          |   px     | |
| [01x04 chosen-episode card                       ]          |  (2:3)   | |
| [Play v] [To library v] [start over] [watched] [*][+]...    +----------+ |
| source that will play ...                                     [img] 18   |
| Season [1 v]  [Watched v]                     [Season ⇩] [Series ⇩]      | full width again
| +---------+ 01x01  Title                                                 |
| |  frame  | Synopsis line one                                            |
| |  160px  | synopsis line two...                                         |
| +---------+ [24 min] [★ 7.8] [✓ Watched]                                 |
| ...                                                                      |
| Cast, similar titles, ... unchanged                                      |
+--------------------------------------------------------------------------+
```

- The right column starts level with the title, 20 px below the full chip row.
  Poster column width `clamp(140px, calc(100cqw - 866px), 220px)`, column gap
  24 px. 2:3, 12 px corners, a soft shadow, accent border and a 2 px lift on hover or
  focus; the picture count in small muted type under it
  (`gallery.stillCount`). The whole poster is one button that opens the
  gallery.
- The backdrop stays behind everything; the gradient on the left is darker
  than before (`.library-title-detail.has-poster::before`) so the synopsis
  reads on a light backdrop. The synopsis is capped at 760 px.
- Episode card: a dark rounded card (12 px), frame column 160 px (16:9,
  `object-fit: cover`, 8 px corners), the code in the frame when there is no
  picture, a 3 px accent progress bar along the frame's bottom edge. The code
  in small bold accent type above the title, the title on one line, synopsis
  muted and clamped to two lines, chips small, outlined and muted. The chosen
  card keeps the list's existing selected style. Frames load lazily; a broken frame hides
  itself.
- Cast, similar titles and the rest below are unchanged (owner: "fine as they
  are").

### Full detail, narrower (container < 1000 px: tablet portrait, phone, narrow window)

```
+-------------------------------------+
| [SERIES] [trailer] [IMDb] ...   [x] |
|                                     |  14 px gap
| Title (top-aligned)       +-------+ |
| 2017-2026 · Drama ·       |poster | |  facts break only between facts
| 25 min                    |88-150 | |
|                           |  px   | |
| IMDb 8.1  TMDB 8.0        |   [18]| |  ratings on the poster's bottom edge
|                           +-------+ |
| Synopsis, full width ... more       |
| Next episode 01x05 on               |
| 19. 12. 2026                        |  date never split
| [frame] 01x04 Title                 |  chosen-episode card: frame beside
|         24 min · ★ 7.8              |  the title, synopsis under both
| Synopsis of the chosen episode ...  |
| [Play v] [To library v]             |
| [start over] [watched] [*] [+] ...  |
| [Season 1          v] [Watched v]   |  quiet menu button beside the select
| [Season ⇩]  [Series ⇩]              |
| [frame 112px] 01x01 Title ...       |
+-------------------------------------+
```

- Heading poster width `clamp(88px, 24cqw, 150px)`, gap 16 px, 14 px below the
  chip row (owner: the chips must not touch the poster). The picture count is a
  small badge in the poster's bottom-right corner; the separate "N pictures"
  pill is gone.
- Title aligned to the poster's top edge (`line-height: 1.1`), ratings pushed to
  its bottom edge (`margin-top: auto`), all text left-aligned. Under 520 px the
  title is 24 px, a title over 28 characters 19 px; a long title may run below
  the poster's bottom edge, the poster stays at the top.
- The ratings row keeps no negative margin (it used to overflow into the
  poster). Checked at 390 and 360 px wide.
- "Watched" in the episode header is a neutral button with a green check and a
  muted chevron, accent only on hover or while open. It used to be a
  full-width orange bar that read like a state rather than a menu.

### Rejected or deliberately left out

- Text-only action buttons, database links with their numeric ids, a numbered
  list of creators: not taken.
- Per-episode quality chips are PR C, and only for libraries whose files are
  known; the catalogue does not know quality before sources load.

## Handoff notes

- **State.** PR A on `feature/detail-poster-episode-cards`:
  slice 0, slice 1, the e2e fix, image recovery, spoiler protection and this document.
- **What is left on PR A**: see **Next step**.
- **Traps found so far.**
  - `.detail-top` is a size container (`container-type: inline-size`). A size
    container is the containing block for `position: fixed` descendants, so a
    new overlay rendered inside the detail's top block must be portalled to
    `document.body`. The existing dialogs reached from there were checked and
    are fine.
  - Any new CSS for a child of the detail's top block must use
    `:is(.library-title-detail,.detail-main)>`; a plain
    `.library-title-detail>` no longer reaches it.
  - e2e tests that wait for `.gallery-open` fail whenever a poster exists; look
    for `:is(.detail-poster, .detail-heading-poster, .gallery-open):visible`.
  - The server unit suite fails two `tls-key-exchange` tests on a machine with
    Node 22 (no hybrid post-quantum group). CI runs Node 24 and passes; it is
    not caused by this work.
  - Selected e2e specs can be run in Docker the way `test:e2e:docker` does it,
    with spec paths after `npx playwright test`; a full run takes ten minutes.
  - The local-library series path lives in `App.tsx` and has no unit harness;
    check it by hand on a library with a scanned series.
- **Workers.** DeepSeek through the ai-team scripts implements. The second
  model for cold reviews is Grok, read-only; on macOS there is no `timeout`
  command, so bound the run another way, and expect the provider to refuse
  with a capacity error at busy times: retry later rather than in a loop. GPT is
  not used on this chain.
- **Owner preferences.** Talk to the owner in Czech. Keep rounds local and push
  once per finished round. One PR for all of A; ask before marking it ready
  only if something in the design changed.

## How to continue

- Branch: `feature/detail-poster-episode-cards`, PR A. Start from
  `origin/feature/detail-poster-episode-cards`, not from a local copy of the
  branch (older worktrees may hold a stale one).
- ai-team task files live only on the owner's machine, in the main checkout:
  `.ai-team/tasks/<ID>/` (specification, implementation reports, gates, review,
  design screenshots and the screenshot scripts). This document is the shared
  record; copy each slice's outcome here.
- Local preview without the owner's data: a throwaway server from the branch's
  `server/dist` on port 8080 with an empty `DATA_DIR`, and `vite` from the
  branch's `web` on another port (it proxies `/api` to 8080). Cinemeta is
  installed on first boot, which gives posters, frames and synopses. There is
  no stream addon, so no source row appears.
- Screenshots: headless Chrome through Playwright (`channel: "chrome"`; the
  bundled Chromium revision may not match), at 1920, 1440, 900, 768, 390 and 360
  px wide, series and film, before and after.

## Progress log

- **2026-12-17** -- Slice 0 built and checked by hand at 1920, 1440, 900, 768,
  390 and 360 px on a series with a 170-episode season and on films with short
  and long titles. Web unit suite green (191 files, 2843 tests). Owner approved
  the poster column, the episode cards, the phone heading poster and the phone
  fixes; asked for slices B to D as separate PRs, implementers DeepSeek and
  Grok, no GPT.

- **2026-12-17** -- Slice 1 (`DETAIL-CARDS-1`) implemented by DeepSeek in one
  round: remote and local library details render episode cards with the
  spoiler rule (remote reads `hideSpoilers` from a new prop and the stored item
  state; local reads the watch marks and the file's progress). Tests added for
  slices 0 and 1; the eight behaviour tests fail on `origin/main`. The local
  path in `App.tsx` has no unit harness and is checked by hand.
- **2026-12-17** -- CI on the first push failed four e2e tests that looked for
  the corner tile the poster replaced (`layout/catalogue-detail.spec.ts` chips
  test, `remote-library.spec.ts` actions alignment, two in
  `library-detail.spec.ts`). They now look for the visible poster and check
  only one shows; the three spec files pass in Docker (327 passed, two
  unrelated flakes). Checked by hand that the Follow and Add-to-list dialogs
  opened from inside `.detail-top` still cover the whole viewport (the
  `container-type` on `.detail-top` does not trap them). The cold review by a
  second model was attempted twice and failed on the provider's capacity
  before it produced findings; retry it before the PR is marked ready.

- **2026-12-18** -- Matched the three missing catalogue stills to HTTP 404
  responses in the image cache logs. The other two stills in the season
  returned JPEGs. Both the list and the chosen card now show the code for a
  missing or broken image and restore a successful retry. An episode with
  only primary artwork also gets a frame in the remote list. The chosen
  episode follows the list's spoiler rule in local and remote libraries.
  The new regression tests failed before each fix.
- **2026-12-18** -- Checked a local series, Plex, Emby and the catalogue on
  an isolated preview with spoilers hidden and visible. Compared the same
  specials before and after at 1440, 768, 390 and 360 px and opened the
  gallery at each width. Kept the season selector readable on narrow phones
  and left the corner tile available without container queries. Fixed a
  pagination test that accidentally retried a failed page when scrolling
  and clicking triggered two requests. Ten consecutive Docker runs passed.
  Rebased onto main after the account changes and bumped to 0.7.272.

- **2026-12-18** -- The independent review confirmed the chosen-card spoiler
  defect. Restored the original-title and loading placeholder rules after
  the heading moved. The watched menu now follows the season selector in
  both the visual layout and keyboard order.

- **2026-12-18** -- Moved portrait artwork to the right below the full chip
  row, as approved. The layout test exposed 105 px reserved for the former
  corner tile at intermediate widths. Removed that reservation for portrait
  details. Verified the right edge, title alignment and gallery in Chrome at
  1920, 1440, 1280, 1024, 768, 390 and 360 px, plus local, Plex and Emby
  series on desktop and phone. Wide-only and missing artwork retain the
  original hero layout.

## Next step

PR A is ready for review. Check the latest CI results and wait for owner
approval to merge #1079. Start PR B (unwatched count badge) from the updated
main after A merges.
