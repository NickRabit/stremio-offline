# Plex Media Server as a third media server

Status: implemented in 0.7.212 (PR #1000) for servers the plex.tv account
owns. Written on 2026-12-07 against `main` at 0.7.211, PMS 1.43.6.11212 and the
PMS API specification 1.2.5 published at [developer.plex.tv/pms](https://developer.plex.tv/pms/).
The design below is what was built; [Implementation notes](#implementation-notes-07212)
at the end list where the build settled an open point or departs from it.
Roadmap row: [Plex as a third media server](roadmap.md#rechecked-on-2026-12-03).

Related: [Jellyfin and Emby libraries](media-server-libraries-spec.md),
[how Nuvio does it](#how-nuvio-does-it),
[media-server management](media-server-management.md),
[desktop media-server credentials](desktop-media-servers.md),
[accounts and child accounts](users.md).

This document says how Plex Media Server (PMS) fits the provider boundary that
Jellyfin and Emby use today, what that boundary must lose before it can take a
third kind, how sign-in and tokens work, what v1 does and does not do, and the
order of independently shippable slices. Facts about Plex were read from public
documentation on 2026-12-07; nothing here was measured against a running PMS or
plex.tv. Points that still need a measurement are listed in
[Open questions](#open-questions-to-measure-in-slice-1) and must be settled on a
local test server before the slice that depends on them is built.

## Design principle: a Plex library is just a library

The owner's decision of 2026-12-07, and the rule every section below is
checked against: **for our users and administrators a Plex library is a
library, exactly like a Jellyfin or Emby one.** Plex is a third value of the
existing remote-library kind, not a new concept.

- **One model, one place.** Plex connections are added and managed in the
  same Settings place, with the same connection row, status, *Sign in again*,
  enable, remove and library attach as Jellyfin and Emby. Only the sign-in
  step differs: the plex.tv code instead of an address, a user name and a
  password.
- **Every feature through the same paths.** Per-library grants, child and
  restricted rules, library tiles, browse and search, title detail and its
  sources, playback, copies to a library or device, catalogue matching, Home
  rows, favourites, Continue watching and statistics work for a Plex library
  through the same screens and routes on the web, the desktop apps and
  Android TV.
- **Nothing Plex-only on screen.** No Plex-specific screen, badge, setting or
  menu beyond what Jellyfin and Emby already show: the server-kind name and
  icon. Plex Home users and Plex's restriction profiles are not a feature
  here; our local accounts and grants decide who sees what.
- **Degrade inside the same UI.** Where Plex cannot do what Jellyfin can, the
  shared screen offers less, through a provider capability that any kind may
  report, never through a Plex-only path. Each such case is listed in
  [How the shared UI degrades](#how-the-shared-ui-degrades).
- **Anything new is for every kind.** A change this work needs in shared
  behaviour (cache headers, the Home cache, the TV image cache) applies to
  Jellyfin and Emby as well, or not at all.

## Product contract

The same contract as Jellyfin and Emby, unchanged:

- An administrator connects one Plex server and picks its libraries. Each
  picked library becomes a library here, granted per local account. Local
  accounts never sign in to Plex.
- **Every byte goes through this server.** Metadata, artwork, subtitles and the
  original file are fetched by the server and served from its own origin. No
  client ever receives a Plex token, and no member's browser, TV or desktop
  app ever receives a Plex address or a `plex.direct` name. The administrator
  sees the server's addresses in the sign-in dialog and the connection view,
  and the metadata export carries the chosen address, exactly as for a
  Jellyfin `baseUrl` today. The administrator's own browser opens
  `app.plex.tv` once, to approve the sign-in; nothing else does.
- **Read only, with exceptions.** Nothing is renamed or moved by the Plex server. It is told to look at
  a folder only after this app moved a title in a local library with the same files (see
  [Moves in a shared folder](roles-permissions-spec.md#moves-in-a-shared-folder)), and it is rated and scrobbled only with the ratings and
  watched marks of the one account an administrator chose for the connection. A title can be deleted, identified and refreshed where the administrator
  allowed changes for the connection, see
  [roles-permissions-spec.md](roles-permissions-spec.md#part-b-changes-on-media-servers).
- **History stays here.** Position, watched state and favourites belong to each
  local account. Playing writes **no** state to Plex at all (see
  [Watch state](#watch-state)), which is stricter than Jellyfin and Emby today.
- **The existing local rules hold**: per-library grants, an empty grant list
  meaning administrators only, child accounts seeing only what is ticked for
  them, restricted mode, revocation on grant change, the 30-second playback
  guard, and the sealed per-session source references.
- Plex is named only as a provider label ("Plex"). The app never calls itself a
  Plex client and never puts "Plex" in its product name, as Plex's trademark
  guidelines require.

## How Plex maps onto the provider boundary

### The boundary today

`server/src/media-server-provider.ts` defines `MediaServerProvider`:
`verifyIdentity`, `authenticate(username, password)`, `logout`,
`currentAccount`, `listLibraries`, `pageItems`, `pageDirectory`, `detail`,
`ancestors`, `versions`, `playbackInfo`, `reportPlayback` and
`findByProviderIds`. Below it, `server/src/media-server-security.ts` is the
only code that opens a socket: a closed vocabulary of named operations
(`MediaServerOperationArgs`, `buildRequest`) plus `requestOriginal`,
`requestArtwork` and `requestAsset`, with DNS answers checked against the
connection's address policy, `redirect: "error"`, per-kind concurrency pools,
deadlines and response caps. `MediaServerManager` (`media-server-manager.ts`)
owns authorization: it re-reads the acting account around every await, proves
server identity, account policy and library membership, and seals each playable
version into a `RemoteContentRef` (`media-server-reference.ts`).

That shape is the right one for Plex: the manager's authorization, sealing,
caching, revocation and proxying are provider-neutral. What is not neutral is
everything under the provider interface and a long tail of literal
`"jellyfin" | "emby"` unions above it.

### Concept mapping

| Boundary concept | Jellyfin / Emby | Plex |
| --- | --- | --- |
| Server identity (`serverId`) | `/System/Info/Public` `Id` | `GET /identity` `machineIdentifier` (no token needed); equals the plex.tv resource `clientIdentifier` |
| Account (`accountId`) | `User.Id` from `AuthenticateByName` | plex.tv user `id` from `GET https://plex.tv/api/v2/user`, read once at sign-in |
| Token | `AccessToken`, sent as `MediaBrowser … Token=` and `X-Emby-Token` | The resource `accessToken` for that one server, sent as the `X-Plex-Token` header |
| Library (`remoteId`) | View `Id` (GUID string) | Section `key` (small integer as a string) |
| Library type | `CollectionType` `movies` / `tvshows` / mixed | Section `type` `movie` → movie, `show` → series; `artist`, `photo` and anything else are not offered |
| Item id (`itemId`) | Item `Id` | `ratingKey` (opaque string) |
| Children | `/Users/{u}/Items?ParentId=` | `/library/metadata/{ratingKey}/children`, `/grandchildren` |
| Library titles | `/Users/{u}/Items?ParentId=&Recursive=true` | `/library/sections/{key}/all` with `type=1` (movie) or `type=2` (show), paged by `X-Plex-Container-Start` / `-Size` |
| Membership proof (`ancestors`) | `/Items/{id}/Ancestors` contains the view id | The detail's own `librarySectionID` equals the attached section key; `parentRatingKey` / `grandparentRatingKey` carry the season and show |
| External ids | `ProviderIds` | `Guid[]` entries `imdb://…`, `tmdb://…`, `tvdb://…` (with `includeGuids=1`, see open questions) |
| Version (`mediaSourceId`) | `MediaSources[].Id` | `Media[].Part[].id`; one Plex `Media` with one `Part` is one version |
| Original bytes | `/Videos/{id}/stream?Static=true&MediaSourceId=` | `Part.key`, `/library/parts/{partId}/{changestamp}/{file}`, re-read from verified metadata on every open |
| Artwork | `/Items/{id}/Images/{Primary,Backdrop,Thumb}` with a tag | `thumb` / `art` element paths with a timestamp, resized through `GET /photo/:/transcode` |
| Artwork tag | Image tag | The element timestamp (digits; fits `ARTWORK_TAG`) |
| External subtitle | `/Videos/{id}/{source}/Subtitles/{index}/Stream.srt` | `Stream` with `streamType=3` and a `key`, `GET /library/streams/{id}.srt` |
| Duration | `RunTimeTicks` (100 ns) | `duration` in milliseconds |
| Account policy | `Policy.*` flags | No per-request equivalent; v1 admits only the server owner (see [Which account](#which-plex-account-and-whose-grants-apply)) |
| Playback admission | `POST PlaybackInfo`, direct play only | No call: a single-part original of a verified item is admitted; see open questions on `503`/`509` |
| Playback reports | `Sessions/Playing`, `/Progress`, `/Stopped` | None in v1 |
| Search | `SearchTerm` on the items query | `title=` filter on `/library/sections/{key}/all` (paged, one section) |

### What must be generalised first

DeepSeek's map of the boundary found these assumptions; each is either an
adapter concern (Plex code behind the interface) or a generalisation that has
to land before Plex can. The generalisations, in dependency order, are
[slice 0](#slice-0--generalise-the-boundary-no-visible-change).

1. **The kind is a closed two-value union in about twenty places.** Besides
   `MediaServerKind` in `media-server-types.ts`, literal
   `"jellyfin" | "emby"` unions or checks live in
   `media-server-personal.ts` (`validRecord`), `media-server-retention.ts`
   (`canonicalRow`), `types.ts` (`PublicStream.provider`), `api-types.ts`
   (`DownloadOrigin.remote`), `search-contracts.ts` (`SearchLocator`),
   `home.ts` and `routes/home.ts`, `favorites.ts` and `routes/personal.ts`,
   `lists.ts` and `routes/lists.ts`, `film-series.ts` and
   `routes/film-series.ts`, and `media-server-security.ts`
   (`buildRequest("match")`). All of them must read one registry.
2. **Every non-Emby provider is labelled Jellyfin.** `web/src/source-rows.tsx`
   (`providerLabel`), `RemoteLibraryBrowser.tsx` (`providerKey`),
   `NativeLibrarySaveDialog.tsx`, `SeriesBulkDialog.tsx`, `UserManager.tsx`,
   `DownloadsPage.tsx` (`originText`), `TitleExtras.tsx` and the web
   `types.ts` unions; on Android TV, `RemoteLibraryScreen.kt`
   (`providerLabel`), `FilmSeriesRow.kt`, and `Favorites.kt`, whose remote
   favourite **defaults its provider to `"jellyfin"`**. Widening the type
   without these would show Plex libraries as Jellyfin. One label helper per
   client, fed by the registry, with an explicit unknown fallback.
3. **The transport factory is kind-blind.** `MediaServerManager` builds a
   transport from `{ baseUrl, allowLan, allowLoopback, deviceId }` and a
   provider from `(kind, transport)`; `createMediaServerProvider` returns the
   same Jellyfin/Emby implementation for both kinds. Adding `"plex"` to the
   union alone would run the Jellyfin code against a Plex server. The factory
   must select a transport and a provider by kind.
4. **The socket guard and the Jellyfin vocabulary are one file.**
   `media-server-security.ts` mixes the parts every provider needs (URL
   normalisation, DNS answer checks, the pinned dispatcher, deadlines,
   concurrency pools, size caps, header sanitising for originals and artwork,
   error mapping) with the Jellyfin/Emby operations and the `MediaBrowser`
   authorization header. Split the guard into a shared core and keep one
   closed operation vocabulary per provider. Plex gets its own closed
   vocabulary; a caller can still never pass a URL, path, header or query.
5. **Account policy is Jellyfin-shaped.** `RemoteAccountPolicy`
   (`IsDisabled`, `EnableMediaPlayback`, `EnableContentDownloading`,
   `EnableAllFolders`, `EnabledFolders`, `hasAdditionalRestrictions`, bitrate
   and stream limits) stays as the neutral fact set, but each provider fills
   it; the manager must not read Jellyfin field names. Plex fills it from the
   sign-in proof, not from a per-request policy call.
6. **Playback admission and reports assume `PlaybackInfo` and play sessions.**
   `playbackInfo`, `ProviderPlaybackReport`, ticks and `PlaySessionId` become
   optional provider capabilities: a provider that has no admission call and
   sends no reports says so, and the manager admits a verified single-file
   version without one.
7. **Browse modes and the parent proof.** `ProviderDirectoryOptions.mode`
   (`folders` = `Recursive=false`) has no Plex equivalent: Plex sections are
   title lists. A provider reports which browse modes and sorts it supports;
   the shared library settings and browser offer only those, and the library
   record refuses an unsupported `browseMode`. The membership proof
   becomes a provider method ("is this item in that library") rather than the
   manager walking `ancestors`.
8. **Duration units.** `durationTicks` reaches the web (`RemoteLibraryBrowser`
   divides by 10 000 000), Android DTOs and `source-remote-evidence.ts`. The
   Plex adapter converts milliseconds to ticks, so no client changes; renaming
   the field to seconds is a separate clean-up, not a prerequisite.
9. **Forward compatibility of stored rows.** Today a personal row, retention
   row or search locator with an unknown provider is rejected by its
   validator. Slice 0 must make every reader **keep** an unknown-provider row
   untouched (not delete, not rewrite) so that downgrading after a Plex
   connection exists loses nothing. This has to ship *before* the first
   release that can write a `plex` row.
10. **Identity before token.** `MediaServerManager.runtimeFacts` calls
    `verifyIdentity`, then sends the token to `currentAccount` and
    `listLibraries`, and `openLiveSession` compares the server id only
    afterwards. The comparison moves between the identity read and the first
    token-bearing request, for every provider; a mismatch must produce zero
    authenticated requests (a test counts them). The best-effort sign-out on
    removal (`logoutTokens`) builds a fresh transport and sends the stored
    token today without any identity check; it carries the expected server id
    and verifies it first, and a test removes a connection after an identity
    change and counts zero authenticated requests. This also hardens Jellyfin
    and Emby.
11. **Sections and items are different targets.** `proveArtwork` grants a
    folder proof whenever `itemId === library.remoteId`, and `readArtwork`
    then sends that id to the item artwork request. In Jellyfin a view id and
    an item id never collide; in Plex section `7` and rating key `7` are
    different objects. Proofs, cursors, image-cache keys and artwork requests
    carry an explicit target kind (`library` or `item`), and an artwork
    request uses the tag from the proof, never the caller's.
12. **A provider-readiness gate in the shared access predicate.**
    `remoteLibraryVisibleTo` checks flags, credential, role and grant, not
    whether the provider can serve the library yet. It gains a capability
    check, so a library of a provider that does not yet implement browsing is
    administrator-setup-only on **every** path (direct routes, Home,
    catalogue matching, artwork, the addon mirror), and an operation a
    provider does not implement fails closed.

Parts that need no change: `media-server-access.ts`
(`remoteLibraryVisibleTo`, `remoteContentAccessible`), the sealed reference
and its owner binding, `remote-item-match.ts`, `remote-read-ahead.ts` (given
range support), `source-profiles.ts` / `source-admission.ts` (they work on
`remote:<libraryId>` and normalised evidence), `roles.ts` (member routes are
kind-neutral), the token vault format, and the Android DTOs (provider is
already a string).

## Sign-in and token handling

### What the administrator sees

**Settings → Libraries → Add media server → Plex** opens a dialog with one
button, **Sign in with Plex**. It opens `app.plex.tv` in a new tab with a
one-time code already filled in; the dialog waits and shows a countdown.
Once the administrator approves there, the dialog lists the Plex servers that
account **owns** (name, version, and whether each address is on the local
network), and for the chosen server its HTTPS addresses: local first, then
remote. Only `https://…plex.direct` addresses are offered. Relay addresses,
plain-HTTP addresses and custom names are not, and there is no free-text
address field. The administrator picks
one, the server checks it, and the libraries list appears exactly as for
Jellyfin and Emby.

**Why HTTPS only.** `GET /identity` is self-asserted: anything at the address
can repeat the expected `machineIdentifier`, and on plain HTTP anyone on the
path reads the `X-Plex-Token` header. A `*.plex.direct` address carries a
certificate Plex issued to that one server, so a valid TLS handshake is what
binds the address to the owned resource. A name the administrator typed
would be authenticated by its certificate but not bound to the resource — a
stale or misdirected host could relay the genuine `/identity` answer and
receive the token on the next request — so the token is only ever sent to an
exact `*.plex.direct` HTTPS address that plex.tv advertised for the selected
owned resource. A custom name published through **Custom server access URLs**
is excluded too: it can change hands after sign-in, and a new holder with a
valid certificate could repeat the unauthenticated `/identity` answer and
receive the token at the next check. A custom name would need the server's
TLS public key pinned at sign-in and fresh approval when it changes; that is a
later slice.
Plain HTTP, including `http://<lan-ip>:32400`, is refused for Plex in v1.
A router whose DNS-rebinding protection blocks `plex.direct` must allow that
domain (Plex documents the setting). This is stricter than Jellyfin and Emby, which
accept HTTP today.

Servers shared *to* the account by somebody else are listed but cannot be
chosen, with the reason in one line ("Shared by another account"). A Plex
account that is itself a managed or restricted Home user is refused at
sign-in with one message ("Sign in with the account that owns the server").
Plex Home users are never listed or picked: there is no user choice step.

### The flow, server side

All plex.tv traffic goes from this server, through a new fixed-host transport
(see [plex.tv transport](#plextv-transport)). The PIN flow is Plex's
documented legacy PIN, chosen over the JWT PIN for v1 because PMS did not yet
accept plex.tv JWTs as of Plex staff posts on 3–4 November 2026, and the
resource `accessToken` it hands out is the legacy kind either way.

1. `POST /api/media-servers/plex/pins` (administrator only) creates a pending
   sign-in: for a new connection a fresh connection id (`mconn_…`, reused as
   the Plex client identifier); for reauthentication the existing
   connection's id, so Plex keeps one device per connection. Then `POST https://plex.tv/api/v2/pins?strong=true` with the
   fixed `X-Plex-*` headers. The answer to the browser is an opaque local
   handle, the expiry, and the `https://app.plex.tv/auth#?clientID=…&code=…&context[device][product]=…`
   address. The PIN `id`, `code` and everything plex.tv returned stay in
   server memory.
2. `GET /api/media-servers/plex/pins/:handle` (administrator only, the same
   session that created it) polls plex.tv at most once every 2 seconds,
   whatever the client's rate, and answers `pending`, `expired` or `linked`.
   The plex.tv `authToken` never leaves the server process and is never
   logged.
3. On `linked` the server reads `GET https://plex.tv/api/v2/user` (account id,
   `restricted`, `home`, `homeAdmin`) and
   `GET https://clients.plex.tv/api/v2/resources?includeHttps=1&includeIPv6=1`
   (no `includeRelay`), and **drops the account token at once**. It keeps the
   `accessToken` only of resources that are eligible (`provides` includes
   `server`, `owned`, account not `restricted`) and discards every other
   resource token on parse. The browser gets a projection: per resource an
   index, `name`, `productVersion`, `owned` and, when disabled, the reason;
   per HTTPS connection an index, `local`, and the host and port for the
   administrator to recognise. No token, no raw resource object.
4. `POST /api/media-servers` with `{ provider: "plex", pin: handle,
   resource: index, connection: index, allowLan, allowLoopback }` creates the connection. The server
   takes the resource and the `uri` from its **own** held list by index; a
   URL in the request is refused. The `uri` still goes through
   `normalizeMediaServerUrl` and must be `https://`.
   Then, in this order, with no token sent until step (d):
   - (a) refuses a resource that is not eligible (see
     [Which account](#which-plex-account-and-whose-grants-apply));
   - (b) applies the address policy to the chosen URL exactly as for
     Jellyfin; the dialog keeps the shared *allow local network* and *allow
     this computer* switches (both off by default, as today), shown after the
     address choice so the choice and the switches go together, and requires a TLS handshake whose
     certificate is valid for that name;
   - (c) calls `GET /identity` without a token and requires
     `machineIdentifier` to equal the resource `clientIdentifier`; refuses a
     PMS older than 1.43.3.10861 (Plex's own security floor: anything older
     that is reachable from the internet is to be treated as compromised) and
     warns below 1.43.6, the version the 1.2.5 API contract describes. The
     same identity and version check runs at **every** session start, before
     the token is sent, so a PMS restored to an older build with the same
     certificate and identifier is refused then too;
   - (d) runs the **ownership proof** (below) with the resource token, and a
     **negative control**: the same owner-only read *without* a token must be
     refused. If PMS answers it, the server trusts this address without
     sign-in (Plex's "List of IP addresses and networks that are allowed
     without auth"), no token proves anything there, and the connection is
     refused with a message naming that setting;
   - (e) stores **only the chosen resource `accessToken`** in the vault, and
     drops the pending sign-in with every other token it held.
5. A pending sign-in is bound to the creating administrator's session id, its
   purpose (create, or reauthenticate connection *X* at generation *G*), and
   its Plex client identifier. Every step — poll, resource list, the final
   `POST` — re-checks that session, the administrator role, the expiry and,
   for reauthentication, the generation; the final `POST` re-checks them
   again inside the state mutator that stores the connection, and consumes the
   handle atomically, once. Capacity (one per administrator session, four in
   all) is reserved before the first await, and concurrent polls of one handle
   share one upstream request. A pending sign-in expires at the earlier of the
   plex.tv expiry and 15 minutes, on server restart, and on the
   administrator's sign-out or session revocation.

`POST /api/media-servers/:id/reauthenticate` runs the same flow for an
existing connection and must land on the same `machineIdentifier` and the same
plex.tv account id; a different one is refused with `identity-changed`, as
today. A reauthentication whose connection generation moved while the
administrator was approving at plex.tv is refused, so an old approval cannot
replace a newer credential.

**Route hygiene.** The PIN routes use the existing same-origin guard
(`sameOriginOnly`); the mutations also use `jsonOnly`, but the poll does not,
because `jsonOnly` rejects a bodyless `GET` with `415` (it checks `req.is`); a
test polls without a body. All of them answer with `Cache-Control: no-store`,
and are denied in restricted mode, the poll included (it goes into
`DENIED_GETS`; the mutations are denied by default). Logs name the route
template, never the handle. The PIN `code` appears exactly once, inside the
fixed `app.plex.tv` approval link returned to the administrator who created
it; it is never logged, never returned by the poll and never stored.

### What is stored, and why only that

| Secret | Kept? | Why |
| --- | --- | --- |
| plex.tv account token | **No.** Memory only, until the resource list in step 3 is read. | It is account-wide: other servers, account settings, Home switching. Nothing after sign-in needs it. |
| Resource `accessToken` | **Yes**, in the existing vault (AES-256-GCM, AAD bound to connection, provider, server and account, read on every operation, never cached). | It is what PMS accepts and the narrowest credential Plex documents for one server — which may still be account-wide (below). |
| PIN id and code | Memory only, until used or expired. | |
| Device key (Ed25519) for JWT refresh | Not in v1. | Needed only once PMS requires JWTs; that is a later slice with its own review. |

The vault's additional authenticated data stops a ciphertext being moved
between local records; it says nothing about what the token can do once
decrypted. Plex documents no server-scoped or library-scoped token, and for an
**owned** server the resource `accessToken` may be the account token itself.
Until slice 1 measures it, the design treats the stored value as an
**account-wide owner credential**: whoever holds the state, the vault and the
key holds the owner's Plex account, which is already how the vault set is
described for Jellyfin and Emby. If the measurement shows a narrower token,
the documentation says so; it never claims more than was measured.

Removing a connection cannot sign the device out at plex.tv (that would need
the account token kept). The removal uses the same dialog as Jellyfin and
Emby. Its hints today name Jellyfin and Emby only
(`mediaServer.removeConnectionHint`, the always-shown
`mediaServer.forgetLocalHint`, and `mediaServer.removeLibraryHint` for
detaching a library), as do the Settings introduction and the Samsung TV
addon hint; all of them become kind-neutral in all ten catalogues, and when a provider reports that it cannot
sign the device out upstream, the dialog adds one sentence saying where to
remove the device on the server (for Plex, **Authorized Devices**), worded
after whatever slice 1 measures. No Plex-only dialog or step.

### Headers and identity sent to Plex

Every request to plex.tv and PMS carries `X-Plex-Client-Identifier` (the
connection id), `X-Plex-Product: Stremio Offline`, `X-Plex-Version` (the app
version), `X-Plex-Platform: Node.js` and `X-Plex-Device-Name` (the instance
name, bounded and ASCII-folded), and `Accept: application/json`. The token
travels **only** in the `X-Plex-Token` header, never in a query string — not
on PMS calls, not on the inner `url` of `/photo/:/transcode`, not in any URL
this server logs or returns.

### plex.tv transport

A second transport, separate from the per-connection one, with:

- **Fixed hosts**: `plex.tv` and `clients.plex.tv`, HTTPS only, port 443.
  No configuration, environment variable or request field changes them.
- **Public addresses only**, whatever `allowLan`, `allowLoopback`,
  `ALLOW_PRIVATE_ADDONS` or `ALLOW_ADDON_HOSTS` say. Every DNS answer is
  checked before the socket opens, as in the media-server core.
- **A closed vocabulary**: `createPin`, `readPin`, `user`, `resources`. No
  other path, no caller-supplied query.
- `redirect: "error"`, a 10 s deadline, at most two requests in flight,
  response caps (64 KiB for pins and user, 1 MiB and 64 resources × 32
  connections for resources), and a 30 s cool-down after a `429`.
- Nothing from plex.tv is trusted as an address until it has passed
  `normalizeMediaServerUrl`, the connection's address policy and the identity
  check above.

## Which Plex account, and whose grants apply

There are three kinds of Plex principal, and v1 accepts one:

| Principal | What PMS shows it | v1 |
| --- | --- | --- |
| Server owner (admin) | Every library; Plex restriction profiles do not apply | **Supported.** Resource `owned: true`, plex.tv user not `restricted`. |
| Friend with shared libraries | Only the shared sections, filtered by the owner's label and rating rules | Later slice. Needs measurement of how the filters apply to metadata, part and image paths, and of `403` on download. |
| Plex Home managed user | Libraries the Home admin granted, filtered by a restriction profile | Not planned (design principle): local accounts and grants decide, so Plex Home users are not mapped to them. |

This mirrors the Jellyfin and Emby rule: one remote account per connection,
and an account with restrictions the server cannot see through is refused
rather than half-honoured (`unsupported-policy`). With the owner's token PMS
filters nothing, so **the local grants are the only filter**, exactly as with
an unrestricted Jellyfin account:

- an ordinary account sees an attached library only when it is in that
  library's `allowedUsers`; administrators see everything;
- a child account sees only libraries ticked for it, gets the child title page,
  and can never download, as today. Plex `contentRating` is **not** used to
  filter anything in v1. Ticking a Plex library for a child is the parent's
  decision about the whole library, as for Jellyfin, Emby and local libraries.
  A per-library rating ceiling would have to be enforced locally on every
  read path (browse, search, detail, sources, Home, catalogue matching, the
  addon mirror) and is a separate feature;
- restricted mode (`RESTRICTED_MODE=1`) and its refusals are unchanged.

**Ownership proof — a release gate.** A working section list proves nothing
about ownership: a friend's or a managed user's token lists sections too, and
a server that was transferred or re-claimed may still answer an old token.
Jellyfin is asked for the account policy on every session; the Plex provider
must do the equivalent with a **fresh, token-dependent, owner-only read**,
called where Jellyfin calls `currentAccount`: at attach, at reauthentication,
at every session-facts refresh, and in the playback and copy guards, which for
Plex force fresh facts instead of reusing a cached session. API 1.2.5 makes
`GET /security/resources` admin-only (403 for anyone else), which is the
candidate.

- **Runtime protocol** (production, every check point above): the owner-only
  read with the stored token must succeed, and the same read without a token
  must be refused with an explicit authorization denial.
- **Release qualification** (once, on a throwaway test PMS, before slice 1
  ships): the chosen read must also refuse a friend's token, a managed user's
  token, a token from a device removed under Authorized Devices, a former
  owner's token after the server is transferred, and must not be answered for
  an address on the "allowed without auth" list. Production never holds those
  credentials. If no read passes all of them, Plex does not ship.

When the proof holds, the owner policy is the constant: not disabled,
playback allowed, downloading allowed, all folders, no additional
restrictions, no bitrate or stream limit. When it fails — the owner read
refused, or the no-token control answered — the failure is
**connection-wide**: the runtime and its cached session facts are dropped,
live content is invalidated and the connection shows *Sign in again*, exactly
as `authentication-required` and `identity-changed` do today. An older
in-flight success that completes after the failure cannot reinstate the
facts (it is checked against the runtime it started on). A test forces a guard
failure in a warm session and then makes an ordinary cached read, which must
be refused.

## Request mapping

The Plex provider implements the neutral interface with these operations, all
on the connection's verified base URL, all with the token in a header.

| Interface | Plex request | Notes |
| --- | --- | --- |
| `verifyIdentity` | `GET /identity` | `machineIdentifier`, `version` |
| account check | the ownership proof (owner-only read, see above) | 401, 403 or an answered no-token control → one shared provider result for lost credentials or authority, which the manager handles like `authentication-required` today (facts evicted, live content invalidated, *Sign in again*) before logging the diagnostic reason |
| `listLibraries` | `GET /library/sections` | `movie` and `show` only; `Location` paths are dropped on parse |
| `pageDirectory` (titles) | `GET /library/sections/{key}/all?type=1\|2&sort=…&X-Plex-Container-Start=&X-Plex-Container-Size=&includeGuids=1` | sort `titleSort`, `addedAt`; `size` is not a reported sort, so the shared sort menu leaves it out |
| immediate children (seasons of a show, episodes of a season) | `GET /library/metadata/{ratingKey}/children` | always paged; Plex returns only 20 rows when no size is sent |
| all episodes of a show (the web detail asks with the show as parent) | `GET /library/metadata/{ratingKey}/allLeaves` | paged; to be measured in slice 2 |
| section-wide episodes (series search, *Play random*) | `GET /library/sections/{key}/all?type=4` (with `title=` for search) | paged; each row's show (`grandparentRatingKey`) is proved in the section, see below |
| search in a library | `…/all?type=…&title=<term>` | bounded term; one section; `/hubs/search` (3 per hub by default, ranked) is not used for library search |
| `detail` | `GET /library/metadata/{ratingKey}?includeGuids=1` | |
| membership proof | the detail's `librarySectionID` (and for an episode, its show's) | replaces `ancestors` |
| `versions` | the detail's `Media[]` → `Part[]` → `Stream[]` | `Part.file` (an absolute path on the Plex host) is **never** projected or logged |
| `findByProviderIds` | a `guid` filter on `…/all` if PMS supports it (measured in slice 1), else `…/all?type=…&title=<name hint>`; then re-check `Guid[]` on a fresh detail | Home, film-series availability and `matchingItems` pass **no** name hint today; without a `guid` filter those callers use a bounded per-section index of external ids, built from the paged title list with `includeGuids=1`, kept in memory only and rebuilt when the section's `updatedAt` moves. Every hit is re-checked on a fresh detail |
| original | `GET {Part.key}` re-read from a fresh verified detail, with `Range` | never a caller-built path; the changestamp and file name come from the detail |
| artwork | `GET /photo/:/transcode?url=/library/metadata/{ratingKey}/{thumb\|art}/{stamp}&width=&height=&format=jpg` | fixed widths only (tile, detail); the inner `url` is built from the verified rating key and a digits-only stamp; 302 is refused |
| subtitle | `GET /library/streams/{id}.srt` for a `streamType=3` stream that has a `key` | sidecar SRT only in v1; ASS and image subtitles later. The `subtitleIndex` in sealed and download references is the stream's **position** among the verified Part's sidecar streams (well under the shared cap of 1023), never the server-wide stream id, which can exceed it; the id is re-resolved from a fresh detail of the same Part and changestamp |

Artwork roles: `Primary` → `thumb` (poster for films and shows, still for
episodes), `Backdrop` → `art`, `Thumb` (landscape) → an episode's `thumb`.
A season's verified `thumb` fills the existing season `poster` field, which
web and Android TV already show. `clearLogo` and `banner` are not used in v1.
A `thumb` or `art` that is not a verified item path with a digits-only stamp
(for example an outside URL) is omitted and the shared fallback is drawn; it
is never fetched. Section artwork (`/library/sections/{key}/composite/…`) is
not fetched: a Plex library tile follows the shared order unchanged (the
mosaic of its titles' artwork, respecting the *preview artwork* off setting,
then the shared icon), and a library-kind artwork target is refused for Plex.

**Every row proves its own section.** A row from `/all`, `/children`,
`/grandchildren` or a search is projected, cached, used in the mosaic or
recorded as a membership proof only when it carries `librarySectionID` equal
to the attached section key. For an episode or a season read under a
parent, its `grandparentRatingKey` / `parentRatingKey` must also be the show
or season the page was asked for, and that show must itself be proved in the
same section. For section-wide episode reads (search, shuffle) there is no
requested parent: each row's show is proved in the same section (one cached
detail per show) before the row is published. A row with the field missing, a different section, or a
contradicting parent is dropped and counted, never shown; the same rule holds
for shuffle and catalogue matching. The direct detail check stays, but it is
no longer the first place a foreign row could be caught.

**Stable library identity.** A section key is a small integer that a rebuilt
or restored Plex database can hand to a different library. The attachment
therefore stores the section's `uuid` beside the key, and every session
requires both to match. A key whose `uuid` changed, or a section without a
`uuid`, disables the attachment and asks for an explicit reattachment with
empty grants, so a grant made for one library never lands on another. In
Settings the replaced section is offered as a new library to attach (the
shared discovery compares key **and** `uuid`, not the key alone), and the old
attachment stays disabled with its history kept. A test replaces a section,
attaches it with empty grants, writes new progress and checks the old history
is intact. Whether
`uuid` is present and stable on 1.43.6 is measured in slice 1; without it,
Plex does not ship. Because the section list is cached for 30 seconds, the
key check on rows is not enough on its own: a section replaced while the
session is warm would pass. Every page and detail must therefore also prove
the `uuid` from the **same** response — the container's or the row's
`librarySectionUUID` — before rows are published or proofs cached. Where PMS
omits it, the section list is re-read fresh after the page and compared
before publishing. A test replaces a section between warming the session and
fetching the next page.

**Strict Part paths.** `Part.key` is upstream text, not a trusted URL. The
transport accepts only `/library/parts/{id}/{changestamp}/{file}` where `id`
equals the Part's own numeric `id`, `changestamp` is digits, and `file` is one
path segment with no query, fragment, encoded separator or dot segment; it
builds the request itself on the verified base URL. Anything else marks the
version unavailable. An external subtitle is accepted only as a `streamType=3`
stream listed under **that** Part, so a global stream id from elsewhere cannot
be requested.

Versions: a Plex `Media` with exactly one `Part` is one version. A `Media` with
several parts (a film split into CD1/CD2) is **omitted**, as the shared
providers already omit files they cannot serve, and never reaches
`MediaServerSources` (which would seal it as playable). Joining needs the Plex
transcoder or local concatenation, both out of v1; a provider-neutral
"unavailable version" row would be a later feature for every kind.

## Playback

Playback follows the existing rule: the original is proxied byte for byte and
anything the client cannot play is converted **here** with the local FFmpeg.
The Plex transcoder (`/video/:/transcode/universal/…`) is not used in v1, so
there is no Plex transcode session, no `location=lan|wan` parameter to get
wrong, and no Plex Pass dependency for hardware transcoding.

- Admission: the manager re-proves the item, its library and the version from
  **one fresh detail read** — never a cached membership proof — and requires
  exactly one single-part version whose Part id equals the sealed
  `mediaSourceId`. The parsed Part path is held by that one playback
  resource — not by the shared live-admission map, whose key has no session
  or playback id and would let two devices of one account share an entry —
  and is re-read at every guard period. If the guard sees a different Part
  path, changestamp or size, that playback ends before another range is
  served. There is no `PlaybackInfo` call.
- Range: read-ahead, seeking and resumable copies need `206` answers with a
  correct `Content-Range`. Plex's specification does not mention ranges;
  forum logs show `206`. Measure first (open questions). If a PMS ignores
  `Range`, the source is refused with `no-compatible-stream` rather than
  served unseekable.
- The documented `503` (no decision) and `509` (not enough bandwidth) answers
  map to `unavailable` and `bitrate-limit`. A `503` with `Retry-After` during
  a PMS database migration maps to `unavailable` with the retry hint.
- The 30-second playback guard re-runs the identity and token proof; a
  revoked token stops playback within one period.
- Stream and bitrate quotas (`media-server-quota.ts`) have nothing to read for
  an owner token and stay unlimited.

### Remote playback and Plex's paywall

Since 2025-04-29 Plex requires a Plex Pass (server owner) or a Remote Watch
Pass (viewer) for remote playback of personal video in its own apps, and
Firecore reported in September 2026 that Plex extends this to third-party
apps. Plex classifies "remote" by the connection to PMS. In the usual
deployment this server sits on the same LAN as PMS (often the same NAS), so
PMS sees a local client, while some of *our* viewers may be outside the home.
No Plex document describes this layout. The design takes no position on what
Plex would think of it and does nothing to influence the classification: it
sends no `location` parameter, never spoofs an address, and simply surfaces
whatever PMS answers. When PMS refuses a remote connection, the error reaches
the administrator as `playback-not-allowed`. The owner should read Plex's
current terms of service (revised 30 October 2025) before relying on re-serving
Plex libraries to viewers outside the home.

## Watch state

Local, per account, exactly as for Jellyfin and Emby: `remoteMedia` rows in
`personal_rows`, keyed by `remoteProgressKey(provider, serverId, accountId,
itemId)` with `itemId` = `ratingKey`. Because a rebuilt section can reuse
rating keys, a provider that reports reusable item ids adds a library
namespace (the section `uuid`) to the key, so new progress never overwrites an
orphaned row of the old section; Jellyfin and Emby keys are unchanged.

**Playing writes nothing to Plex** — no `/:/timeline`, no `/:/scrobble`, no
`/:/progress`, no `PUT /library/parts/{id}` stream choice. Every one of those
is stored for the Plex account of the token, which in v1 is the owner's:
every local account would move the owner's own Continue Watching, mark the
owner's titles watched at 90 %, and — when the owner has *Sync My Watch State
and Ratings* on — publish completed titles to plex.tv Discover. That is the
opposite of "history stays here". The cost is that the Plex dashboard does not
show streams served to this app and PMS reserves no bandwidth for them;
neither matters for direct originals.

Plex's own `viewOffset`, `viewCount` and `lastViewedAt` are not imported: they
are the owner's history, not a local account's, the same rule as the
Jellyfin spec's "do not import the shared remote account's history".

**Stability of `ratingKey`.** A rating key survives a rename or a move inside
the section, but a delete and re-add (or a re-created library) gives a new
one, and the local history detaches. Personal rows therefore also store the
item's Plex `guid` (`plex://movie/…`), which is stable across that and across
servers, so a later reconciliation can re-attach history. v1 does not
reconcile automatically.

## Downloads

Copying a remote original into a local library or to a device works as for
Jellyfin and Emby: a `RemoteDownloadReference` in `download_jobs.data` with
provider `plex`, server, account, rating key and Part id; re-proof before the
first byte, during the transfer and before publishing; resume with
`Range: bytes=<size>-`. Each attempt re-reads the detail, so a Part whose
changestamp moved is fetched at its new path and a Part that disappeared
fails the job. A partial copy records the Part's changestamp and size when it
starts; a resume whose detail shows a different changestamp or size starts
again from byte zero, because a valid `206` proves the offset, not that the
old prefix and the new suffix are the same file. The owner may always download; when friends' servers arrive,
the documented `403` on a Part (the owner forbids downloads) maps to the
existing "the media server does not allow downloading" refusal. External SRT
subtitles are copied as sidecars. Copies are never transcoded upstream.

## How Nuvio does it

Nuvio added Plex in Nuvio Mobile 1.1 and NuvioTV 1.2. Both apps are open source
under the **GPL-3.0**, so this section describes their approach and links to
it; none of their code is copied here or into this repository. Read on
2026-12-07 at [NuvioMobile `30f3990`](https://github.com/NuvioMedia/NuvioMobile/tree/30f3990fe1dd0edccc4d067780153c6fcf323bbb)
and [NuvioTV `622c6b0`](https://github.com/NuvioMedia/NuvioTV/tree/622c6b0f258fcc147cbcf5d0405dee9c632552c8).
The two implementations are nearly the same; the mobile paths are given first.

The basic difference matters more than any detail. Nuvio is a **player on the
viewer's own device** that talks to PMS directly, with one Plex identity per
device. This server is a **proxy for several local accounts**, and no client
ever talks to Plex. So Nuvio's request mapping is a good guide, but its trust
model is not.

### What they do

- **Code layout.** A Plex client for headers and status mapping
  ([`PlexClient.kt`](https://github.com/NuvioMedia/NuvioMobile/blob/30f3990fe1dd0edccc4d067780153c6fcf323bbb/composeApp/src/commonMain/kotlin/com/nuvio/app/features/servers/plex/PlexClient.kt)), a plex.tv client
  ([`PlexAccountClient.kt`](https://github.com/NuvioMedia/NuvioMobile/blob/30f3990fe1dd0edccc4d067780153c6fcf323bbb/composeApp/src/commonMain/kotlin/com/nuvio/app/features/servers/plex/PlexAccountClient.kt)), the
  provider behind their shared media-server interface
  ([`PlexProvider.kt`](https://github.com/NuvioMedia/NuvioMobile/blob/30f3990fe1dd0edccc4d067780153c6fcf323bbb/composeApp/src/commonMain/kotlin/com/nuvio/app/features/servers/plex/PlexProvider.kt),
  [`ServerProvider.kt`](https://github.com/NuvioMedia/NuvioMobile/blob/30f3990fe1dd0edccc4d067780153c6fcf323bbb/composeApp/src/commonMain/kotlin/com/nuvio/app/features/servers/ServerProvider.kt)), a mapper
  ([`PlexMapper.kt`](https://github.com/NuvioMedia/NuvioMobile/blob/30f3990fe1dd0edccc4d067780153c6fcf323bbb/composeApp/src/commonMain/kotlin/com/nuvio/app/features/servers/plex/PlexMapper.kt)) and artwork signing
  ([`PlexArtwork.kt`](https://github.com/NuvioMedia/NuvioMobile/blob/30f3990fe1dd0edccc4d067780153c6fcf323bbb/composeApp/src/commonMain/kotlin/com/nuvio/app/features/servers/plex/PlexArtwork.kt)). TV:
  [`data/mediaserver/plex/`](https://github.com/NuvioMedia/NuvioTV/tree/622c6b0f258fcc147cbcf5d0405dee9c632552c8/app/src/main/java/com/nuvio/tv/data/mediaserver/plex).
- **Sign-in.** The legacy plex.tv PIN, not the JWT one. Mobile uses a strong
  code and the `app.plex.tv/auth` page in the phone's browser, or a short
  code typed at `plex.tv/link` on another device; the TV uses only the short
  code. They poll every 2 s, back off to 15 s after network errors, treat a
  `404` on a fresh PIN as "still waiting", and keep making new codes for up to
  10 minutes ([`PlexSignInFlow.kt`](https://github.com/NuvioMedia/NuvioMobile/blob/30f3990fe1dd0edccc4d067780153c6fcf323bbb/composeApp/src/commonMain/kotlin/com/nuvio/app/features/settings/PlexSignInFlow.kt);
  TV:
  [`PlexSignInFlow.kt`](https://github.com/NuvioMedia/NuvioTV/blob/622c6b0f258fcc147cbcf5d0405dee9c632552c8/app/src/main/java/com/nuvio/tv/ui/screens/settings/PlexSignInFlow.kt)). On mobile
  a waiting PIN (id and code) is saved to app storage so it survives the app
  being closed while the browser is open.
- **Client identity and headers.** One client identifier per installation,
  shared with their sync code. Headers:
  `X-Plex-Product: Nuvio`, `X-Plex-Version`, `X-Plex-Client-Identifier`,
  `X-Plex-Platform`, `X-Plex-Device`, `X-Plex-Device-Name`,
  `X-Plex-Provides: player`, `Accept: application/json`; the token in the
  `X-Plex-Token` header for API calls.
- **Discovery and connection choice.** `GET clients.plex.tv/api/v2/resources`
  with `includeHttps`, `includeRelay` **and** `includeIPv6`; servers that
  `provide` `server`. Each resource's `accessToken` is used, and for an owned
  server without one, the **account token** instead. For every
  local connection they add a plain `http://<ip>:<port>` address, because
  routers often block `plex.direct` names. They probe every
  address at once (5 in flight, 8 s each) and keep the best one whose
  `/identity` answers the right `machineIdentifier`, preferring the
  **internet** address, then home, then relay; plain HTTP only on the home
  network.
- **What is stored.** A connection with address, server id, user id and the
  server token. That token is also part of the server record **synced to the
  user's Nuvio account** ([`ServerSync.kt`](https://github.com/NuvioMedia/NuvioMobile/blob/30f3990fe1dd0edccc4d067780153c6fcf323bbb/composeApp/src/commonMain/kotlin/com/nuvio/app/features/servers/ServerSync.kt));
  the Plex provider does not change what is uploaded.
- **Home and shared servers.** Shared servers (`owned: false`) are offered
  with their own resource token. Plex Home users are listed from
  `clients.plex.tv/api/v2/home/users`; choosing one calls
  `…/home/users/{uuid}/switch` with the optional PIN, and then the resource
  list again with that user's token to get the server token for that user. The app then acts as
  that Plex user, and Plex's own restriction profile applies.
- **Libraries and metadata.** `/library/sections` (movie and show only);
  `/library/sections/{key}/all?type=…&includeGuids=1` paged with
  `X-Plex-Container-Start` / `-Size`, sorted `addedAt:desc` or `titleSort`;
  search with `title=` per section in parallel; detail
  `/library/metadata/{ratingKey}?includeGuids=1&includeExtras=0`; all
  episodes at once with `/allLeaves`; catalogue matching by title and year,
  then comparing the `Guid` ids, with the legacy-agent `guid` as fallback. A 30 s item cache and a 60 s episode cache.
- **Images.** `/photo/:/transcode` with width, height, `minSize=1`,
  `upscale=1` and the item's `thumb` or `art` path as `url`. Saved links carry
  only a mark naming the connection; an image-loader interceptor adds the
  current address and the token **as a query parameter** when it downloads.
  Artwork that is already an `http(s)` URL is loaded directly from that
  outside host.
- **Playback.** Direct play of `Part.key` when the container and codecs suit
  the device's player, else Plex's **universal transcoder**: `decision`, then
  `start.m3u8` with `protocol=hls`, `directStream=1`, `copyts`, a
  client profile sent in `X-Plex-Client-Profile-Extra`, and
  `transcode/universal/stop` at the end. Before direct play they
  read the first byte of the Part with `Range: bytes=0-0`; a `403` there is
  reported as "remote playback needs a Plex pass". A chosen
  audio or subtitle track is stored on Plex with
  `PUT /library/parts/{id}?audioStreamID=&subtitleStreamID=&allParts=1`
  Text subtitles (SRT, ASS, VTT, SMI) are fetched from the stream's `key`
  with the token header. The player gets
  the PMS URL and the token header itself.
- **Watch state.** Written to Plex: `/:/timeline` with `state`, `time`,
  `duration` and `X-Plex-Session-Identifier` during play, skipped for a stop
  that never started so it does not clear the resume point;
  `/:/scrobble` and `/:/unscrobble` when the user marks something watched. Continue watching is read from
  `/hubs/continueWatching/items`, with `/library/onDeck` as a fallback, and
  filtered to the selected sections by `librarySectionID`.

### What we take from it

- The plex.tv calls and their order: PIN, `user`, `resources`; a 2 s poll; a
  `404` on a fresh PIN counted as waiting; a PIN lifetime floor. Their code
  also shows that plex.tv may briefly answer `404` for a fresh PIN, which the
  PIN-expiry open question must account for.
- `/identity` as the first request to every candidate address and the
  `machineIdentifier` comparison — the same check this spec puts first.
- The request mapping: `type=1|2` on `/all`, `includeGuids=1` (they rely on it
  on current servers, which lowers the risk listed above), `title=` search per
  section, the `Guid` list with the legacy `guid` fallback for older agents,
  and `/allLeaves` for one-request episode matching.
- `/photo/:/transcode` with `minSize=1` and `upscale=1` for fixed sizes.
- Reading the first byte of a Part as a cheap check before a playback starts,
  and reading a `403` on a Part as Plex's remote-playback block, which gives
  the administrator a clear message instead of a generic failure.
- Treating Plex JSON leniently where versions differ (a tag id as a number in
  one release and a string in another), while keeping our response size caps.

### What we deliberately do differently

| Nuvio | Here | Why |
| --- | --- | --- |
| The device talks to PMS and gets the token, the PMS address and artwork from outside hosts | The browser and TV get same-origin paths only | Every byte goes through our proxy; no client holds a Plex credential or address |
| Artwork token in the query string | Token only in the `X-Plex-Token` header | Query tokens end up in logs and caches |
| Owned server without a resource `accessToken` falls back to the account token | Such a resource is listed as unavailable and cannot be attached; the account token is dropped after discovery | No account-wide token stored by choice |
| Server token synced to the user's cloud account | Token only in the local encrypted vault | Nothing leaves the NAS |
| Waiting PIN saved to storage | PIN only in memory, bound to the admin session | No credential material written to disk; fewer NAS writes |
| Plain `http://<lan-ip>` addresses added and relay offered | HTTPS addresses advertised for the resource only, no relay | A plain or relayed address cannot be bound to the resource, and HTTP shows the token on the network |
| Internet address preferred | The administrator picks; local listed first | The server sits beside PMS; the internet path would make PMS treat it as remote |
| Plex Home users and shared servers supported, Plex restrictions enforced by PMS | Owner-only v1, local grants enforced here | One Plex identity serves many local accounts; Plex's restrictions cannot stand in for ours |
| Plex universal transcoder | Original only, converted by our FFmpeg; the Plex vocabulary has no transcoder operation, so nothing can start (or need to stop) a Plex transcode session | No Plex transcode sessions, no `location` question, no Plex Pass dependency |
| Track choice saved with `PUT /library/parts/{id}` | Never | Read only: that writes the Plex user's preference |
| `/:/timeline`, `/:/scrobble`, `/:/unscrobble`; Continue watching from Plex | No writes from playing; local history. `/:/scrobble`, `/:/unscrobble` and `/:/rate` only for a mark made by the one account chosen for the connection (0.8.76) | History stays here; one owner token would mix every local account into the owner's Plex history |
| Rows of other sections dropped only from Continue watching | Every row checked for its section before use | Per-library grants are the security boundary here |

## Feature matrix

| Feature | v1 | Later | Not planned |
| --- | --- | --- | --- |
| Sign-in with the plex.tv PIN, owned servers | ✓ | | |
| A server's own name, published through *Custom server access URLs* | | ✓ with the TLS key pinned | |
| A free-text server address | | | ✗ (cannot be bound to the resource) |
| Servers shared by a friend | | ✓ after measuring filters | |
| Plex Home users or Plex restriction profiles as a feature | | | ✗ (local accounts and grants decide) |
| Automatic failover between local and remote addresses | | ✓ | |
| Relay connections | | | ✗ (2 Mbps, Plex-run hosts) |
| JWT tokens and 7-day refresh | | ✓ when PMS requires them | |
| Film and series libraries, browse, sort by name and date added | ✓ | | |
| Folder browse mode | | | ✗ (Plex sections are title lists; the shared setting offers titles only) |
| Search in a library | ✓ | | |
| Collections and playlists as rows | | only if built for every kind | |
| Plex hubs (Recently added, On Deck) | | | ✗ (Home uses local rules) |
| Posters, backgrounds, episode stills | ✓ | | |
| Season posters (the existing season poster field) | ✓ | | |
| Clear logos, banners | | only if built for every kind | |
| Matching catalogue titles by IMDb / TMDB / TVDB | ✓ | | |
| Direct original playback with local conversion | ✓ | | |
| Plex server-side transcoding | | | ✗ (conversion stays local) |
| Multi-part films (CD1/CD2) | | ✓ local concatenation | |
| External SRT subtitles | ✓ | | |
| ASS, VTT and image subtitles from Plex | | ✓ | |
| Intro and credits markers | | only if built for every kind | |
| Local watch state, Continue watching, favourites | ✓ | | |
| Writing watch state or ratings to Plex | | | ✗ |
| Copies to a library or a device | ✓ | | |
| Android TV, desktop apps, Samsung TV addon mirror | ✓ (the kind label only; no Plex-specific screens) | | |
| Statistics (provider calls, as Jellyfin and Emby have today) | ✓ under the same panel; each Plex request, both reads of the ownership proof included, counts in the existing categories | | |
| Music and photo libraries | | | ✗ (as for Jellyfin and Emby) |
| Live TV and DVR | | | ✗ |
| Per-library content-rating ceiling for child accounts | | ✓ as a local feature for every provider | |

## How the shared UI degrades

Where Plex offers less than Jellyfin, the same screen shows less. Each case is
a capability any provider can report; none is a Plex-only branch.

| Shared UI | Jellyfin / Emby | Plex v1 | What the user sees |
| --- | --- | --- | --- |
| Add media server | Address, user name, password | plex.tv code, then server and address choice | The same dialog with a different sign-in step |
| Library setting *Browse* (Folders / All titles) | Both | All titles only | The field shows *All titles* and cannot be changed (today it always offers both; slice 0 makes it follow the provider's reported modes) |
| Sort menu | Name, date added, size | Name, date added | *Size* is not offered for that library; a saved sort or a restored listing snapshot is normalised to a reported sort before the first request, and the server refuses an unreported one |
| Library tile picture | The shared order: mosaic of title artwork (unless preview artwork is off), then the icon | The same order | The same tile; no section artwork is fetched |
| Version list in sources | Every servable version | Single-file versions; a split film (CD1/CD2) is left out | The same list; a title with only a split version shows no remote source |
| External subtitles | SRT | SRT | The same |
| Server-side session reports | Sent | Not sent | Nothing visible |
| Removal | Attempts an upstream sign-out, logs a failure and removes locally anyway | Cannot sign out; one added sentence says where to remove the device | The same dialog with kind-neutral hints |
| Plain-HTTP or typed address | Allowed | Not offered | The address step lists only the server's HTTPS addresses |

## Data model and migration

No SQL migration. Everything lives where Jellyfin and Emby already live.

- **`state.json` `mediaConnections`**: `provider: "plex"`; `serverId` =
  `machineIdentifier`; `accountId` = the plex.tv user id; `baseUrl` = the
  chosen address; `allowLan` / `allowLoopback` as today (a `local` Plex
  address normally needs `allowLan`). No Plex-only display field; a
  failover list of addresses is deliberately not stored in v1.
- **`remoteLibraries`**: `remoteId` = section key; one new optional
  `remoteUuid` = the section `uuid`, required for Plex records and absent on
  Jellyfin and Emby ones; `type` `movie` or `series`, never `mixed`;
  `browseMode` `folders` refused for Plex records.
- **Vault**: one file per connection holding the resource token; the AAD
  already binds the provider, so a Jellyfin ciphertext can never be read as a
  Plex one.
- **`personal_rows` (`remoteMedia`)**: provider `plex`, `itemId` =
  rating key, and two new optional fields: `guid` (bounded `plex://…`
  string) and `libraryUuid` (the section `uuid`). For Plex rows the card
  projection, state lookup, retention (`stillAttached`) and orphan recovery
  match on the section `uuid` as well as the key, so a section that reused an
  old key never shows the old section's titles on anybody's Home.
- **`download_jobs.data` `remoteDownload`**: provider `plex`,
  `mediaSourceId` = Part id; subtitle indexes = positions among the Part's
  sidecar streams (see the request mapping); plus the
  Part's changestamp and size when the partial file was started, for the
  resume check. The `schemaVersion` stays; old jobs simply lack the optional
  fields.
- **Backups**: the metadata export carries a Plex connection like any other
  (no token, no `endpoint` secret, no grants); restoring it needs a new
  **Sign in with Plex**, the existing contract.
- **Downgrade**: an older release must leave Plex records alone. Slice 0
  makes every reader keep rows with an unknown provider (see item 9 above),
  and a connection with an unknown provider shows as unavailable instead of
  failing the list. Slice 0 must be released before slice 1.

## Security review checklist

Points the implementation of each slice must show in its tests:

- The plex.tv account token never appears in a response, a log line, an
  error, a backup or `state.json`, and is gone from memory once the resource
  list is read. The PIN code appears only in the one approval link returned
  to the administrator who created it. Tests cover cancellation, expiry and
  upstream errors as well as the happy path.
- The resource token is sent only as `X-Plex-Token` to the verified base URL;
  a test asserts no request URL — PMS or plex.tv, including the inner
  `/photo/:/transcode` `url` — contains it.
- `Part.file`, section `Location` paths, plex.tv connection URIs and
  `machineIdentifier` never reach a member's response; addresses reach only
  the administrator's sign-in dialog and connection view.
- plex.tv requests go only to the two fixed hosts on public addresses, with
  `allowLan`, `ALLOW_PRIVATE_ADDONS` and `ALLOW_ADDON_HOSTS` all set.
- A resource or connection index from the request selects only from the
  server's own held list; a URL in the same request is ignored.
- `/identity` must match before the token is ever sent to a base URL
  (identity first, token second), at attach, at reauthentication, at every
  session start and before the sign-out on removal; a mismatch produces zero authenticated requests.
- Plex base URLs are HTTPS with a certificate valid for their name; plain
  HTTP is refused.
- The ownership proof's runtime protocol (owner read succeeds, no-token read
  refused) runs at attach, reauthentication, session refresh and in the
  playback and copy guards, and a failure drops the whole runtime; the
  foreign-credential matrix is a one-off release qualification (see
  [Which account](#which-plex-account-and-whose-grants-apply)).
- A token is sent only to a `*.plex.direct` HTTPS address plex.tv advertised for the
  selected owned resource; a valid but unrelated HTTPS host answering the
  right identity receives zero authenticated requests.
- Remote artwork and mosaics are revalidated by the browser on every use, under
  versioned URLs so old `immutable` copies are never reused.
- A Part path verified for one playback is never served to another.
- Every projected, cached or proved row carries the attached section; a row
  of another section is dropped. Section key and `uuid` both match.
- Section and item ids are typed targets; a section key never reaches an item
  request.
- The PIN routes are same-origin, `no-store` (mutations also JSON-only), session-bound,
  single-use and denied in restricted mode.
- A PMS `302` on artwork or originals is refused, not followed.
- Every new route under `/api/media-servers/plex/…` is administrator-only by
  absence from `USER_ALLOWED` (`roles.ts`). No member route is added: Plex
  libraries use the existing `/api/remote-libraries/…` routes, which are
  already in `USER_ALLOWED` and `CHILD_ALLOWED`.
- Revocation: removing an account from a grant, disabling the library or the
  connection, or reauthenticating stops a running Plex playback and pauses a
  running copy within one guard period, as for Jellyfin.

## Risks

| Risk | Effect | Mitigation |
| --- | --- | --- |
| PMS switches to JWT-only tokens | Stored tokens stop working; every connection needs a new sign-in, then every 7 days a refresh | A later slice adds the Ed25519 device key (a second secret in the vault) and refresh; until then a 401 shows *Sign in again* |
| Plex's paywall or terms cover re-serving to remote viewers | Owner's use may break the terms or be blocked | No spoofing; PMS answers surface as-is; owner reads the terms before release |
| `ratingKey` changes after a library rebuild | Local history detaches | `guid` stored for a later reconciliation |
| Range not honoured on some PMS builds | No seeking, no read-ahead, no resume | Measure; refuse rather than serve unseekable |
| `includeGuids=1` is not in the 1.2.5 specification | No external ids, no catalogue matching | Measure; fall back to the detail read, which carries `Guid[]` on agent-matched items |
| `plex.direct` names blocked by router DNS-rebinding protection | Local HTTPS address fails, and plain HTTP is refused | The administrator allows `plex.direct` in the router (Plex documents it); the message says so |
| No owner-only read survives the negative controls, or sections have no stable `uuid` | Ownership or library identity cannot be proved per session | Release gate: Plex does not ship until both are measured to hold |
| The stored resource token may be the owner's account token | A leaked state + vault + key set gives the owner's Plex account | Treated as an account-wide credential until measured; the set is already documented as a credential |
| Removing the device in Plex may not kill the resource token | A leaked vault stays useful upstream | Measure; the removal dialog says what was measured |
| A grant of a Plex library to a child exposes everything in it | Adult titles visible to a child | Same as today for every provider; a rating ceiling is a later local feature |
| The Jellyfin/Emby boundary refactor in slice 0 regresses them | Existing users lose remote libraries | Slice 0 is behaviour-neutral, keeps every existing test green, and ships alone |
| Plex rate limits on plex.tv (`429`, code 1003) | Sign-in fails | plex.tv is touched only during sign-in; poll at most every 2 s; cool-down on `429` |
| Existing UI copy says nothing reaches the remote server, while Jellyfin and Emby do receive session reports | Misleading text, unrelated to Plex | Separate follow-up; Plex itself sends no reports |
| Inherited cache gaps (long-lived artwork caching in browsers and the TV addon, mosaic sent after an unguarded composition, cached remote Home cards) | A revoked grant keeps showing posters or titles for a while | Server-side ones fixed in slice 0 for every provider; the Home cache rule (approved 2026-12-07) lands in slice 4 for every provider |

## Slice plan

Slice 0 ships on its own. Slices 1–5 are merged one by one, each with tests
that fail without it, but the provider stays unready (slice 0, item 12) and
the **Plex** choice is not offered until slices 1–5 are merged and slice 6's
Android TV checks pass: a Plex library that can be browsed but not played,
resumed or copied would be a Plex-only state on screen. No feature flag beyond
that readiness check.
Every slice that adds an `/api` route keeps it administrator-only; every slice
that adds text writes it into all ten web catalogues and, for TV, through the
generated strings.

### Slice 0 — generalise the boundary (no visible change)

Provider registry and one label helper per client (web, Android TV); kind-aware
transport and provider factories; the shared socket-guard core split from the
Jellyfin/Emby vocabulary; policy filled by the provider; playback admission
and reports as optional capabilities; provider-reported browse modes and
membership proof; identity compared before the first token-bearing request;
typed library and item targets in proofs, cursors and artwork; the
provider-readiness check in the shared access predicate; unknown-provider rows
kept by every reader; the Android TV favourite's `"jellyfin"` default
removed (items 1–12 above). Also, for every provider: remote artwork and
mosaic responses change from `private, max-age=31536000[, immutable]` to
`private, no-cache` with a validator, answered `304` only after the current
account passes the grant check. Today a shared browser can show an adult
profile's cached poster to a child profile from history without asking the
server; the cost is one conditional request per image, served from the
existing server-side image cache. The same applies to the Samsung TV addon
mirror's own artwork responses (`routes/tv-addon.ts`, which set
`private, max-age=86400` after `readArtwork`), and the mosaic route moves its
`mosaics.compose` step inside the guarded operation, so the final actor,
grant and generation checks run after composition and immediately before the
bytes are sent (today a grant revoked while a composition is queued still
gets the image). A header change does not reach images a browser already
holds as `immutable` for a year, so the protected artwork and mosaic URLs also
get a new version segment, including URLs restored from the clients' preview
caches; a test upgrades with a warm old cache, and the existing header
assertions change explicitly. Jellyfin and Emby behave
exactly as before; every existing test stays green. Size: L, server mostly.

### Slice 1 — sign in and attach libraries

plex.tv transport; PIN routes; the sign-in step inside the existing **Add
media server** dialog; owned-server and address choice; identity, version and
token checks; vault write; library discovery and attach with grants;
reauthentication; the kind-neutral Settings, removal and detach texts (all ten
catalogues). The provider stays unready (see the slice plan's opening), so
tests try each path with a granted member and expect a refusal.
Before coding, the open questions marked *slice 1* are measured on a local test
PMS (never against a third-party server). Size: L.

### Slice 2 — browse, search, detail and artwork

Section title pages, season and episode pages, library search, detail with
external ids, the membership proof, artwork through the photo transcoder and
the image cache, the mosaic, and the provider-call statistics under the same
panel (each Plex wire request mapped to an existing counter category, both
ownership-proof reads counted) (its hint text stops naming only Jellyfin and Emby). When the provider
becomes ready, Plex libraries are visible to granted accounts on the web,
desktop, Android TV and the Samsung TV addon mirror (all read the same routes).
Two requirements reach beyond the Plex adapter:

- **No outside image hosts for Plex bytes.** A Plex `thumb` or `art` that is
  an outside `http(s)` URL is omitted (see the request mapping), never handed
  to a client, and cast photos from Plex are dropped. The
  detail view can still show catalogue enrichment (TMDB posters, cast photos)
  for a matched title; those follow the existing secure-mode setting exactly
  as for Jellyfin and Emby, and the documentation says so rather than
  promising that a Plex detail page loads nothing from outside. Whether
  enrichment images should always be proxied is a separate, provider-wide
  decision.
- **Android TV memory cache.** The TV app revalidates artwork over HTTP
  (`CacheControlCacheStrategy` in `AppRoot.kt`), but a decoded poster in the
  image loader's memory cache is shown without asking the server. Grant-
  protected remote artwork must skip memory-cache reads, or the cache must be
  cleared when the account's grants change, so a revoked library's posters
  are not redrawn. This applies to Jellyfin and Emby too and is tested with a
  warm loader.

Size: M.

### Slice 3 — playback

Versions from `Media`/`Part`, sealed references, the ranged original through
the proxy and read-ahead, local FFmpeg conversion, external SRT subtitles,
error mapping, the playback guard. Size: M.

### Slice 4 — watch state, Home and catalogue sources

Local position, watched and favourites for Plex items; Continue watching and
the Home rows; retention; Plex copies as sources of catalogue titles and
episodes (external-id matching); lists and film-series availability with a
Plex label. No writes to Plex. Size: M.

One inherited gap is closed in this slice: the web client keeps the
whole Home, remote cards included, in `localStorage` per account
(`home-cache.ts`) and draws it after sign-in but before the first Home
response. A member who lost a library grant on another device sees that
library's cards again for a moment on the next load. By the design principle
this cannot be a Plex-only rule. **Decision, approved by the owner on
2026-12-07:** the cached Home is drawn with every grant-dependent part redacted
— remote playback targets (a `resume-catalogue` card can carry one), remote
artwork borrowed by a file or catalogue card, and remote availability — and
each part returns only when **its own row** response confirms it, since Home
refreshes rows in separate requests. Local and addon content still draws at
once. A test revokes a grant, delays that row's response and checks a merged
catalogue card shows no remote target or artwork meanwhile. This changes the first paint the owner tuned earlier; the owner
accepted that for every server kind.

### Slice 5 — copies to a library or a device

Download admission, the durable reference, resume, sidecar subtitles,
revocation during a copy. Size: S–M.

### Slice 6 — Android TV verification

The TV already reads the neutral routes from slice 2; this slice checks every
Plex entry point on the emulators (API 24 floor, API 28 phone, API 31 and 34
TV) and on the owner's Philips television, fixes what is found, and takes the
screenshots. Size: S.

### Later

Friends' shared servers; JWT tokens and refresh; address failover; custom
server names with a pinned key. Anything user-visible — collections and
playlists, more subtitle formats, multi-part films, markers, a per-library
content-rating ceiling for child accounts — only as a feature for every kind.

## Open questions to measure in slice 1

Each must be answered on a local test PMS, with a throwaway Plex account,
before the slice that depends on it:

| Question | Needed by |
| --- | --- |
| Is `GET /library/sections` the same as the documented `GET /library/sections/all`? | 1 |
| Is there a side-effect-free owner-only read (`GET /security/resources`?) that passes every negative control listed under the ownership proof? **Release gate.** | 1 |
| Does every section carry a `uuid`, and does it stay the same across a PMS restart and change on a re-created library? **Release gate.** | 1 |
| Do `children`, `grandchildren`, `/all` and search rows all carry `librarySectionID`, and the container or rows `librarySectionUUID`? | 2 |
| For an owned server, is the resource `accessToken` equal to the account token, and can it call plex.tv? | 1 |
| Does removing the device under Authorized Devices invalidate the resource `accessToken`? | 1 |
| What does a strong PIN's `expiresIn` say today, and what does polling an expired PIN return? | 1 |
| Does `includeGuids=1` still work on 1.43.6, and does the plain detail carry `Guid[]`? | 2 |
| Does `/photo/:/transcode` authorise a token-less inner `url` from the outer header token? | 2 |
| Does `/library/sections/{key}/all` accept a `guid` filter, or only `title`? | 4 |
| Does `GET {Part.key}` answer `Range` with `206` and `Content-Range`, and `HEAD`? | 3 |
| Does a plain Part read ever answer `503`/`509` without a prior decision call? | 3 |
| Which subtitle `ext` values does `/library/streams/{id}` serve for a sidecar? | 3 |
| Does a Part read count as a "download" for Plex when `download=1` is absent? | 5 |

## Implementation notes (0.7.212)

Settled while building and testing against a local PMS and the owner's
Synology Plex; the sections above are otherwise unchanged.

- **Not yet measured:** the ownership proof against a real plex.tv friend or
  managed (Plex Home) account. Owned servers were tested end to end.
- An empty PMS page carries no `Metadata` key and is read as an empty page.
- Progress keys carry the section UUID, so a rebuilt server that reuses rating
  keys never mixes watch state; remote artwork cache keys carry it too.
- Playback guards reuse the 30-second session facts (`freshGuardFacts: false`)
  instead of proving the account for every byte range: 44 control requests in
  30 s of playback became 5. See
  [Plex measurement](media-server-request-audit.md#plex-measurement-07212).
- Catalogue matching answers from a warm ten-minute section index before any
  guid query, and callers that miss together share one scan of the section.
- A season of a show is paged within the season, so episodes beyond the first
  200 of a long show are found; play-random under a show or season reads only
  that parent's episodes.
- A resumed copy is refused when the part's version stamp changed after the
  resume was planned; its next start begins from the first byte.
- A second sign-in from the same admin session replaces the pending one, and
  signing in again offers only that connection's own server.
- The development harness (`PLEX_DEV_PLEXTV_URL`, `PLEX_DEV_ALLOW_HTTP`,
  `scripts/plex-dev-fixture.mjs`) works only with `NODE_ENV=development`; see
  [Configuration](configuration.md#development-only).

## Sources

Plex: the PMS API specification 1.2.5 and its authentication section
([developer.plex.tv/pms](https://developer.plex.tv/pms/)); Plex support
articles on secure connections, relay, remote playback requirements, Remote
Watch Pass, managed users, Plex Home, parental controls, restricting shares,
watch-state sync and the trademark guidelines; the Plex forum threads on JWT
authentication (November 2026) and the PMS release thread (1.43.6.11212); the
open-source client python-plexapi for behaviour the specification does not
cover. The researcher's notes with every link are kept outside the repository
with the analysis session.

Repository: the boundary map was made from `main` at 0.7.211
(`media-server-types.ts`, `media-server-provider.ts`,
`media-server-security.ts`, `media-server-manager.ts` and their consumers).
