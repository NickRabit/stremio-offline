# Trakt and Simkl

Status: next (owner, 2026-12-12); its prerequisite, watch history, shipped in
0.7.235. Written on 2026-12-10 against `main` at 0.7.230. Nothing here
is built yet. It builds on [watch history](watch-history-spec.md), which the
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
  file without a known IMDb or TMDB identity.
- **What is read.** Once at connection and then periodically: watched films,
  watched episodes, unfinished playback positions and the watchlist.
- **Never destructive.** Reading from the service only adds to what is here.
  It never removes a local watched mark, a position or a favourite, and
  sending never removes anything on the service.
- **The watchlist is a Home row.** The service's watchlist appears as an
  optional Home row of the account, read-only in v1. It is not merged into
  Favourites.
- **Disconnect** revokes the token at the service, deletes it here and stops
  every send and read. What was imported stays.
- **Visible state.** The account settings show the connected user name, the
  last successful sync, pending sends and a plain reason when the link needs
  a new sign-in.

### Not in v1

Live "watching now" scrobbling with start and pause, sending ratings, Trakt
lists beyond the watchlist (MDBList already links Trakt lists, see
[collections and lists](collections-lists-spec.md)), adding to the service's
watchlist from here, sending *Mark unwatched* as a removal, and Simkl's anime-specific numbering
beyond what TMDB and IMDb ids give.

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
app.trakt.tv. Two ways are possible:

1. **The project registers one app and ships its client id** (decided on
   2026-12-10). Every adult account can connect with no setup at all: nobody
   has to visit app.trakt.tv first. The app is owned by the project
   maintainer, who links a GitHub account to it (required for all apps from
   2027-01-01).
2. **The administrator may override it** with the client id of their own app
   in **Settings → Services**, beside the TMDB and MDBList keys, for example
   to keep their installation within limits of its own. The settings page
   links to app.trakt.tv with the redirect value to enter
   (`urn:ietf:wg:oauth:2.0:oob`; the device flow needs no redirect).

Two conditions are checked at the start of slice 1, and if either fails the
shipped default is dropped and the administrator's own app becomes required:
the device token exchange must work without the client secret (a secret can
never sit in open-source code), and Trakt's API use policy must allow one
client id to be used by unrelated self-hosted installations.

Simkl's PIN flow needs only a `client_id`, no secret; the same arrangement
applies.

## Sign-in and tokens

### Trakt

All OAuth routes are on `https://auth.trakt.tv` (Trakt requires it for every
app from 2027-02-01; build directly against it):

1. `POST /oauth/device/code` with the client id → `device_code`,
   `user_code`, `verification_url`, `expires_in`, `interval`.
2. The client shows the `user_code` and a QR code of the returned
   `verification_url` (never a hard-coded one).
3. The **server** polls `POST /oauth/device/token` at `interval` until
   approval, refusal or `expires_in`. The client only polls our server.
4. The access token lives 7 days. Refresh tokens are **single-use**: every
   refresh returns a new pair and invalidates the old one at once.

Consequences for the implementation:

- Refreshes for one account run strictly one at a time (a per-account lock),
  and the new pair is written to storage **before** it is used. A crash
  between receiving and writing loses the link; that is accepted and shown as
  "sign in again", never retried with the dead refresh token.
- Refresh ahead of expiry (for example when less than a day is left), on the
  periodic sync, so an idle account does not drift into an expired token.
- `invalid_grant` or a revoked app marks the link **needs sign-in**, stops
  sends (they stay queued) and raises one notification to the account.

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
- The tokens go into the same file-per-secret vault as media-server
  passwords (`server/src/media-server-secrets.ts`), with a new binding kind
  (`tracker`, user id, provider) in the additional authenticated data. The
  vault's key file is today created only on the first remote login; it is
  also created on the first tracker link.
- The administrator's Trakt client secret, if one is needed, follows the
  `tmdbApiKey` rules: never returned by `GET /api/settings`, never in the
  settings backup or configuration export.
- No token appears in an API answer, log line or diagnostics bundle.
  Restoring a settings backup restores no link.
- **Lifecycle**: deleting an account deletes its link rows, its vault entries
  and its outbox in the journaled delete write; an account made a child or
  disabled loses its links and outbox the same way (the worker also skips
  disabled accounts). Disconnecting revokes the token at the service first,
  then deletes it here even when the revocation fails.

