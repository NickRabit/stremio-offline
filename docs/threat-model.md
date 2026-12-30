# Threat model

What Stremio Offline protects, from whom, and what it does not try to protect.
It is written for people who change the code or review a release. If you run the
server, [SECURITY.md](../SECURITY.md), [Accounts](users.md) and
[Configuration](configuration.md#reverse-proxy-and-client-address) are the pages
for you.

Every protection named here points to the code that provides it, to a test of it,
or to both. `scripts/threat-model.test.mjs` checks in CI that each named file
exists and that each quoted test is still in it. A protection without such a
pointer does not belong here.

## What is worth protecting

| Asset | Where it lives |
| --- | --- |
| The computer or NAS the server runs on, and the home network behind it | the server process, FFmpeg, the mounted folders |
| Passwords, PINs, two-factor secrets, session and device cookies | `state.json`; the cookie on each device |
| Addon addresses, which often carry a debrid or indexer token | `state.json`, server backups |
| Tokens for Jellyfin, Emby, Plex and Trakt | an encrypted vault beside `state.json`, its key in a separate file |
| What each account may see, and what it watched, marked and rated | `state.json` and the SQLite database |
| Files in the libraries, and every file outside them | the download and library folders |
| What people install: the image, the desktop packages, the TV app, the Kodi add-on | GitHub Releases, GHCR, Docker Hub, the server itself for Kodi |

## Who might attack

- **A stranger** who can reach the server's port or its public address, or whose
  web page is open in a browser of somebody signed in.
- **An account of the household** that wants more than it was given: another
  person's history, a library it was not granted, an administrator's settings. A
  child account is the strictest case.
- **An addon.** Its author, or whoever took over its server, decides every title,
  picture, address and subtitle it returns.
- **A media server or another service** the instance talks to, once it is
  compromised.
- **Whoever holds a link** made for another device: the private addon link for
  Stremio and Nuvio, an AirPlay link, a pairing code.
- **Another app or page on the same device** as the desktop, television or Kodi
  client.
- **Somebody on the way to a release:** a pull request from a fork, a hijacked
  action or dependency, a stolen registry password.

An administrator of the instance is trusted. They install addons, choose folders
and read the settings, so nothing here protects the server from them.

## Where trust ends

```mermaid
flowchart LR
    subgraph clients["Clients"]
        WEB["Browser"]
        DESK["Desktop app"]
        TV["Android TV"]
        KODI["Kodi"]
        PHONE["iPhone, iPad<br/>saved films"]
        PRIV["Stremio, Nuvio<br/>private addon link"]
    end
    PROXY["Reverse proxy<br/>HTTPS"]
    subgraph host["NAS or computer"]
        SERVER["Server"]
        FF["FFmpeg"]
        DATA[("Data folder,<br/>secrets")]
        LIB[("Libraries")]
    end
    ADDONS["Addons and<br/>their streams"]
    MS["Jellyfin, Emby, Plex"]
    PUSH["ntfy, Web Push,<br/>Trakt, TMDB"]
    REL["GitHub: source,<br/>workflows, releases"]

    clients --> PROXY --> SERVER
    SERVER --> DATA
    SERVER --> LIB
    SERVER --> FF
    SERVER --> ADDONS
    SERVER --> MS
    SERVER --> PUSH
    REL -->|"image, packages, APK"| host
    REL -->|"packages, APK"| clients
```

| Boundary | What crosses it | Rule |
| --- | --- | --- |
| Client to server | every API call | A request without a live session gets 401, apart from a short list of open paths. A route nobody has classified is refused to ordinary accounts. [`roles.ts`](../server/src/roles.ts), [`roles.test.ts`](../server/src/roles.test.ts) "every registered route is either open to ordinary accounts or named administrator-only" |
| Proxy to server | the client's address | Forwarding headers count only from the addresses in `TRUST_PROXY`. [`client-address.ts`](../server/src/client-address.ts), [`client-address.test.ts`](../server/src/client-address.test.ts) "resolveClientAddress trusts nobody by default" |
| Addon to server | JSON, media, pictures, redirects | Data only; addon code never runs. Every address goes through [`security.ts`](../server/src/security.ts) |
| Addon to client | titles, pictures, subtitles, sources | In secure mode the page may load nothing but this server. [`secure.ts`](../server/src/secure.ts), [`secure.test.ts`](../server/src/secure.test.ts) "the policy lets nothing but this instance load anything". A source reaches a client as a handle without the provider's address: [`media-resources.test.ts`](../server/src/media-resources.test.ts) "public sources allowlist fields and never contain provider addresses or encoded credentials" |
| Server to FFmpeg | an address or a playlist | FFmpeg gets an address of this server, valid only inside the running process. [`internal-url.ts`](../server/src/internal-url.ts), [`downloads-hls.test.ts`](../server/src/downloads-hls.test.ts) "an HLS download hands FFmpeg only an internal proxied URL and releases its claim" |
| Media server to server | JSON, media, pictures | Its own transport with its own address rules, no redirects. [`media-server-security.ts`](../server/src/media-server-security.ts), [`media-server-security.test.ts`](../server/src/media-server-security.test.ts) "a redirect is refused and an oversized body is cut off" |
| Server to notification services | an address the user typed, a short text | [`notifications/outbound.ts`](../server/src/notifications/outbound.ts), [`notifications/web-push.ts`](../server/src/notifications/web-push.ts) |
| Server page to the desktop app | requests to the computer | Only the page of the server the app itself runs may ask. [`bridge-sender.ts`](../desktop/src/bridge-sender.ts), [`bridge-sender.test.ts`](../desktop/src/bridge-sender.test.ts) "a remote server's page is refused, even at the same origin" |
| Release to user | image, packages, APK | Built from a tag, scanned, checksummed and attested. [`release.yml`](../.github/workflows/release.yml), [`release-workflows.test.mjs`](../scripts/release-workflows.test.mjs) |

## Abuse cases

### An address that leads into the home network (SSRF)

An addon returns `http://192.168.1.1/` or a cloud metadata address as a stream, a
picture or a redirect, and the server fetches it for the attacker.

- Private, loopback, link-local, mapped, NAT64 and other special addresses are
  refused: [`address-policy.ts`](../server/src/address-policy.ts),
  [`security.test.ts`](../server/src/security.test.ts) "mapped metadata, NAT64 and site-local literals are refused".
- Redirects are followed by hand and each step is checked again. Headers that
  could carry credentials are dropped once the origin changes:
  [`security.test.ts`](../server/src/security.test.ts) "redirect bodies are canceled and credentials cannot return after an origin change".
- A playlist is rewritten, so its variants, segments and keys come back through
  the server too: [`media-playlist.test.ts`](../server/src/media-playlist.test.ts) "rewrites variants, tracks, keys, maps, parts and segments while dropping metadata".
- Notifications have rules of their own. A web push goes only to the known push
  services: [`notifications/web-push.test.ts`](../server/src/notifications/web-push.test.ts) "the push endpoint allow-list is exact and refuses SSRF inputs".
  An ntfy server on the local network needs the administrator's consent, and
  loopback is always refused:
  [`notifications/outbound.test.ts`](../server/src/notifications/outbound.test.ts) "loopback stays refused even with allowLan and never opens a request".

- A protected online source goes further. Its addresses have to be HTTPS and public
  even where addons may live at home:
  [`security.test.ts`](../server/src/security.test.ts) "an address reached for a browser stays off the home network even where addons may live on it".
  A viewer can reach only what the film's description or its playlists name:
  [`dash-manifest.test.ts`](../server/src/dash-manifest.test.ts) "only paths the description named are answered",
  [`hls-manifest.test.ts`](../server/src/hls-manifest.test.ts) "only what the lists named is answered".
  The service's addresses and tokens stay on the server:
  [`routes/online.test.ts`](../server/src/routes/online.test.ts) "a film plays through this server and the player never learns where it comes from".

What remains: `ALLOW_PRIVATE_ADDONS=1` opens the whole local network to every
installed addon, and `ALLOW_ADDON_HOSTS` opens the hosts it names. Both are the
operator's decision and off by default.

### A name that changes its answer (DNS rebinding)

Against the server: a name answers with a public address when it is checked and
with a private one when the connection opens. The address is therefore checked
again at the moment of connecting:
[`security.test.ts`](../server/src/security.test.ts) "a name that rebinds between the check and the connection is refused without a request".

Against the desktop app: a web page points its own name at `127.0.0.1` to read the
local server. The desktop's server answers only to its own names:
[`host-check.ts`](../server/src/host-check.ts),
[`host-check.test.ts`](../server/src/host-check.test.ts) "the loopback check refuses a rebound name, another port and a missing Host".

What remains: a Docker install accepts every name, because the server cannot know
which names its owner uses. A rebound page would still have to sign in, since the
session cookie belongs to the real name. Create the first account right after the
installation.

### Another account's data

An account asks for an identifier that belongs to somebody else: a playback, a
download, a list, a library.

- Resources belong to the session that made them:
  [`media-resources.test.ts`](../server/src/media-resources.test.ts) "resources enforce owners, scope, expiry, revocation and deduplication".
- A library that was not granted looks like one that does not exist, nested
  folders included: [`library-visibility.test.ts`](../server/src/library-visibility.test.ts) "browsing into a library the user may not see answers like one that does not exist".
- The same holds for a library on a media server:
  [`media-server-access.test.ts`](../server/src/media-server-access.test.ts) "remoteLibraryVisibleTo requires an enabled, configured library and connection".
- Every route closed to a child is listed and tried:
  [`roles.test.ts`](../server/src/roles.test.ts) "a child is refused every route in the policy's refused table while an ordinary account passes".
- Files stay inside the library root:
  [`library-path-traversal.test.ts`](../server/src/library-path-traversal.test.ts) "thumb refuses a file traversal and answers like a missing picture".
- Each television link and each viewer in a shared session is checked by their own
  rights: [`live-server.test.ts`](../server/src/live-server.test.ts) "two accounts watch one file in step, and an account without the library learns nothing about it".

What remains, on purpose: a child account with catalogue browsing off can still
ask for the copies of a title in the libraries it was granted
(`/api/local-streams`).

### A session that should be over

Somebody signs out, is disabled, changes a password or loses a library, and the
old cookie or link is used again.

- A session names its account and is signed with that account's own secret, so a
  change of the secret ends all of them. A single one is revoked by its
  identifier: [`auth.ts`](../server/src/auth.ts).
- What the account holds open is closed with it:
  [`revocation.ts`](../server/src/revocation.ts),
  [`revocation.test.ts`](../server/src/revocation.test.ts) "signing out everywhere reaches what the account holds open and leaves its downloads alone".
- AirPlay and pairing follow the sign-in they came from:
  [`airplay-access.test.ts`](../server/src/airplay-access.test.ts) "AirPlay grants never extend the login lifetime",
  [`pairing.test.ts`](../server/src/pairing.test.ts) "approval is bound to the precise user, sid and secret generation".
- The private addon link is a credential without a password. It is shown again only
  after the password, and a new link or a removed one stops the old one:
  [`routes/tv-addon.test.ts`](../server/src/routes/tv-addon.test.ts) "a ticket that outlived its link's secret neither counts as use nor brings a dead link back to the list".

What remains, on purpose: a download or playback that is already running does not
ask for its rights again with every request, so losing a library may let it finish.

### Another page acting for a signed-in person

A page from elsewhere, or another application on the same machine under a different
port, has the visitor's browser send a request to the server.

- Over HTTPS, and on the computer itself, browsers say what kind of page a request came
  from. A change asked for by any page but the app's own is then refused before the
  session is looked at:
  [`foreign-request.ts`](../server/src/foreign-request.ts),
  [`foreign-request.test.ts`](../server/src/foreign-request.test.ts) "a change asked for by another site's page is refused, a read and the app's own change are not",
  and in a real browser [`foreign-page.spec.ts`](../e2e/tests/foreign-page.spec.ts) "a page on another port of the same host cannot change anything for the signed-in person".
- The session cookie is `SameSite=Lax` and no answer about an account allows another
  origin to read it: [`auth.ts`](../server/src/auth.ts).

What remains: over plain HTTP browsers leave that information out and the check has
nothing to go by. It is one more reason to put the server behind HTTPS.

### Guessing a password

Failed attempts slow down, then lock the account name and ban the address:
[`auth.ts`](../server/src/auth.ts) (`LoginThrottle`),
[`sign-in-policy.ts`](../server/src/sign-in-policy.ts),
[`routes/auth.test.ts`](../server/src/routes/auth.test.ts) "varying X-Forwarded-For does not escape the direct peer's sign-in throttle".
A name without an account costs the same time as one with it (`DECOY_HASH` in
[`auth.ts`](../server/src/auth.ts)).

What remains: addresses of the home network are never banned, so that a family
cannot lock itself out. Behind a proxy without `TRUST_PROXY` everybody looks like
one home address and only the slower attempts and account locks protect.

### A cache that answers the wrong person

A stored answer or picture is served to somebody who may not see it, or an addon
fills the cache with something else.

- Answers about an account are marked as private:
  [`routes/auth.test.ts`](../server/src/routes/auth.test.ts) "every auth response is private and Vary keeps an existing value".
- A picture gets an identifier only when the server hands its link out, and only a
  real picture is stored:
  [`images.test.ts`](../server/src/images.test.ts) "an id nobody handed out is never fetched" and
  [`images.test.ts`](../server/src/images.test.ts) "only real images are cached".
- What an addon returns stays under that addon:
  [`addons.test.ts`](../server/src/addons.test.ts) "an addon cannot hand the server's own related field a different addon's name".
- The addresses in the Kodi repository and the private addon come from the request
  or from `PUBLIC_URL` and are not stored:
  [`routes/kodi.test.ts`](../server/src/routes/kodi.test.ts) "behind a proxy that changes the host the repository points at PUBLIC_URL".

What remains: a browser keeps a poster from a media server for up to a year, also
after the library was taken away from the account. A picture's identifier works for
every signed-in account that knows it.

### A secret that gets out

- Passwords are stored as scrypt hashes, and the media-server and Trakt tokens
  encrypted: [`media-server-secrets.ts`](../server/src/media-server-secrets.ts),
  [`media-server-secrets.test.ts`](../server/src/media-server-secrets.test.ts) "a different key fails closed instead of returning the token".
- The log keeps the host of an address, not its query, and masks sensitive fields:
  [`logger.test.ts`](../server/src/logger.test.ts) "addresses lose their query string and sensitive keys are masked".
- An addon's address is shown only up to its host, because the token sits in the
  path. The shared demo mode leaves the address out:
  [`security.test.ts`](../server/src/security.test.ts) "publicAddon still redacts the path but keeps downloadSettings",
  [`security.test.ts`](../server/src/security.test.ts) "publicAddonRestricted is an allowlist and drops token-adjacent fields".
- A settings export can leave the secrets out or be locked with a password:
  [`backup-protection.test.ts`](../server/src/backup-protection.test.ts) "a redacted export keeps the setup and none of the secrets".
- The television, Kodi and desktop clients send their cookies only to the server
  that gave them:
  [`CookieStoreTest.kt`](../android-tv/app/src/test/java/cz/stremiooffline/tv/data/CookieStoreTest.kt) "another host and another scheme get nothing",
  [`test_addon.py`](../kodi/tests/test_addon.py) "test_the_cookie_does_not_follow_a_redirect_to_another_host",
  [`origin.test.ts`](../desktop/src/origin.test.ts) "two origins never share a session, including two ports of one name".

- On Android TV any app may ask for the pictures of Continue watching, because the
  launcher reads them. Their names cannot be worked out from a title:
  [`WatchNextArtTest.kt`](../android-tv/app/src/test/java/cz/stremiooffline/tv/watchnext/WatchNextArtTest.kt) "the launcher can open a published picture but nobody can work its name out".

What remains: the data folder and the server's own backups hold addon addresses
and the vault with its key. Whoever can read them has the secrets. Kodi keeps its
cookie in an ordinary file of its profile, readable by other Kodi add-ons.

- The app for iPhone and iPad keeps its session in the Keychain of the device. Films saved in
  it belong to one account and stay out of the iCloud backup:
  [`PocketTests.swift`](../ios/Phone/Tests/OfflinePhoneTests/PocketTests.swift) "testAnotherAccountOnTheSameDeviceSeesNothing",
  [`EntranceTests.swift`](../ios/Phone/Tests/OfflinePhoneTests/EntranceTests.swift) "testFilmsOfTheAccountBeforeAreNobodysBeforeANewSessionIsStored".

What remains: a film already in the device keeps playing after an
administrator took the right to it away, until somebody removes it from the device.

### A malicious manifest or answer

An addon sends enormous, endless or misleading data.

- Bodies are read up to a limit: [`response-body.ts`](../server/src/response-body.ts),
  [`response-body.test.ts`](../server/src/response-body.test.ts) "a lying-low length is enforced while reading".
- A title is read field by field, and a field of the wrong type is left out, so
  one malformed card does not stop the page that shows it:
  [`addon-meta.test.ts`](../server/src/addon-meta.test.ts) "one malformed title does not change the others in a catalogue, nor reach a client malformed".
- A failing or slow addon is left alone for a while and does not hold up the
  others: [`outbound.ts`](../server/src/outbound.ts),
  [`addons-outbound.test.ts`](../server/src/addons-outbound.test.ts) "a stalled non-search body reaches its deadline and releases the host".
- A playlist the server does not understand is refused rather than passed on:
  [`media-playlist.test.ts`](../server/src/media-playlist.test.ts) "unsupported or ambiguous manifest syntax fails closed".
- The page may not run text as a script. Only the worker that draws styled
  subtitles may compile WebAssembly:
  [`secure.test.ts`](../server/src/secure.test.ts) "only the worker that draws subtitles may compile WebAssembly, and nothing may evaluate text".
- The desktop app opens only ordinary web links in the browser:
  [`origin.test.ts`](../desktop/src/origin.test.ts) "only a plain http(s) link may leave the shell".

What remains: FFmpeg reads media from strangers. It runs as the same user as the
server, inside the container but without a sandbox of its own, so a flaw in FFmpeg
is a flaw here. The image builds its own FFmpeg, which the weekly scan does not
recognise, so a known flaw has to be noticed on <https://ffmpeg.org/security.html>.

### A compromised build

- Every action is pinned by commit and every container action by digest:
  [`check-pinned-actions.mjs`](../scripts/check-pinned-actions.mjs). zizmor and
  actionlint check the workflows in [`ci.yml`](../.github/workflows/ci.yml).
- The jobs that sign attestations build nothing, and the scanner cannot write
  packages: [`release-workflows.test.mjs`](../scripts/release-workflows.test.mjs) "the scanner cannot write packages, and only the attesting jobs can sign".
- No tag is put on an image that was not scanned at its exact digest:
  [`image-scan-gate.test.mjs`](../scripts/image-scan-gate.test.mjs) "an image without a scan of its exact digest blocks the index".
- The workflow that starts lost runs again has a token that can do only that. It runs the code
  of `main` and takes nothing but a number from the run it follows:
  [`retry-lost-runners.test.mjs`](../scripts/retry-lost-runners.test.mjs) "the workflow follows every workflow that needs a Mac and can do nothing but start runs".
- Only the files a release was planned with get a checksum and an attestation:
  [`release-verification.test.mjs`](../scripts/release-verification.test.mjs) "a file nobody planned is refused, however close its name is to a package".
- The TV app is released only with the pinned certificate
  ([`apk-policy.mjs`](../scripts/apk-policy.mjs)), and a television installs only
  an update signed like the app it has:
  [`ApkCheckTest.kt`](../android-tv/app/src/test/java/cz/stremiooffline/tv/update/ApkCheckTest.kt) "another package version or readable signature fails verification".
- A published release is not built again:
  [`release-workflows.test.mjs`](../scripts/release-workflows.test.mjs) "a published release is not built again".

What remains: one person holds the repository, the registries and the signing key,
and `main` has no required checks. Whoever takes over that GitHub account can
publish a release with valid attestations. The Kodi add-on comes from the user's
own server, over plain HTTP where the server has no HTTPS, and is not signed. The
Windows and Linux packages are not signed, and neither is a Mac file with `-unsigned` in
its name. The certificate for the signed one is only on the maintainer's Mac.

## Out of scope

- **An administrator of the instance**, and anybody who can read or write its data
  folder, its environment or the Docker socket.
- **Plain HTTP on a hostile network.** The app leaves HTTPS to a reverse proxy.
  Without one, whoever is on the way can read the session cookie.
- **A device that is already compromised**, such as a rooted television or a
  computer with malware.
- **The legality and quality of what addons offer.** The server checks where an
  address leads, not what is behind it.
- **An attack by volume.** There are request limits
  ([`request-limits.ts`](../server/src/request-limits.ts)), but a public instance
  needs a proxy that can take a flood.
- **Watching the traffic.** A provider sees the server's address, and the size and
  time of encrypted traffic are visible on the way.
- **Third-party clients.** Stremio and Nuvio keep the private addon link in their
  own accounts and on their own servers. Treat it as shared with them.
