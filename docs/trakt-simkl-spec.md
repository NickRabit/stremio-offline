# Trakt and Simkl

Status: Trakt shipped in slices 1 to 4 (0.7.246, 0.7.254) and slice 6
(0.7.257: *Mark unwatched* as a history removal, editing the watchlist from
here, live scrobbling); slice 5, Simkl, is next. Its prerequisite, watch history, shipped in 0.7.235. Written on 2026-12-10 against `main` at 0.7.230 and revised on
2026-12-12 against 0.7.238 after a code analysis of slice 1 and two
independent reviews of it (DeepSeek, Grok): the vault, the outbox storage,
the identity rules, the account lifecycle and Trakt's API changes of
October 2026. Everything but Simkl is built. It builds on [watch history](watch-history-spec.md), which the
owner chose on 2026-12-10 to build first: imports land in its per-episode
watched state and sends start from it. Facts about Trakt and Simkl were read from their public
documentation on 2026-12-10 (see [Sources](#sources)); nothing was measured
against the live services. Points that still need a measurement are listed in
[Open questions](#open-questions-to-settle-in-slice-1).
Roadmap row: [Trakt and Simkl](roadmap.md#trakt-and-simkl).

Related: [accounts and child accounts](users.md), [Home page](home-spec.md),
[notifications](notifications-spec.md), [Plex provider](plex-provider-spec.md)
(for the sign-in-by-code pattern), [collections and lists](collections-lists-spec.md).

## Why

People who come from Stremio or Nuvio keep what they watched on Trakt, and
anime viewers often on Simkl. Today a new account here starts empty: no
Continue watching, no watched marks, no watchlist. Connecting the account to
Trakt or Simkl brings that history along and keeps it current in both
directions, so a household can use this app beside Stremio or Nuvio without
keeping two histories by hand.

## Product contract

- **Opt in, per account.** An adult account connects its own Trakt or Simkl
  account in **Settings → Account → Connected services**. Nothing is sent or
  read for an account that has not connected. Child accounts never see the
  option.
- **Sign-in by code.** The account is connected with the service's own
  device code: the screen shows a short code and a QR link, the person
  approves it on their phone. No Trakt or Simkl password is typed here. The
  same flow works on the web, the desktop apps and Android TV.
- **What is sent.** A film or episode watched to the end (the existing
  finished threshold, 94 %) is added to the service's history. Nothing is sent
  while **Remember where you stopped** is off, for a shuffled title, or for a
  file without a known IMDb or TMDB identity. A film or episode the account
  marks watched by hand is sent with the date it was released, not today, so
  marking an old series does not fill the service's history with views
  dated today (owner, 2026-12-12).
- **Not from media servers in v1.** Plays and marks of Jellyfin, Emby and
  Plex items are not sent: those servers have their own Trakt plugins, and
  sending from both would record every view twice (owner, 2026-12-12). The
  Connected services card says so.
- **What is read.** Once at connection and then periodically: watched films,
  watched episodes, unfinished playback positions and the watchlist.
- **Never destructive.** Reading from the service only adds to what is here.
  It never removes a local watched mark, a position or a favourite. Sending
  removes something on the service only when the account asks for it here:
  *Mark unwatched* on an item watched here, or a title taken off the
  watchlist list.
- **The watchlist is a pinned list.** The service's watchlist is a list with a
  Trakt source, created automatically and pinned to Home. Its titles can be
  added and removed here (0.7.257); it is not merged into Favourites.
- **Disconnect** revokes the token at the service, deletes it here and stops
  every send and read. What was imported stays.
- **Visible state.** The account settings show the connected user name, the
  last successful sync, pending sends and a plain reason when the link needs
  a new sign-in.

### Not in v1

Sending ratings, Trakt lists beyond the watchlist (MDBList already links
Trakt lists, see [collections and lists](collections-lists-spec.md)), and
Simkl's anime-specific numbering beyond what TMDB and IMDb ids give. Live
scrobbling, editing the watchlist from here and *Mark unwatched* as a removal
followed in slice 6 (0.7.257).

## Where imported data lands

[Watch history](watch-history-spec.md) gives every account a watched state per
film and episode (`watched_items`), unbounded, beside the existing pointer of
where the account is in each show (`watchedSeries`) and the unfinished
positions (`progress`, newest 60). An import maps onto them:

- watched films and episodes → `watched_items` rows with `origin =
  import:trakt` (or `import:simkl`), the service's play count and last watched
  time. A local row is only raised, never lowered, and an explicit local
  unwatched row newer than the service's last view wins.
- **The pointer** moves only for shows that already have a local pointer or a
  follow, or that were watched on the service in the last 30 days, so Continue
  watching is not flooded with Up next for shows finished years ago and local
  pointers are not pushed out of the 60-row bound. It moves only to the end of
  the run of watched episodes contiguous from the current pointer (the rule of
  [watch history](watch-history-spec.md#how-marking-by-hand-moves-the-pointer)),
  and its `updatedAt` is the local time of the import, never the service's
  time, so following's retention never deletes on the strength of an import
  sooner than it would for a view here.
- playback positions (`/sync/playback`) → `progress`. Trakt gives a
  percentage and `paused_at`, not seconds: the position is the percentage of
  the runtime from the title's metadata, the item is skipped when no runtime
  is known, and `updatedAt` is `paused_at`, so an old position does not push
  newer local rows out of the 60-row bound. Only a title without a newer
  local row, between the 30 s floor and the finished threshold, is taken.
- **Clearing and forgetting are respected.** Clearing the watch history sets
  a per-account *cleared at* time, and removing a card from Continue watching
  records the forgotten key with its time; an import ignores anything older.
  Without that, the next import would bring back everything the account just
  cleared.
- Imports are written through the store method of
  [watch history](watch-history-spec.md#writing-in-the-stores-chain), one
  batch per account and part, and write nothing when nothing changed.

## Which Trakt app the requests use

Every Trakt request carries a `client_id` of an app registered at
app.trakt.tv. Two ways are possible, and both are used (decided 2026-12-10,
confirmed 2026-12-12):

1. **The project registers one app and ships its client id.** Every adult
   account can connect with no setup at all: nobody has to visit
   app.trakt.tv first. The owner creates the app; creating one needs a
   verified GitHub account, not Trakt VIP, and new apps start in Development
   mode for the owner and up to 16 added people. Linking that GitHub account
   before 2027-01-01 is required: from that day Trakt unapproves every app
   without one and signs its users out. Until the owner supplies the client
   id, the build ships none and Connect asks the administrator for one.
2. **The administrator may override it** with the client id of their own app
   in **Settings → Services**, beside the TMDB and MDBList keys, for example
   to keep their installation within limits of its own. The settings page
   links to app.trakt.tv with the redirect value to enter
   (`urn:ietf:wg:oauth:2.0:oob`; the device flow needs no redirect).

**No client secret.** Trakt made `client_secret` optional and deprecated on
every `/oauth` body, device token and refresh included, on 2026-10-02, and
apps created since then are issued none. Nothing stores, configures or sends
a secret. The client id is public: it may be returned to administrators and
travel in the settings backup.

**Community app limit.** A free Trakt account may connect only a limited
number of community apps; at the limit, Trakt refuses ours until the person
disconnects another one. Only Trakt's paid Developer Premium plan
($149/month) lifts that for an app; the owner accepted the limit on
2026-12-12. Connect shows Trakt's refusal in plain words.

**Shared client id.** Trakt has published no policy for one client id used
by unrelated self-hosted installations; a Premium usage policy is announced.
The administrator override is the fallback if Trakt objects.

Simkl's PIN flow needs only a `client_id`, no secret; the same arrangement
applies.

## Sign-in and tokens

### Trakt

All OAuth routes are on `https://auth.trakt.tv` (Trakt enforces it from
2027-02-01; build directly against it). Every call to Trakt carries
`trakt-api-version: 2`, `trakt-api-key: <client id>` and an honest
`User-Agent` (`stremio-offline/<version>`); the server never poses as a
browser. A 403 with an HTML body (Cloudflare) is a transient "Trakt refused
the request", not a reason to ask for a new sign-in.

1. `POST /oauth/device/code` with the client id → `device_code`,
   `user_code`, `verification_url`, `expires_in`, `interval`.
2. The client shows the `user_code` and a QR code of the returned
   `verification_url` (never a hard-coded one).
3. The **server** polls `POST /oauth/device/token` at `interval` until
   approval, refusal or `expires_in`. The client only polls our server.
4. The access token lives 7 days. Refresh tokens are **single-use**: every
   refresh returns a new pair and invalidates the old one at once.

Consequences for the implementation:

- One **lifecycle gate** per account serialises refresh, send, disconnect,
  connect completion and account cleanup. Refreshes therefore run strictly
  one at a time, and the new pair is written to storage **before** it is
  used. A crash
  between receiving and writing loses the link; that is accepted and shown as
  "sign in again", never retried with the dead refresh token.
- Refresh ahead of expiry (for example when less than a day is left), on the
  periodic sync, so an idle account does not drift into an expired token.
- `invalid_grant` or a revoked app marks the link **needs sign-in**, stops
  sends (they stay queued) and raises one notification to the account.
- Under the gate, after every await, the server sends or stores only if the
  account still exists, is an enabled adult and still holds that link. A
  disconnect or cleanup aborts and awaits an in-flight request first; a 401
  that arrives after the link was removed changes nothing.

### Simkl

`GET /oauth/pin?client_id=…` returns `user_code`, `verification_url`,
`expires_in` (900) and `interval` (5); the server polls
`GET /oauth/pin/{user_code}` until the answer carries `access_token`. It is
not the RFC 8628 wire format, so it gets its own small adapter behind the same
interface.

### Storage

- A new SQLite table `tracker_links (user_id, provider, data)` holds one row
  per account and service: the service's user id and name, a reference to the
  encrypted token pair, its expiry and the last activity timestamps. The time
  of the last sync is kept in memory and written only when a sync changed
  something (no NAS write every three hours for nothing).
- The tokens go into a vault of their own, `DATA_DIR/tracker-secrets`,
  with the same envelope format and the same key file as the media-server
  vault (`server/src/media-server-secrets.ts`), and an additional
  authenticated data of their own purpose (`tracker`, user id, provider,
  service user id). Not the media-server directory: its startup
  reconciliation (`MediaServerManager.reconcileVault`) deletes every entry
  no media connection binds, so a token there would be gone after the next
  start. The tracker store reconciles its own directory against
  `tracker_links` and never the other one.
- The key file is created at startup on a genuine first run
  (`prepareContainerMediaKey`), so a link needs no key step of its own. The
  check that declines to create a key over existing ciphertext
  (`hasCredentialEvidence`) must count entries in either vault. When the key
  is missing or unreadable, Connect refuses with a clear error and stores
  nothing.
- **Outbox rows** live on `UserData` as an optional `trackerOutbox` map,
  diffed into a `tracker_outbox` table as a third kind of watch row: the same
  `database.batch`, the same cold strip and the same crash journal
  (`watchedPending`) as the watched maps. The row holds only what must survive a restart: provider,
  kind, ids, season, episode, `watchedAt` (or `released`) and `queuedAt`.
  Attempts and the next try stay in memory, so a retry writes nothing; the
  acknowledged rows of one batch are deleted in one write. The table is a
  new migration, and like `watched_items` it makes an older build refuse the
  database; rollback needs the pre-upgrade copy.
- With the store in JSON-only mode (no SQLite), watch history is off, and so
  are trackers: link state says so, Connect is hidden and refused, no worker
  runs.
- No token appears in an API answer, log line or diagnostics bundle.
  Restoring a settings backup restores no link.
- **Lifecycle**: deleting an account, making it a child or disabling it
  removes its link rows, vault entries and outbox. The outbox goes with the
  account's user data in the journaled write; links and vault entries are
  removed in the hooks that run after it (`deleteUserAccess`,
  `permissionsChanged` in `index.ts`), awaited under the lifecycle gate and
  retried on failure, never fired and forgotten. Disable needs its own call:
  today `permissionsChanged` cleans up only on a change to a child. Disconnecting revokes the token at the service first,
  then deletes it here even when the revocation fails.

## Sending: an outbox, not a fire-and-forget call

When a title becomes watched, by a counted play (one per playback, see
[counting a play](watch-history-spec.md#counting-a-play)) or by *Mark watched*,
the same store mutator adds one outbox row for each connected service of that
account (see [Storage](#storage)): inside the same `updateData` call that
changed the watched row, never in a second write, and only when
`recordFinishedPlay` or `markItem` reported a change to *watched*. A rewatch
is a new counted play and sends a new view. `watched_at` is the time of the
play, or `released` for a mark by hand (Trakt then uses the release date),
and is stored in the row so every retry sends the same view.

- **Remember where you stopped.** `POST /api/progress` already records
  nothing while it is off. `POST /api/watched` still writes a hand mark then,
  so the outbox step checks the preference itself and queues nothing.
- **Media servers.** A counted play whose report carries a media-server
  writer (`remote` in the body of `POST /api/progress`, a catalogue title
  played from a Jellyfin, Emby or Plex version) is not queued, and the
  media-server item state (`MediaServerPersonal`) is not hooked at all.
- **Restricted mode** refuses Connect and Disconnect like the Plex code
  (they are not in `ALLOWED_MUTATIONS`); counted plays still queue, because
  `POST /api/progress` is allowed there.

A single worker delivers the outbox:

- Trakt allows one POST per second per token; the worker sends in batches to
  `POST /sync/history` (several items per call), at most one call per second
  per account, and honours `Retry-After` on 429.
- An item is identified by the ids the mutator actually stored, accepted only
  when they are `tt…` (IMDb) or `tmdb:N`: for an episode the show's ids plus
  season and episode. `titleIdentity()` canonicalises aliases and is not a
  filter: addon ids such as `kitsu:…` and local series ids (`local:…`) pass
  through it and are not queued, only counted as "not sendable". The season
  and episode are the stored ones, which for a library file come from its
  file name first.
- Network errors and 5xx retry with backoff for up to seven days, then the row
  is dropped and counted in the account's "could not send" figure.
- A 4xx other than 401, 420 and 429 drops the row at once (the service will
  never accept it). 401 moves the link to **needs sign-in** and keeps the row.
  420 (an account limit on the service) keeps the row and says so.
- Items written by an import are marked as imported and never queued, so a
  read never echoes back as a send.
- **At least once.** A stop after Trakt accepted a batch but before its rows
  were deleted here sends them again after the restart, which Trakt records
  as a second view. Accepted: the window is one request, and checking
  Trakt's history on every start would cost more than it saves.
- The worker starts after the tracker store has loaded; shutdown aborts it
  and awaits its request and delete before the database closes.

The Android TV app and the desktop apps report progress to the same route, so
they send through the same outbox without any client change.

## Reading: import, then incremental sync

- **On connection**: a full read of watched films, watched shows (paginated:
  pagination is mandatory on Trakt's watched endpoints since 2026-06-30, with
  at most 250 items per page and a server that may cap lower), playback
  positions and the watchlist, mapped as in
  [Where imported data lands](#where-imported-data-lands).
- **Afterwards**: every three hours, and on **Sync now**, the worker reads
  `GET /sync/last_activities`. New views are read incrementally from
  `GET /sync/history?start_at=<last sync>`; a whole part is re-read from page 1
  only when its removal or reset time moved, as Trakt advises. Our own sends
  move `watched_at` every few hours for an active viewer, so re-reading the
  whole watched list on that signal would be wasteful.
- GET calls stay well under Trakt's limit per token (500 per five minutes
  in its documentation, 1,000 in a maintainer's later answer); the worker
  reads the `X-Ratelimit` header rather than assuming the figure.
- Imported titles that this app cannot resolve to an IMDb or TMDB id are
  skipped and counted, not stored half-identified.

## The watchlist row

The watchlist is a list whose `source` is Trakt, not a new Home row kind.
The first Trakt sync creates one list named **Trakt watchlist**, pins it to
Home, and stores its id on the tracker link. Later syncs refresh that same
list from the stored copy; Home never reads the service. While linked, its
titles can be added through **Add to list** and removed from the list page
on the web, desktop and Android TV (0.7.257): the local list changes at once
and the change is queued in the tracker outbox, which sends it to
`/sync/watchlist` or `/sync/watchlist/remove`. Repeated changes to one title
before delivery coalesce into one request, a sync keeps still-queued changes
instead of undoing them, and a full Trakt watchlist (420) drops the add
without marking the app link limited. Only titles with an IMDb or TMDB id can
be added. Renaming, sorting by hand and sharing stay unavailable; pinning,
unlinking and deleting stay available. The `editable` flag of a list summary
tells clients which lists take title changes.

The stored source carries only the public watchlist URL, never a token or
Trakt user id. Disconnecting Trakt unlinks the list: it keeps its titles and
becomes an ordinary editable list. Deleting or unlinking the list makes the
account's choice final for that link; sync never recreates it. A later
reconnect is a new link and creates a new list.

Web, desktop and Android TV already draw a pinned list as a Home row. The
list model needs no Android TV change.

## Children and permissions

- Child accounts: no connect option, no outbox, no import; the routes refuse
  them through the child allow-list.
- Ordinary accounts may connect their own link. Every account route
  (`GET /api/trackers`, `POST`, `GET` and `DELETE /api/trackers/trakt/connect`,
  `DELETE /api/trackers/trakt`) must be added to `USER_ALLOWED` in
  `server/src/roles.ts`, none to `CHILD_ALLOWED`, and the administrator's
  `DELETE /api/users/:id/trackers/:provider` to `ADMIN_ONLY` in
  `roles.test.ts`. Every account route reads the session's own account.
- An administrator sees in **Settings → Users** whether an account has a
  link (a flag, the service user name and the state, never a token or a
  vault reference) and can disconnect it.

## Stremio and Nuvio accounts directly

Asked on 2026-12-10: would a direct sync with a Stremio or Nuvio account be
useful instead of, or beside, Trakt?

- **Stremio** has no public API. Its own clients call `api.strem.io` with an
  `authKey` from an email-and-password sign-in, and read and write the library
  through `datastoreGet` and `datastorePut`. A library item carries
  `timeOffset`, `duration`, `lastWatched`, `timesWatched`, `flaggedWatched`
  and an episode watched bit field. It would work, but it means typing the
  Stremio password here (a link-code flow exists in Stremio's own code but is
  undocumented for third parties) and depending on an internal format that
  Stremio may change without notice.
- **Nuvio** has no documented API for third parties at all; its account sync
  serves its own apps.
- Both connect to **Trakt** themselves, and NuvioTV scrobbles to it and syncs
  watched history in both directions. Trakt is therefore the shared hub:
  connecting this app to Trakt reaches Stremio and Nuvio users without
  depending on either app's internals.

Recommendation: no direct Stremio or Nuvio sync now. If Trakt proves too
limited, a later, separate step could offer a **one-time import** of a Stremio
library (Continue watching and watched marks) through the Stremio sign-in,
clearly labelled as unofficial.

## Decisions

Decided by the owner on 2026-12-10:

1. **Whose Trakt app**: one project app shipped with the client id, which the
   administrator may override with their own (see above). Every adult
   account, not only administrators, connects its own Trakt account.
2. **Watchlist and Favourites**: a separate Home row.
3. **Simkl** after Trakt has run in daily use.
4. **Imported shows on Continue watching**: a pointer only for shows with a
   local pointer or follow, or watched on the service in the last 30 days.
5. **Clearing the history while linked**: clears here only and ignores older
   imports; nothing is removed on the service.

Decided on 2026-12-10: the per-episode watch history comes first, as its own
step ([watch history](watch-history-spec.md)).

Decided by the owner on 2026-12-12, after the slice-1 analysis:

6. **The project app** stays: the owner creates it with a verified GitHub
   account, not Trakt VIP, and links GitHub before 2027-01-01. The community
   app limit of free Trakt accounts is accepted; no Developer Premium.
7. **No client secret** anywhere: Trakt deprecated it.
8. **Media servers**: v1 sends neither plays nor hand marks of Jellyfin,
   Emby or Plex items.
9. **Marks by hand** are sent with the release date (`watched_at:
   released`), counted plays with their real time.
10. **Trakt honestly**: a registered app and an honest `User-Agent`; never a
    disguise to get past Trakt's bot protection.

## Security review checklist

- Tokens encrypted at rest, bound to account and provider, never in an API
  answer, log, diagnostics, backup or export.
- The client never talks to Trakt or Simkl; every call goes through the server.
- Single-use refresh tokens: one refresh at a time per account, persisted
  before use.
- A disconnected, deleted, disabled or child account leaves no token and no
  queued send, and no request leaves after the cleanup has started.
- Tracker tokens never sit in the media-server vault directory, and each
  vault's reconciliation touches only its own directory.
- Imports cannot reveal a title the account may not see: they only write the
  account's own personal rows, and Home resolves tiles through the account's
  own grants as for any catalogue row.
- The device-code poll is rate limited per account and expires with the code;
  a second connect attempt cancels the first.
- Trakt's attribution line ("uses Trakt but is not endorsed or certified by
  Trakt") on the settings page.

## Slice plan

Each slice ships on its own; tests use a local fake of the Trakt and Simkl
endpoints and never call the real services in CI.

1. **Connect and send** — the shipped client id and its Services override, the
   `tracker_links` store and vault binding, device-code connect and
   disconnect on the web and desktop, refresh with the per-account lock, link
   state in Settings → Account and in Settings → Users, and the outbox with its
   delivery worker (batching, backoff, the 401/420/429 rules). One slice, so no
   release shows a "connected" state that does nothing. Built in three
   steps on one pull request, released together:
   - **1a, server core**: the tracker vault and key evidence, the
     `tracker_links` store, the `trackerOutbox` map, table, journal and
     migration, the queue step in `POST /api/progress` and
     `POST /api/watched`, the Trakt client and the delivery worker against
     a fake Trakt; no route yet.
   - **1b, routes and lifecycle**: device-code connect, link state,
     disconnect, the administrator's view and disconnect, the client id in
     Settings → Services and the backup, roles, restricted mode, the
     lifecycle gate and the delete, child and disable cleanup, startup and
     shutdown.
   - **1c, web and desktop**: the Connected services card, the Services
     field, the Users indicator, all ten catalogues.
2. **Import and incremental sync** — first full read, `last_activities`,
   mapping into `watched_items`, the show pointer and `progress`, the counts
   of skipped items, **Sync now**.
3. **Watchlist list** — the watchlist as a synced list pinned to Home: a
   Trakt source in lists, one list created and pinned by the first sync,
   read-only while linked, unlinked on disconnect, and never recreated after
   the account deletes or unlinks it. Web, desktop and Android TV reuse the
   existing pinned-list Home row, so Android TV needs no change.
4. **Android TV connect** — the code and QR screen in the TV's settings.
5. **Simkl** — the PIN adapter and the same send and read paths.

Acceptance tests that fail first: a counted play queues exactly one send;
fifty reports past 94 % queue one; a 401 keeps the row and shows **needs
sign-in**; an import into a cleared history brings nothing back; an import
that would move a followed show's pointer past a gap moves it to the gap and
retention deletes nothing; a child account gets 403 on every tracker route.

Before slice 1: slices 1 to 3 of [watch history](watch-history-spec.md).

6. **Trakt completion** (0.7.257) — *Mark unwatched* on an item watched here
   queues a history removal (`/sync/history/remove`, all plays of the item);
   a removal and an add of the same item cancel while still queued, and an
   imported Trakt view newer than the unwatch drops the queued removal. The
   watchlist list takes title changes (see [the watchlist row](#the-watchlist-row)).
   Live scrobbling: the server derives play, pause, seek and close from the
   position reports every client already sends to `POST /api/progress` and
   sends `/scrobble/start` and `/scrobble/pause`, held in memory only, at most
   one call per second per account, never for media-server or shuffle plays.
   A finished play is recorded only by the queued history add; `/scrobble/stop`
   is never sent, since at 80 % or more Trakt would record a second play.

Later: ratings, a one-time Stremio import.

## Open questions to settle in slice 1

- Answered on 2026-12-12: the device token exchange needs no client secret
  (trakt-api PR #974). Still to confirm against the live API: whether the
  device token request takes a `code_verifier`, as the PR's commit text
  says and a third-party report denies.
- Whether `watched_at: released` is accepted for episodes as well as films.
- The default `interval` and `expires_in` Trakt returns, and the lifetime of a
  refresh token.
- The size of the free account's community-app limit, and whether hitting it
  gives a clear error at connection time.
- Whether `/scrobble/start` accepts the episode as `show.ids` plus
  `episode.season`/`number` (the form sent) and a film without `title` and
  `year`: the contract in trakt/trakt-api lists only episode ids and a film
  with title and year.
- Whether Trakt zeroes the seconds of `watched_at` (discussion #694) in a way
  that matters for the "newer than local" comparison.

## Sources

Read on 2026-12-10:

- Trakt: [authentication](https://developer.trakt.tv/docs/authentication-oauth),
  [PKCE](https://developer.trakt.tv/docs/pkce),
  [rate limiting](https://developer.trakt.tv/docs/rate-limiting),
  [user account limits](https://developer.trakt.tv/docs/user-account-limits),
  [API use policy](https://developer.trakt.tv/docs/api-use-policy),
  [required headers](https://developer.trakt.tv/docs/required-headers),
  [discussion #1031](https://github.com/trakt/trakt-api/discussions/1031)
  (auth.trakt.tv and GitHub deadlines),
  [discussion #775](https://github.com/trakt/trakt-api/discussions/775)
  (watched pagination).
- Simkl: [PIN flow](https://api.simkl.org/api-reference/pin),
  [scrobble guide](https://api.simkl.org/guides/scrobble),
  [add to history](https://api.simkl.org/api-reference/simkl/add-to-history).
- Stremio: [stremio-api-client](https://github.com/Stremio/stremio-api-client),
  [stremio-core](https://github.com/Stremio/stremio-core) (`types/api/request.rs`,
  `types/library/library_item.rs`).
- Nuvio: [NuvioMedia on GitHub](https://github.com/NuvioMedia).

Read on 2026-12-12:

- Trakt: [PR #974](https://github.com/trakt/trakt-api/pull/974) (client
  secret deprecated, 2026-10-02),
  [discussion #1031](https://github.com/trakt/trakt-api/discussions/1031)
  (Developer Premium, community app limit),
  [discussion #898](https://github.com/trakt/trakt-api/discussions/898)
  (deleted apps, user reports).
- Third-party reports: [SuggestArr #508](https://github.com/giuseppe99barchetta/SuggestArr/issues/508)
  (no secret issued since 2026-10-01),
  [VIP-only app creation](https://koimsurai.com/en/blog/trakt-api-cutoff-migrate-to-simkl).