## Sending: an outbox, not a fire-and-forget call

When a title becomes watched, by a counted play (one per playback, see
[counting a play](watch-history-spec.md#counting-a-play)) or by *Mark watched*,
the same store batch adds one outbox row for each connected service of that
account: `tracker_outbox (id, user_id, provider, item, watched_at, attempts,
next_at)`. A rewatch is a new counted play and sends a new view. `watched_at`
is the time of the play, or now for a mark by hand, and is stored in the row
so every retry sends the same view. Nothing is queued for a mark made while
**Remember where you stopped** is off.

A single worker delivers the outbox:

- Trakt allows one POST per second per token; the worker sends in batches to
  `POST /sync/history` (several items per call), at most one call per second
  per account, and honours `Retry-After` on 429.
- An item is identified by every id we know (`imdb`, `tmdb`, and for an
  episode the show's ids plus season and episode). A title without either id
  is not queued at all.
- Network errors and 5xx retry with backoff for up to seven days, then the row
  is dropped and counted in the account's "could not send" figure.
- A 4xx other than 401, 420 and 429 drops the row at once (the service will
  never accept it). 401 moves the link to **needs sign-in** and keeps the row.
  420 (an account limit on the service) keeps the row and says so.
- Items written by an import are marked as imported and never queued, so a
  read never echoes back as a send.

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
- GET calls stay well under Trakt's 500 per five minutes per token; the worker
  reads the `X-Ratelimit` header rather than assuming the figure.
- Imported titles that this app cannot resolve to an IMDb or TMDB id are
  skipped and counted, not stored half-identified.

## The watchlist row

A new optional Home row kind, **Trakt watchlist** (or **Simkl plan to
watch**), offered in the account's Home layout once a link exists. Its cards
are ordinary catalogue tiles resolved through the existing IMDb/TMDB lookup,
with local copies first, like the other catalogue rows. The row is read from
the stored copy refreshed by the sync, never from the service while Home
renders. Web, desktop and Android TV draw it through the existing Home row
contract.

## Children and permissions

- Child accounts: no connect option, no outbox, no import; the routes refuse
  them through the child allow-list.
- Ordinary accounts may connect their own link. The new routes must be added
  to `USER_ALLOWED` in `server/src/roles.ts`.
- An administrator sees in **Settings → Users** whether an account has a
  link, never its tokens, and can disconnect it.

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

## Security review checklist

- Tokens encrypted at rest, bound to account and provider, never in an API
  answer, log, diagnostics, backup or export.
- The client never talks to Trakt or Simkl; every call goes through the server.
- Single-use refresh tokens: one refresh at a time per account, persisted
  before use.
- A disconnected or deleted account leaves no token and no queued send.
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
   release shows a "connected" state that does nothing.
2. **Import and incremental sync** — first full read, `last_activities`,
   mapping into `watched_items`, the show pointer and `progress`, the counts
   of skipped items, **Sync now**.
3. **Watchlist Home row** — web, desktop and Android TV. An older TV build
   that receives a layout with the new row kind skips it without crashing (a
   test fails first on today's TV parser).
4. **Android TV connect** — the code and QR screen in the TV's settings.
5. **Simkl** — the PIN adapter and the same send and read paths.

Acceptance tests that fail first: a counted play queues exactly one send;
fifty reports past 94 % queue one; a 401 keeps the row and shows **needs
sign-in**; an import into a cleared history brings nothing back; an import
that would move a followed show's pointer past a gap moves it to the gap and
retention deletes nothing; a child account gets 403 on every tracker route.

Before slice 1: slices 1 to 3 of [watch history](watch-history-spec.md).

Later: live scrobbling with start and pause, adding to the watchlist from
here, ratings, sending *Mark unwatched* as a history removal, a one-time
Stremio import.

## Open questions to settle in slice 1

- Whether Trakt's device token exchange still requires the client secret, now
  that the secret is deprecated for user sign-in. If not, the Services page
  asks only for the client id.
- The default `interval` and `expires_in` Trakt returns, and the lifetime of a
  refresh token.
- The size of the free account's community-app limit, and whether hitting it
  gives a clear error at connection time.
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
