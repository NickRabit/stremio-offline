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
(`trigger && !trigger.wide`) the detail gets `.has-poster` and renders
`button.detail-poster` (image plus the picture count) before `.detail-main`.

- Container at least 1000 px wide: two columns,
  `clamp(140px, calc(100cqw - 866px), 220px)` and the rest. 866 px is the
  action row's natural width plus the column gap, so the row never wraps; the
  poster shrinks before it does.
- Narrower: no column. `button.detail-heading-poster` inside the hero copy
  (`.detail-heading > .detail-heading-poster + .detail-heading-text`) stands
  beside the title, the facts and the ratings. The title is level with the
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

## Slice 1 -- web, next

Implementer: DeepSeek through ai-team, task id `DETAIL-CARDS-1`. Cold review of
the finished branch: Grok, read-only, fresh context.

1. Episode cards in the other full details:
   - Remote libraries (`RemoteLibraryBrowser`, the `EpisodePicker` built from
     `pickerEpisodes`): `still` from `RemoteItem.wide`, `overview` from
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

## How to continue

- Branch: `feature/detail-poster-episode-cards`, PR A. The owner wants one push
  per finished round, not per tweak (CI minutes).
- ai-team task files live only on the owner's machine, in the main checkout:
  `.ai-team/tasks/<ID>/` (specification, implementation reports, gates, review).
  This document is the shared record; copy each slice's outcome here.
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

## Next step

PR A: wait for green CI on the e2e fix; retry the second model's cold review
of the branch (read-only; the brief is kept with the task files); look at a
remote-library and a local-library series by hand (cards, spoilers); then
screenshots of the full detail at desktop, tablet and phone, the version bump
from fresh `origin/main`, the screenshot-baseline workflow on the branch, and
the PR marked ready. After that PR B (unwatched count badge).
