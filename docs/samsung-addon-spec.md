# Private Samsung TV addon

The installation belongs to one Stremio Offline account. A household may install
different URLs for different people. Stremio and Nuvio can sync the URL, so
everyone who can use that installation can exercise that account's read access.
Show this consequence when issuing the URL. The external player's own profile
name conveys no authority.

## Identity and visibility

Issue a random, revocable bearer credential after authenticated provisioning.
Use one active installation per account initially. Reissuing rotates it across
all clients using it. Bind it to the immutable account ID and current account
secret. Keep a verifier at rest and show the credential only at issuance. A
browser logout from one device leaves the installation usable. Rotation of the
account secret invalidates the old installation. A disabled or missing account
cannot read. Apply the server's password-change and mandatory sign-in setup
gates when provisioning and serving external reads.

An adult provisions their own installation. An administrator may provision one
on behalf of a child, explicitly naming the child as the owner. Resolve each
request against the owner as they are now. A selected library or catalogue is
a narrowing preference. The owner must still have access to the actual content.

| Request | Required behavior |
| --- | --- |
| Manifest, catalogue, genre options and search | Include only active sources and libraries the owner can browse. Filter before counting, paging or deriving genre options. |
| Metadata, episode and stream lookup by ID | Apply the same rules even if the caller already knows an ID. Return no identifying detail for an inaccessible private title. For public IMDb IDs, each returned source must be independently accessible. |
| Local file, remote original or addon stream | Bind a playback grant to its installation and concrete source. Recheck after asynchronous resolution and at consumption. Revocation reaches active transfers. Keep provider credentials and HLS children on the NAS. |
| Posters, backdrops, logos and episode stills | Every artwork URL emitted by our manifest, catalogue and metadata points to our instance. Use an opaque grant bound to the visible object and image role. Validate current access before serving cached bytes as well as a cold fetch. |
| Subtitles and artwork from a remote library | Apply its live library and connection grants, including generation checks. Return NAS URLs. Links in cards supplied by another client's addon are outside this contract. |
| Child profile | Allow granted libraries. Upstream addon lookup additionally requires Catalogue browsing and a granted addon. Turning it off takes effect for direct IDs and issued resources too. |

Keep external reads scoped to addon resources. The installation cannot create a
browser session, write settings, write personal data other than playback
positions, enqueue downloads or request an arbitrary remote
URL. Log routes without bearer credentials. Keep private responses out of shared
HTTP caches. Shared internal image bytes may be reused after authorization.

## Catalogues: the app's rows on the TV

Browsing in Stremio or Nuvio should feel like the account's own Home and
catalogue in this app, with every row kept apart. The manifest publishes one
catalogue per row; nothing is merged across sources.

- **Home.** The account's [Home layout](home-spec.md) decides the rows shown on
  the TV client's Home, in the same order and with the same names, in the
  account's interface language: Favourites, Recently added, New episodes, Ready
  to play and every addon catalogue feed the account placed there. Hidden rows
  stay off. Continue watching is the TV client's own. The client's playback
  reaches the app's row through [player events](#player-events).
- **Libraries.** One film row and one series row per library the account sees,
  named after the library, as the app's library view separates them.
- **Jellyfin and Emby.** Every remote library the account sees through a
  connected Jellyfin or Emby server gets one film row and one series row, like
  a library on the NAS, with search and paging. Its titles open their detail,
  episodes and artwork through the NAS, and its files are offered as sources
  next to the local copies through the app's media-server transport. The TV
  never contacts the media server itself, and its address and token never reach
  the TV. The account's live library and connection grants apply to every row,
  meta, image and stream, and losing one cuts a film that is already playing,
  as on the web.
- **Addon catalogues.** Every catalogue of every addon the account may use is
  its own row named `<Addon> – <Catalogue>`, for example `Sosáč – Populární`,
  with that addon's genre options, paging and search. Rows not on the account's
  Home stay reachable in Discover only; in Stremio that needs a required extra,
  to be verified on the device. Requests go through the app's existing
  catalogue page cache, so a TV browsing a row costs the addon no more than the
  web does.
- **Titles and details.** A title from an addon row opens our `meta` resource,
  answered from that addon through the NAS, so its detail and episodes work
  without the addon installed on the TV. Its streams come from our `stream`
  resource: local copies first, then the account's addon sources. Titles keep
  the addon's IDs, so the manifest's `idPrefixes` grow with the prefixes of the
  addons it mirrors; a non-IMDb ID is resolved only by the addon that owns its
  prefix. Every artwork field points to the NAS (see the table above).
