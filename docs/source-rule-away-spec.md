# Source order outside the home network

Status: specification, 2026-12-20, reviewed once (Opus 5.5, fresh context).
Owner's request of 2026-12-19: outside the home network, prefer a smaller
source over converting a large one, with a second source rule for "away from
home" and a per-device override, the conversion staying as the fallback.

## What exists

- Playback ranks sources on the client by one **source order**: a rule
  (`rule:<profileId>`, a `template: "rules"` source profile) or a fixed order
  (`size-desc`, `size-asc`, `addon`). The server attaches every rule's verdict
  (`meets`, `unverified`, `breaks`) and rank to each listed row
  (`GET /api/streams/:type/:id`, `GET /api/local-streams/:type/:id`, remote
  library rows); it does not sort.
- The order comes from the account (`UserPrefs.streamSort`, normalized by
  `normalizeStreamSort` in `server/src/stream-sort.ts`, which always resolves
  to some order) unless the device overrides it: web
  `localStorage["device-stream-sort"]` (`web/src/device-stream-sort.ts`,
  `effectiveStreamSort`), TV `TvPreferences.deviceStreamSort`
  (`Streams.effectiveSort`).
- Play without a manual pick takes `pickDefaultStream(rows, ruleId, stableKey)`
  (web `web/src/streams.ts`; TV `Streams.pickDefaultStream`) over rows that are
  **already arranged** by the order: the remembered row, else the first row
  that meets the rule (or simply the first row under a fixed order), else the
  first unverified one, else a library copy. A row that breaks the rule is
  never picked by itself; with nothing left the viewer is asked to choose
  (web `catalogPlaybackChoice`, TV `Streams.needsSourceChoice`).
- The rule presets include **Smaller files** (`smaller`: 480p to 720p, at most
  1.5 GB an episode and 5 GB a film, smaller first).
- "Away" is decided only in `POST /api/playback`:
  `isAway(clientAddress, homeNetworks)` from `server/src/home-network.ts`,
  where an address that cannot be told counts as away. A client learns it only
  from `PlaybackDescriptor.limit` after playback has started.

## Decisions

### A second order for away from home

- New account preference `UserPrefs.streamSortAway?: string`. Absent means
  **the same as at home**: nothing changes for anyone until they choose. Its
  values are a fixed order or `rule:<id>`; never `recommended`.
- New device override, kept apart from the home one: web
  `localStorage["device-stream-sort-away"]`, TV
  `TvPreferences.deviceStreamSortAway`. Absent means "same as account".
- The order in force:

  ```
  at home: deviceHome ?? accountHome
  away:    deviceAway ?? accountAway ?? deviceHome ?? accountHome
  ```

  With no away choice at any level the away order is the home order, and the
  player behaves exactly as today.
- A rule that no longer exists is dropped wherever it is stored, which falls
  through to the next step of the chain, **never to the balanced preset**:
  - server: a separate `normalizeStreamSortAway(value, profiles): string |
    undefined` (rejects `recommended`, returns undefined for a missing rule,
    ignores `defaultRulesProfileId`); the read view, the export and the backup
    use it;
  - the profile delete handler deletes `streamSortAway` when it names the
    deleted profile (where `streamSort` is remapped to the fallback);
  - device storage: dropped once the loaded profile list proves it missing, as
    the home device override already is.
- Downloads to the library, follows and season downloads are unaffected. Every
  playback ranking reads the order in force: catalogue detail, catalogue panel,
  the player's source list, the next episode's pick, and a remote library
  title's versions (they stream through the NAS just the same).
- A **remembered** source (resuming a title on the version it was started on)
  still wins away: the saved position belongs to that version, and the bitrate
  cap converts it.

### Knowing where the device is

- New route `GET /api/network` answering `{ away: boolean }` with
  `cache-control: private, no-store`. It uses the decision of
  `POST /api/playback`, moved into one exported helper
  `requestIsAway(req, store): boolean` in `server/src/home-network.ts`
  (or a new module if the import graph asks for it) that both call.
- The same verdict rides on `GET /api/streams/:type/:id` and
  `GET /api/local-streams/:type/:id` as a response header `x-network: away` or
  `x-network: home`, so the state is fresh exactly when rows are ranked, at no
  extra request. Remote library rows that come through another route carry it
  too if they are listed by their own request.
- The route goes into every allowlist that holds `POST /playback`
  (`USER_ALLOWED`; the child lists derive from it through `rulesFor`), with
  the role tests that enumerate routes updated.
- The web asks `/api/network` once a session exists (start-up, sign-in,
  account switch), when the page becomes visible again, and on the `online`
  event, and takes every `x-network` header it receives. It keeps the last
  answer on a failure and starts as **home** until the first answer. The TV
  asks at start and when the app resumes, and reads the header too.

