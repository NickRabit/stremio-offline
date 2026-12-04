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
browser session, write settings, enqueue downloads or request an arbitrary remote
URL. Log routes without bearer credentials. Keep private responses out of shared
HTTP caches. Shared internal image bytes may be reused after authorization.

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
4. Add catalogue and metadata resources together with protected image delivery.
   Verify all emitted image fields, including nested episode stills, from a
   cold and warm cache with two accounts, distinct grants and a restricted child.
   A copied image URL must stop working after its issuing installation loses
   access. Capture a TV network trace using an upstream request log for
   comparison. A previously downloaded image may remain in the client's cache.

Follow the [Samsung TV roadmap](roadmap.md#samsung-tv-addon) for catalogue
paging, genre selection and device acceptance. Record which Stremio and Nuvio
versions were actually exercised before describing Samsung compatibility as shipped.
