# Trakt and Simkl

Status: proposed. Written on 2026-12-10 against `main` at 0.7.230. Nothing here
is built yet. Facts about Trakt and Simkl were read from their public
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
watchlist from here, rewatch counts, and Simkl's anime-specific numbering
beyond what TMDB and IMDb ids give.

## What the app stores today, and what that means here

Read from `server/src/routes/personal.ts` and `server/src/store.ts` at 0.7.230.
Personal state lives in the `personal_rows` table, per account and domain:

| Domain | Content | Bound |
| --- | --- | --- |
| `progress` | Unfinished positions, keyed `movie:<id>` or `series:<id>:<s>:<e>` (or `file:` for unbound files) | newest 60 |
| `watchedSeries` | One marker per show: the latest finished episode | newest 60 |
| `watchedTitles` | Finished films, `movie:<imdb or tmdb:N>` with `finishedAt` | newest 2 000 |
| `watchlist` | Starred catalogue titles (part of Favourites) | none |
| `remoteMedia` | Jellyfin, Emby and Plex positions and favourites | per item |

There is **no per-episode watched history**: a series is remembered as the
last episode finished. A Trakt history import therefore maps onto these
structures rather than copying Trakt one to one:

- watched films → `watchedTitles` (the 2 000 bound stays; the newest win);
- watched episodes → one `watchedSeries` marker per show, at the highest
  episode watched, only when newer than the local marker;
- playback positions (`/sync/playback`) → `progress`, only when the title has
  no newer local row and the position is between the existing 30 s floor and
  the finished threshold.

The 60-row bounds mean a large history imports only its newest part. That is
the same as what the app would have kept had the viewing happened here, so v1
does not raise them. A full episode history is a separate decision (see
[Decisions for the owner](#decisions-for-the-owner)).

## Which Trakt app the requests use

Every Trakt request carries a `client_id` of an app registered at
app.trakt.tv. Two ways are possible:

1. **The administrator registers their own Trakt app** and pastes its client
   id (and secret, if the device flow still needs one) into
   **Settings → Services**, beside the TMDB and MDBList keys. This is the
   recommendation: it matches how TMDB and MDBList keys already work, keeps
   each installation within its own rate limits, and avoids sharing one set of
   credentials between unrelated installations, which Trakt's API use policy
   restricts. The settings page links to app.trakt.tv with the exact redirect
   value to enter (`urn:ietf:wg:oauth:2.0:oob`, the device flow needs no
   redirect) and says that the app owner must link a GitHub account to the
   Trakt app (required for all apps from 2027-01-01).
2. **The project registers one app and ships its client id.** Simpler for
   households, but every installation would share one app's limits and fate,
   and the project would have to keep it approved. Not recommended now.

Simkl's PIN flow needs only a `client_id`, no secret; the same choice applies
and the same recommendation stands.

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
  per account and service: the service's user id and name, the encrypted token
  pair, its expiry, the last activity markers and the last sync time.
- Tokens are encrypted at rest with the same envelope scheme as media-server
  secrets (`server/src/media-server-secrets.ts`), bound to the account and
  provider, and never leave the server: no API answer, log line, diagnostics
  bundle, settings backup or configuration export contains them.
- Deleting an account deletes its links. Restoring a settings backup restores
  no link; the account connects again.

## Sending: an outbox, not a fire-and-forget call

When `POST /api/progress` decides a title is finished (the `finished` branch
that already writes `watchedTitles` and `watchedSeries`), it also writes one
outbox row in the same store write, for each connected service of that
account: `tracker_outbox (id, user_id, provider, item, watched_at, attempts,
next_at)`.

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
  [What the app stores today](#what-the-app-stores-today-and-what-that-means-here).
- **Afterwards**: every three hours, and on **Sync now**, the worker reads
  `GET /sync/last_activities` and re-reads only the parts whose timestamp
  moved. Trakt's own guidance is to refetch from page 1 when a timestamp
  changed, so a moved part is re-read whole.
- Each import is one store write per account and part, through the existing
  `updateData` path, and writes nothing when nothing changed (the owner's rule
  of no needless NAS writes).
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

## Decisions for the owner

1. **Whose Trakt app**: the administrator's own (recommended) or one shared
   project app.
2. **Watchlist and Favourites**: a separate Home row (recommended for v1) or
   merged into Favourites.
3. **Full episode history**: keep v1 within today's structures (recommended),
   or add a per-episode watched table so a series shows every episode watched
   on Trakt, not only the latest. The table would also improve the title
   detail here, but it is a larger change of its own.
4. **Simkl in v1** or after Trakt has run in daily use (recommended: after).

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

1. **Connect and disconnect** — Services settings for the client id, the
   `tracker_links` store with encryption, device-code connect and disconnect on
   the web and desktop, refresh with the per-account lock, link state in
   Settings → Account and in Settings → Users.
2. **Send finished titles** — the outbox written with the finished decision,
   the delivery worker with batching, backoff and the 401/420/429 rules.
3. **Import and incremental sync** — first full read, `last_activities`,
   mapping into `watchedTitles`, `watchedSeries` and `progress`, the counts of
   skipped items, **Sync now**.
4. **Watchlist Home row** — web, desktop and Android TV.
5. **Android TV connect** — the code and QR screen in the TV's settings.
6. **Simkl** — the PIN adapter and the same send and read paths.

Later: live scrobbling with start and pause, adding to the watchlist from
here, ratings, a per-episode history (decision 3), a one-time Stremio import.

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