### The fallback

Away, when the away order differs from the home order, an automatic pick is:

1. the remembered row, as today;
2. under the away order: the first row that meets it, else the first
   unverified one (under a fixed away order, simply its first row);
3. otherwise the pick the **home** order would have made: the rows are
   arranged again by the home order (web `catalogSourceRows`/`arrangeStreams`,
   TV `Streams.sourceLists`) and `pickDefaultStream` runs on that arrangement
   with the home rule. Its own last resorts (library copy, choosing) stay as
   they are.

So "only 4K sources" against **Smaller files** plays what home would have
played, converted by the bitrate cap, instead of asking the viewer to choose.
The next episode follows the same steps (today `pickNextEpisodeStream` returns
nothing when no row meets the rule). A manual choice is never second-guessed.

### A late answer

When the order in force changes (the away state arrives or flips, or a setting
changes) while a list is open, the automatic pick is made again **unless the
viewer picked a row by hand** in that list. A sort the viewer chose in the
list's own menu also stays; only a list still on the default order follows the
new one.

### What the viewer sees

- Settings, Sources section, card "Order and file names", under the existing
  selects:
  - **Away from home** (account): "Same as at home" plus the orders;
  - **Away from home on this device**: "Same as account" plus the orders;
  - a line "This device is now at home" / "This device is now away from home",
    so a misconfigured proxy or a VPN address outside the home networks can be
    seen. (A VPN's 100.64.0.0/10 address is away unless the administrator lists
    it in the home networks, as it already is for the bitrate cap.)
  Both selects are disabled for a restricted account, like the existing ones.
- The source list (detail, catalogue panel, player) shows a short note beside
  its order menu while the away order is in force and its **effective** order
  differs from the home one: "Away from home: <order name>".
- Android TV: the same two settings rows and readout, the same order in force,
  fallback and note in its sources panel.

## Slices (one PR)

1. **Server.**
   - `UserPrefs.streamSortAway?` (`server/src/store.ts`).
   - `normalizeStreamSortAway` (`server/src/stream-sort.ts`).
   - `PERSONAL_SETTINGS` (`server/src/users.ts`), without which a non-admin
     `PATCH` is refused.
   - `splitSettings`, the read view, export and import with the `profileIdMap`
     mapping (`server/src/routes/settings.ts`); the `PATCH /api/settings`
     handler (accept a valid value, `""` or `null` to clear, 400 for anything
     else).
   - `server/src/backup.ts` settings parse.
   - The profile delete handler (`server/src/routes/admin-source-profiles.ts`).
   - `requestIsAway`, `GET /api/network`, the `x-network` header on the two
     stream listings, `POST /api/playback` using the helper.
   - `server/src/roles.ts` and its tests.
   - Tests: `/api/network` for a private address, a `homeNetworks` range, a
     public address, an unresolved address and a trusted forwarded header; the
     header on both listings; `PATCH` set, clear and reject; read normalization
     dropping a missing rule; profile deletion; export→import with id
     remapping; backup round trip; a non-admin user may set it.
2. **Web.** The away state (`/api/network`, the header, visibility and
   `online`), `web/src/device-stream-sort.ts` chain, the fallback in
   `web/src/streams.ts`, every call site (`App.tsx` preferred pick,
   `startCatalogPlayback`, `pickNextEpisodeStream` users,
   `CatalogueTitleDetail.tsx`, `LibraryTitleDetail.tsx`, `SourceChooser.tsx`),
   the re-pick on a late answer, the settings selects and readout, the
   source-list note, i18n in all ten catalogues, unit tests that fail without
   the change (chain incl. a stale device rule; fallback with home as a fixed
   order and as a rule; no away order ⇒ identical picks while away; next
   episode; late answer; remembered row), one e2e with the network stubbed to
   away.
3. **Android TV.** `data/Models.kt` settings DTO, `TvPreferences`,
   `Streams.effectiveSort` chain and fallback, `CatalogDetailScreen.kt`
   (`selectedPlayRow`, `needsSourceChoice`), `PlayerScreen.kt`,
   `LibraryPlaySources.kt` (via `Shell.kt`), `SourcesPanel.kt` note,
   `SettingsScreen.kt` rows and readout, `/api/network` and the header,
   strings through `strings.keys`, Robolectric tests of the chain, fallback,
   `needsSourceChoice` and `selectedPlayRow` while away.

## Not in this change

- No bitrate estimate from size and runtime; the rules already rank by size.
- No admin-wide default for the away order.
- Library files of this server have one size each; they are unaffected and
  the bitrate cap stays their only remedy.