- **Access.** A child sees addon rows only with Catalogue browsing and only
  from granted addons. The manifest is derived per installation from the
  current Home layout, grants and addons; a client that still shows an old row
  gets an empty answer the moment the account lost it. Stremio and Nuvio
  refresh a stored manifest at different times; record when each picks up a
  change of layout on the device.
- **Duplicates.** An addon installed directly in the TV client still shows its
  own rows beside ours. The installation dialog says so and suggests removing
  it from the TV, since ours carries the same rows through the NAS.
- **Size.** Every row, name and genre list counts toward the manifest budget
  (see the roadmap). If the account's rows exceed it, the Home rows win and
  the remaining Discover rows are chosen per installation in settings.

## Player events

The manifest declares the protocol's `player` resource for films and series. The
client then calls `/player/{type}/{videoId}/action=…&currentTime=…&duration=….json`
(milliseconds) on a start, a pause, a settled seek and a stop, and ignores the
answer. `recordProgress` in [personal.ts](../server/src/routes/personal.ts) writes
it by the rules of `POST /api/progress`, for the account the link belongs to.

- **Which title.** An IMDb id becomes `movie:<id>` or `series:<id>:<s>:<e>`. A
  `soff:` id, and any title of an account with no catalogue to ask, is kept under
  its library file. An addon's own episode id is looked up in that addon's episode
  list and kept under `series:<videoId>`, as the web does. A title nobody can name is not kept. `soffr:` ids are not declared: their
  position belongs to the media server.
- **An older position.** A client opens a title where it remembers it itself, which
  may be behind the app. A start that opens a title only marks that place, and
  nothing is written until an event is at least 30 seconds away from it. A jump
  right after opening moves the mark. The route remembers what the app kept after
  its own write; when that changed, another device went on with the title, and the
  TV counts again from where it last was. Devices sharing one link are told apart by
  address and user agent.
- **What is ignored.** No duration, a position under 30 seconds, and a start or
  pause past 94 %. Only a stop there finishes a title.
- **Order.** Events of one link are written one after another. The link, the
  account and its addons are checked again after the title lookup.
- **Limits.** 120 events a minute per link. HEAD writes nothing. Trackers are not
  told, because the clients have their own Trakt connection.
- **Privacy.** The client sends every matching title, whichever addon it played
  from. The account's position tracking switch turns the writing off.

## Delivery sequence

1. Implement installation credentials and share the existing content visibility
   decision with browser reads. Exercise isolation and rotation before exposing
   an endpoint. This internal change needs no schema migration for old accounts.
2. Connect authenticated issue, rotation and revocation to settings. Serve a
   stream-only manifest and implement local IMDb film and episode playback as
   the first installable slice. Validate cookie-free HEAD and Range through the
   production app, including permission withdrawal while a file is playing.
3. Add approved remote sources, HLS playlists, segments, keys and subtitles.
   Verify a cached source can be selected and playback can resume after expiry.
4. Add library rows and the account's Home rows with metadata resources and
   protected image delivery, as described in [Catalogues](#catalogues-the-apps-rows-on-the-tv).
   Verify all emitted image fields, including nested episode stills, from a
   cold and warm cache with two accounts, distinct grants and a restricted child.
   A copied image URL must stop working after its issuing installation loses
   access. Capture a TV network trace using an upstream request log for
   comparison. A previously downloaded image may remain in the client's cache.
5. Mirror every addon catalogue the account may use as its own row, with genre
   options, paging, search and `meta` answered through the NAS. Verify on the
   device that the TV's Home matches the account's Home layout, that a change of
   layout or of a child's grants reaches the TV, and that addon rows stay
   separate from library rows and from each other.

6. Add Jellyfin and Emby libraries: rows, meta, artwork and playback through
   the media-server transport. Test against a local Jellyfin only, never a
   third-party server with request quotas. Verify that revoking a remote
   library or a connection reaches a row, an image URL and a running film.

Follow the [Samsung TV roadmap](roadmap.md#samsung-tv-addon) for catalogue
paging, genre selection and device acceptance. Record which Stremio and Nuvio
versions were actually exercised before describing Samsung compatibility as shipped.
