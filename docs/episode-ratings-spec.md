# Episode ratings and season posters

Status: implemented in 0.7.209 (roadmap row *Episode ratings and season posters*, rechecked
on 2026-12-03). Builds on [title-detail-spec.md](title-detail-spec.md).

## Goal

In the full title detail of a series, each episode shows its rating, and each
season choice shows that season's own poster. A viewer can see at a glance
which episodes are worth it and recognise a season by its artwork, as in
NuvioTV 1.2.

Both come from TMDB. Without a TMDB key nothing changes.

## What comparable apps do (checked 2026-12-07)

| App | Episode rating | Season poster |
| --- | --- | --- |
| NuvioTV 1.2 (Android TV) | TMDB rating on each episode card. Titles, images and ratings from TMDB are matched to the right episode even when the addon splits seasons differently (anime). | Season tabs with the season's own poster. |
| NuvioWeb | IMDb episode ratings on the detail cards, specials (season 0) included. A fork adds a setting: show, hide on unwatched episodes, hide. | — |
| Stremio (Web 6.1, TV) | None. Episode list with still, date and synopsis. | None; a plain season choice. |
| Jellyfin web | Only the stored community rating, in list view and the episode page; not on cards. A community script adds an IMDb heatmap. | Season cards with their own poster on the series page. |
| Plex | TMDB or TVDB episode ratings in the episode page; IMDb episode ratings are not offered because IMDb numbers episodes differently. | Season posters in the season row. |

Lessons taken over:

- **TMDB is the realistic source.** IMDb episode ratings need IMDb's own
  dataset and a matching step, and IMDb numbering often differs from TMDB.
  Plex declined it for that reason.
- **A wrong rating is worse than none.** NuvioTV had to fix ratings shown on the
  wrong episode when the addon numbers differently from TMDB. This spec checks
  every match and drops it when unsure.
- **A rating can be a spoiler.** A 9.8 says something big happens. NuvioWeb's
  fork offers hiding ratings on unwatched episodes; here the existing
  per-account `hideSpoilers` setting covers it.

## What exists today

| Piece | Where | What matters here |
| --- | --- | --- |
| Episode list, web full detail | `web/src/EpisodePicker.tsx`, used by `CatalogueTitleDetail.tsx`, `RemoteLibraryBrowser.tsx` and the catalogue detail branch of `App.tsx` | A `<select>` for the season and a text list: number, title, arrow. No still, no rating. |
| Episode list, web catalogue side panel | Inline in `App.tsx` (`selected.videos`, the `episode-list` block) | **Must not change** (owner rule: the side panel stays as it is). |
| Episode rows, Android TV | `android-tv/.../ui/detail/SeriesRows.kt` (`SeasonTab`, `WideCard`), called from `CatalogDetailScreen.kt` | Text season tabs; episode cards with the still, progress and `hideSpoilers` blur. |
| Episodes data | Addon meta `videos` (Cinemeta for most series): `season`, `episode`, `released`, `thumbnail`, `overview` | Cinemeta also sends a `rating` string, but it is not IMDb's, is `"0"` for many series (Chernobyl, Wednesday) and is not used. |
| TMDB season request | `tmdbSeasonAirDates` in `server/src/tmdb.ts` | Already calls `/tv/{id}/season/{n}` and keeps only `air_date`, in a memory cache of 500 seasons for 6 hours. |
| TMDB series request | `tmdbTitleExtras` in `server/src/tmdb.ts`, cached by `server/src/title-extras.ts` (memory and disk) | One `/tv/{id}` request with appended sections. Its answer already contains `seasons[]` with `season_number` and `poster_path`; they are discarded. |
| Extras route | `GET /api/meta/:type/:id/extras` in `server/src/routes/catalog.ts` | In `USER_ALLOWED`, not in the child lists. |
| Spoiler setting | `UserPrefs.hideSpoilers` (`server/src/store.ts`) | Today blurs the stills of unwatched episodes on Android TV. |

## Decisions

