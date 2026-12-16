# Agent task: addon-provided related titles

Read `AGENTS.md`, [title-detail-spec.md](title-detail-spec.md) and
[testing.md](testing.md) before editing. The other half of the contract lives
in the addon's own repository, in its related-titles task.

The work is split into three steps on **one branch and one pull request**:

1. [Server](#step-1-server): read, check and serve addon related titles.
2. [Web](#step-2-web): draw wide and square cards, end-to-end journey.
3. [Android TV](#step-3-android-tv): the same card shapes on TV.

Then the [delivery](#delivery) section, once for the whole branch. Every step
ends green on its own tests, gets a review (see Delivery) and is committed
before the next one starts. Nothing in this task waits for the addon: all
tests use a fake addon.

## Goal

An installed addon can provide the related titles shown on a title detail
without IMDb or TMDB identifiers. Web, desktop and Android TV draw the existing
related rail from that addon data. Selecting a card opens the target by its
opaque addon id and Back returns to the source title.

The addon supplies:

- standard `meta.links` for Stremio;
- a namespaced `meta.stremioOffline` extension with rich entries for this app.

This task consumes the extension only. It does not make Stremio or Nuvio render
rich cards.

## Wire contract v1

This is the same contract as in the addon's task.
Do not rename fields or change their meaning on one side only.

```json
{
  "stremioOffline": {
    "v": 1,
    "related": [
      {
        "type": "movie",
        "id": "mpa:example:r1.ab12cd.1234567",
        "key": "example:1234567",
        "name": "Example title",
        "year": "2025",
        "poster": "https://example.test/poster.jpg",
        "posterShape": "landscape"
      }
    ]
  }
}
```

- `v` is an integer. Unknown versions are ignored.
- `type` is `movie` or `series`.
- `id` is a full opaque addon id. The client never parses or constructs it.
- `key` is an optional addon-local stable identity for deduplication. The
  server scopes it by the supplying addon's key, so keys from different addons
  never collide.
- `videoId` is an optional full opaque id of one episode/video; when present,
  `type` is `series` and `id` is the show. **In this task every target opens
  at title level**: the server validates `videoId` but does not pass it to the
  clients. The first addon delivery (one source, movies only) never sends it.
  Episode targets are a later task, when a series source needs them.
- `name` is a non-empty string. `year` is an optional four-digit string.
  `poster` is an optional absolute `http` or `https` URL.
- `posterShape` is an optional `poster`, `square` or `landscape` value.
  Missing means `poster`. The first source's cards are `landscape`.
- Entry order is significant. At most 20 entries.
- The addon emits `stremio:///detail/...` links separately. This app never
  derives related cards from `meta.links`.

Ids are opaque strings and always go through `encodeURIComponent` at an HTTP
boundary.

**"Not a URL"** in this contract means: the value does not contain `://` and
does not start with `http:`, `https:`, `javascript:`, `data:`, `file:` or
`stremio:` (case-insensitive). A generic "has a scheme" test is wrong here:
every valid id of this addon starts with `mpa:`, which looks like a scheme.

**Excluding the current title** is the addon's job: only the addon knows that
`mpa:example:1234567` (legacy) and `mpa:example:r1.ab12cd.1234567`
(resolver) are the same video. The payload carries no key for the current title, so the server
only drops an entry whose `(type, id)` equals the title being shown, as a
defence. Do not invent a key for the current title on the server.

## Current code

- `titleExtras()` (`server/src/title-extras.ts`) fills `related` only from
  TMDB, so an opaque title without IMDb/TMDB gets no related row even when its
  addon supplies one. The web and TV rail, the Back stack and the secure-mode
  rewriting of related posters (`ImageProxy.rewriteExtras()`) already exist.
- `metadata()` (`server/src/addons.ts`) merges providers through
  `fillMissingMeta()`: the first provider that carries a field wins it, unknown
  fields survive, and the merged object no longer says who supplied what.
- `cachedMeta()` (`server/src/index.ts`) keys the cache by type, id, language
  and every allowed addon's key, enabled state and identity. Detail readings
  are also kept in `meta_stale` (`server/src/meta-stale.ts`); a partial
  reading is completed from the kept copy.
- `ImageProxy.rewriteMeta()` removes `links` and `website` but keeps every
  other unknown field, so today a raw `stremioOffline` would reach the client.
- The TV addon route (`routes/tv-addon.ts`) copies meta fields from an
  allowlist; the extension cannot leak there.

## Step 1: server

### Keep the extension with its provider

In `addonMetadata()`, when an addon's meta answer carries `stremioOffline`,
move it into **one** internal field that holds both the addon key and the raw
extension (for example `offlineRelated: { addon: addon.key, extension }`) and
delete `stremioOffline` from the object. Because it is one field,
`fillMissingMeta()` keeps payload and provider together: the first provider
that carries it owns it, and a later provider cannot be credited with an
earlier provider's payload. The field then survives the memory cache and
`meta_stale` unchanged.

A cache entry or kept copy from before this change has a bare
`stremioOffline` and no internal field: ignore it and use the TMDB path. Never
infer the provider from an id prefix.

### Never pass it to a client

Remove the internal field and `stremioOffline` in `rewriteMeta()` itself, next
to `links` and `website`, so every caller (`GET /api/meta/:type/:id`,
catalogue listings, search, Home) is covered, with secure mode on and off.
Search the server for other places that send a raw `MetaItem` to a client and
cover them too. Do not add the field to the TV addon allowlist.

### Check and normalize

Put the parser in a small server module with no Express dependency
(`server/src/addon-related.ts`). `titleExtras()` reads the internal field from
the raw meta it already gets from `deps.meta()`.

1. Ignore the whole extension when `v !== 1` or `related` is not an array.
2. Reject invalid entries one by one: unsupported `type`; empty `id`; `id` or
   `videoId` longer than 512 characters, a URL (see the contract) or
   containing a control character; `videoId` on a `movie`; `key` over 256
   characters; empty `name` or over 200; `year` not four digits; `poster` not
   an absolute `http`/`https` URL or over 2048; unknown `posterShape`.
3. Drop an entry whose `(type, id)` equals the current title.
4. Deduplicate by scoped `key` when present, otherwise by `(type, id)`. Keep
   the first occurrence and the source order.
5. Cap at 20.
6. Check that the supplying addon is still allowed for this viewer, enabled
   and `supports(addon, "meta", type, id)` for each target. Drop targets it
   does not claim. Do not fetch target metadata to draw the row.
7. Mark `inLibrary` per viewer with the existing `deps.copies()` lookup, as
   for TMDB related. It never enters a shared cache.

The client still receives `RelatedTitle` (`type`, `id`, `name`, `year`,
`poster`, `inLibrary`); `key` and `videoId` stay on the server.

### Rail shape

Add one optional field to `TitleExtras`: `relatedShape?: "landscape" |
"square"`. Set it only when the related row comes from the addon and every
entry left after step 5 has that same `posterShape`. Otherwise leave it out
and the clients keep today's 2:3 poster rail. One rail always has one shape:
cards of different heights in one row break D-pad focus on TV and the row
rhythm on web. Clients never see a per-entry shape.

### Replacement versus fallback

- A non-empty list after normalization owns the related row. Do not append
  TMDB recommendations to it.
- An absent, empty or wholly invalid list keeps today's TMDB behaviour.
- Cast, ratings, videos and the other TMDB extras are unaffected.
- `source` keeps its current meaning; do not reuse it for "related came from
  an addon".

### Artwork

Addon posters go through the existing `rewriteExtras()`, so secure mode never
returns the upstream URL. No client reaches the addon's poster host.

### NAS writes

The kept `meta_stale` copy now includes the extension and is rewritten only
when its JSON changes. Do not sort, shuffle or timestamp the entries on the
server; the addon guarantees a stable order.

### Step 1 tests

Each must fail on the current code:

- S1. A fake addon answers an opaque `mpa:` id with no IMDb/TMDB and extension
  v1: `/api/meta/:type/:id/extras` returns the cards in source order, with no
  TMDB key configured and no TMDB request made.
- S2. Normalization: two entries with different ids and the same `key` keep
  the first; an entry equal to the current `(type, id)` is dropped; invalid
  entries are dropped one by one (an id starting with `https:`, one with a
  control character, a five-digit year), while `mpa:…` ids pass; 25 entries
  become 20; `v: 2` is ignored.
- S3. Provenance: the first provider's extension wins; a second provider with
  another extension does not replace it or take its credit; a cache entry
  with a bare `stremioOffline` and no internal field gives TMDB related only.
- S4. A non-empty addon list replaces TMDB related; an empty or invalid one
  leaves TMDB related unchanged.
- S5. Two viewers with different library copies get different `inLibrary`
  marks from one shared metadata answer.
- S6. Secure mode returns the addon poster as the local image endpoint and the
  upstream URL appears nowhere in the response body.
- S7. Disabling the supplying addon removes its related row (no stale cards
  from the old cache key).
- S8. `GET /api/meta/:type/:id` and a catalogue listing never contain
  `stremioOffline` or the internal field, secure mode on and off.
- S9. `relatedShape` is `landscape` for an all-landscape list, absent for a
  mixed list and absent for TMDB related.

Existing TMDB related tests stay green.

## Step 2: web

- Add `relatedShape` to the web `TitleExtras` type. The related rail uses
  2:3 when it is absent, the card's wide aspect for `landscape` and 1:1 for
  `square`. Do not stretch or crop a wide thumbnail into 2:3. Missing or failed
  artwork keeps the existing title fallback; title/year under the card keep
  their layout.
- Navigation is unchanged: `openRelatedTitle()` already opens an opaque id
  and Back restores the source title and scroll position. Do not add IMDb/TMDB
  parsing or fallback.
- Check the rail at desktop and phone width; cards keep the rail height
  consistent with the other rails on the detail.

### Step 2 tests

- W1. Component test: a poster, a square and a landscape rail render with
  three distinct artwork ratios; clicking an opaque card opens it and Back
  returns to the first title.
- W2. One Playwright journey against a fake addon with only opaque ids and the
  extension: open a title with no TMDB key, see the addon cards, open one,
  return with Back. The fake addon serves real metadata and a stream for both
  titles.

## Step 3: Android TV

- Add `relatedShape` to `TitleExtrasDto`. The related card composable takes
  the shape and sizes its artwork the same way as web.
- Keep the shape decision in the card composable or a small helper, not as new
  branches in `CatalogDetail`. That composable is close to the ART register
  limit; a `VerifyError` there shows only on an emulator or device, never in
  Robolectric.
- Navigation is unchanged: the shell already opens a related target by its id
  and restores the source on Back. Do not add a second related UI.
- Strings, if any, come from the web i18n catalogues via `strings.keys`; run
  `lintDebug` before pushing.

### Step 3 tests

- T1. Compose/unit test: a landscape rail and a poster rail produce different
  card sizes; an opaque target reaches the shell navigation and Back restores
  the source title.
- T2. On the API 28, 31 and 34 TV/phone emulators: install the debug build,
  open a title whose addon sends landscape related, move through the rail with
  the D-pad, open a card, press Back.

## Do not

- Parse `stremioOffline` in a React component or Android composable.
- Use a custom `stremio-offline:///` scheme or register a new Android scheme.
  Android TV already reserves `stremiooffline` for Watch Next.
- Treat `meta.links` as the rich API.
- Call TMDB from a client.
- Pre-fetch stream lists or metadata for related targets.
- Cache viewer-specific `inLibrary`, grants or proxied poster URLs in shared
  metadata.
- Change the Stremio addon protocol or add Nuvio behaviour.
- Add a new API route. `GET /api/meta/:type/:id/extras` stays the single
  answer for web, desktop and TV, so no role allowlist change is needed.

## Delivery

- One branch off current `main`, one pull request for all three steps.
  Commit each step; push and open the pull request after step 3, so CI runs
  once on the whole change. Keep it rebased and conflict-free as `AGENTS.md`
  requires.
- After each step: its tests green, then a review of that step's diff by
  another agent in a fresh context, given the diff, this task and the test
  list, not the author's summary. Fix confirmed findings before the next step.
- At the end: `npm test`, `npm run test:e2e:docker` and the Docker/status
  checks from `AGENTS.md`; TV `testDebugUnitTest` and `lintDebug` on JDK 17.
- User-facing feature: bump the patch version once, with the workspace command
  from `AGENTS.md` (read `main`'s version and tags right before), then run
  `node scripts/check-versions.mjs`.
- Update [title-detail-spec.md](title-detail-spec.md): related titles may come
  from an addon extension, which then replaces TMDB related.
- Screenshots once at the end: web desktop, web phone width and the TV
  emulator, each with a landscape rail, plus one TMDB title to show the
  unchanged poster rail.
- Done when every test above passes, no existing related behaviour regressed,
  and everything works with the fake addon regardless of the addon repository.

## Known limitations, not in scope

- **Aliases.** The same video may exist under a legacy id and a resolver id.
  Library copies, progress, favourites and `inLibrary` are keyed by id, so a
  copy downloaded under one id is not marked on a card that carries the other.
- **Episode targets.** `videoId` is accepted and validated but not used; an
  episode target opens its show.
- **Offline.** A kept copy may still show addon cards while offline; opening
  one then degrades to the existing partial detail.

## Later: more addon rows on the detail (planned, not in this pull request)

Recorded so the v1 design leaves room for it; nothing here is built yet. Many
addon sources show more than a related list on a title page: the studio or
channel, the performers, sometimes a series or a playlist. The owner wants
each of those as its own row on the catalogue detail, with a way to see more
than the first page of videos. Several addons are expected to support it, so
the contract stays generic and source names stay out of this repository.

### Step 4a: analysis first

Before any code, a written analysis in this file, checked by another agent:

- **Client side.** Where extra rows sit on web and TV next to TMDB cast and
  related; how many rows the TV detail can carry without hurting D-pad
  navigation, and how each row stays its own composable (the detail is near the ART register limit that ends in a
  `VerifyError`, see [title-detail-spec.md](title-detail-spec.md)). Whether
  `PersonView` or the catalogue grid is the better "see all" target.
- **Catalogue extras.** `/api/catalog` passes only `search`, `skip` and
  `genre` today. A "see all" grid needs one more named extra, for example
  `studio=<value>` or `cast=<value>`, declared by the addon on a catalogue
  that requires it (`isRequired`), so the catalogue never shows on Home. Check
  how `requiredExtras`, Home catalogues, search scopes and the catalogue page
  cache key treat such a catalogue, and what the TV catalogue screen needs.
- **Traffic.** A title page usually names the studio and performers but does
  not list their videos. Rows that need another request load only when they
  scroll into view, never on opening the detail. Measure how many addon
  requests one detail visit makes with and without them.
- **Plain Stremio.** The same studio and performers as `meta.links`
  (categories such as "Cast" and a studio category) pointing at
  `stremio:///discover/...` of the filtered catalogue.

### Step 4b: contract v2 (sketch, to be settled by 4a)

```json
{
  "stremioOffline": {
    "v": 2,
    "related": [],
    "rows": [
      {
        "id": "studio",
        "kind": "studio",
        "title": "Example Studio",
        "items": [],
        "more": { "type": "movie", "catalog": "example-studio", "extra": { "studio": "example-studio" } }
      }
    ]
  }
}
```

- `kind` is `studio`, `cast` or `collection`; unknown kinds are ignored.
- A row carries either `items` (validated exactly like `related` entries) or
  only `more`, which the client loads lazily as the first catalogue page.
- `more` names a catalogue of the same addon; the server checks it is
  declared in that addon's manifest before using it. The last card of a row
  opens that catalogue as a grid with endless paging.
- At most a handful of rows (4a decides the number), each capped like
  `related`. `v: 1` answers keep working unchanged.

### Step 4c: implementation

Server (validation, lazy row endpoint or reuse of `/api/catalog`, the named
extra), web, then TV, as separate steps with the same review and test rules as
steps 1 to 3, tested against the fake addon only.