1. **Source: TMDB only.** The episode rating is TMDB's `vote_average` with its
   `vote_count`; the season poster is TMDB's `poster_path` of that season. No
   Cinemeta, Jellyfin or Emby rating is mixed into the same list. Jellyfin and
   Emby titles get both through their catalogue identity, as their other extras
   do.

2. **Season posters ride on the extras request.** `tmdbTitleExtras` keeps the
   `seasons[]` it already receives. `TitleExtras` gains

   ```ts
   seasons?: Array<{ season: number; poster?: string; episodes?: number }>;
   ```

   `poster` is a `tmdbImage(path, "w342")` link, `episodes` the season's
   `episode_count`. Season 0 is kept when TMDB has it. No new TMDB request.
   The disk cache of title extras accepts an entry without `seasons` (written
   by an older version) and does not rewrite it only to add them: the field
   appears at the entry's next ordinary refresh. This keeps NAS disk writes at
   today's level.

3. **Episode ratings come per season, on demand.** A new route

   ```
   GET /api/meta/series/:id/seasons/:season/ratings
   → {
       episodes: Array<{ episode: number; airDate: string | null; tmdbEpisodeId: number; rating: number; votes: number }>;
       seasonAirDates: Array<{ episode: number; airDate: string }>;
     }
   ```

   reads the season through the same request and cache as
   `tmdbSeasonAirDates`. That cache entry grows from an air date per episode
   to `{ tmdbEpisodeId, airDate, rating, votes }`, so the follow check and the detail share
   one TMDB request. The
   shared loader accepts season 0 for specials. The follow check keeps its
   existing selection of regular seasons. Memory only, no disk.

   - The client asks for the season on screen, and for the next one when the
     viewer moves to it. It never asks for every season at once.
   - Each rating row includes the TMDB episode ID and `airDate` as a calendar date
     (`YYYY-MM-DD`) or `null` when absent or invalid.
   - `rating` is rounded to one decimal. An episode with fewer than **5**
     votes is left out; a handful of votes says nothing.
   - Without a TMDB key, or for a title TMDB does not know, the answer is
     `{ episodes: [], seasonAirDates: [] }` with 200, not an error.
   - The route goes into `USER_ALLOWED` in `server/src/roles.ts` next to the
     extras route. Child accounts do not get it, as they do not get extras.

4. **Only a checked match is shown.** Addon numbering and TMDB numbering do not
   always agree (anime, split or merged seasons, specials). The client joins
   the provider's episodes to the TMDB rows by season and episode number. Apply
   the following checks on both web and Android TV before displaying ratings.

   - If the provider supplies an explicit TMDB **episode** ID, it must match
     `tmdbEpisodeId`. A series ID or a provider ID derived from season and
     episode numbers cannot confirm identity.
   - If both dates are valid and differ by more than two calendar days, drop
     the rating. With an absent or invalid date on either side, require a
     matching TMDB episode ID.
   - For date-only confirmation, the two dates must identify a unique pair.
     On each side, check the entire season for another episode airing within
     two calendar days of the other side's date. If either side has another
     candidate, require a matching TMDB episode ID. The response includes
     `seasonAirDates` from all dated TMDB episodes, including those below
     the vote floor, so both clients can perform this check. Reordered episodes
     released together stay unrated unless their IDs confirm the pairing.
   - **Whole-season releases.** A streaming season often airs every episode on
     the same day, so dates cannot tell its episodes apart and the rule above
     would leave the whole season unrated. Such a season is confirmed by its
     shape instead: when the provider's season and TMDB's season list the same
     episode numbers (every number on one side exists on the other, and the
     counts are equal) and every dated pair is within two calendar days, the
     number match counts as confirmed for every episode of that season. A
     season whose numbers or counts differ falls back to the rules above.
   - If more than half of the season's number-matched rating rows fail these
     checks, hide every rating in that season. Apply spoiler preferences after
     counting matches.

5. **Spoilers.** With `hideSpoilers` on, an episode that is neither finished
   nor started shows no rating, on every client. Episodes already watched keep
   theirs. No new setting.

6. **Where it is drawn.**

   *Web and desktop, full detail only* (`EpisodePicker`):
   - Each episode row gets the rating at its right end, before the arrow:
     a small star and the number (`★ 8.4`), muted text, with
     `title="TMDB · 1 234 votes"`. No rating, no space taken.
   - The season `<select>` is replaced by a row of season tiles when TMDB
     gave posters: a small poster (about 56 px wide), the season name under it,
     the current one outlined in the accent colour. The row scrolls
     sideways. A season without a poster gets a plain tile with its number.
     Without any poster (no TMDB key), the `<select>` stays as today.
   - The **season download** and **whole show** buttons stay beside the season
     choice, unchanged.
   - The catalogue **side panel** is not touched: no rating, no season tiles.
   - Since 0.9.12 the details of the own library and of Jellyfin, Emby and Plex
     draw both the same way for a series with a known IMDb or TMDB number. The
     ratings are matched against the whole catalogue season, never only against
     the episodes the library holds, and then looked up by season and episode.
     An episode the media server knows under another TMDB id gets no rating.

   *Android TV* (`SeriesRows.kt`):
   - The episode card's caption line ends with the rating (`★ 8.4`).
   - `SeasonTab` becomes a small poster tab (poster above, name below) when the
     season has a poster; the current season keeps its accent mark and the
     focused one its fill. Without posters the text tabs stay as today.
   - New state lives in a holder or a separate composable, not in
     `CatalogDetailScreen` itself: that composable is at ART's register
     limit, and growing it passes the JVM tests but fails with `VerifyError`
     on a device. The APK must be started on the emulator before merge.

7. **Accessibility and translation.** The rating reads as
   "Rating 8.4 out of 10, TMDB" to a screen reader. New strings go into all
   ten web catalogues; the TV takes them through `strings.keys` and
   `npm run android:strings`, never by editing `res` by hand.

## Out of scope

- IMDb, Rotten Tomatoes or Trakt episode ratings (belongs to *More ratings*
  through MDBList, later).
- Ratings or season posters in the catalogue side panel, on Home cards, in
  the web player's Up next card or in the Samsung TV addon.
- The local-library series view without a catalogue identity
  (`LocalSeriesDetail.tsx`): it has no TMDB series id to ask with.
- Sorting or filtering episodes by rating; a rating heatmap.

## Delivery

One branch and one pull request, in slices (screenshots and visual checks once,
at the end):

1. **Server**: `seasons` in extras, the season cache with rating and votes, the
   ratings route with its role rule. Tests: a season with mixed vote counts,
   no TMDB key, unknown title, a cached season read once for both the follow
   check and the route, an older disk entry without `seasons`,
   season 0 returning a rated special, dated and undated response rows, an
   overlapping date on a below-threshold episode, and a non-admin account reaching
   the route (403 before the rule is added).
2. **Web**: ratings in `EpisodePicker`, season tiles, the date check, the
   spoiler rule. Tests that fail on today's code: a rating on a matched
   episode, none on a mismatched date, none on a season that mostly fails,
   none under `hideSpoilers` for an unwatched episode, the `<select>` kept
   without posters, and the side panel's episode list unchanged. On both clients,
   test a missing date on either side and reordered same-day releases: show
   the rating only with a matching TMDB episode ID. Also cover a conflicting
   ID, a unique date within tolerance, and a matched season 0 special.
3. **Android TV**: the same on `SeriesRows`, and the rating on the player's
   Up next card. Robolectric tests for the rating
   text and the poster tab, then a D-pad walk on the API 31 and API 34 TV
   emulators: move along the season tabs, down into the episodes, back up.
4. **Docs**: [Title detail](title-detail-spec.md), the roadmap row moved to
   *Implemented*, and a patch version bump.

## Owner decisions (2026-12-07)

1. The web replaces the season dropdown with season tiles when TMDB has
   posters (decision 6).
2. Episodes with fewer than 5 votes show no rating (decision 3).
3. The rating also appears in the Android TV player: the Up next card shows
   the next episode's rating beside its title, under the same match and
   spoiler rules. The TV player has no episode list of its own, so the card
   is the one place it applies.
