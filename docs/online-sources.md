# Online-only sources

An addon may offer a film that is played only while the service is online. The
stream response carries a versioned handle instead of a media address:

```json
{
  "onlineSource": {
    "version": 1,
    "kind": "online-drm",
    "provider": "demo",
    "assetId": "movie-123",
    "sourceId": "widevine-dash"
  }
}
```

`kind` is `online-clear` or `online-drm`. The handle contains no manifest URL,
licence URL, token, cookie or header. The server asks the addon for those when
playback starts.

The server validates these fields, keeps the handle under the addon that offered
it, and discards any URL, infohash, subtitle address and request headers in the
same stream object. A listing exposes it as online-only and not playable by the
current clients. Inspection, ordinary playback and download admission refuse it.
It cannot enter a download queue, a library or a travel package.

## Switching it on

Playback is off until an administrator turns on **Settings > Addons > Play
protected sources**. No client uses it yet; the web player comes next. Whoever
may use the addon may play its online sources, on the account set up in the
addon.

## What the addon answers

The server sends the handle to the address `online/resolve` next to the addon's
manifest:

```
POST <addon>/online/resolve
{ "version": 1, "kind": "online-drm", "provider": "demo",
  "assetId": "movie-123", "sourceId": "widevine-dash" }
```

```json
{
  "version": 1,
  "drm": "widevine",
  "protocol": "dash",
  "manifestUrl": "https://cdn.example/movie-123/manifest.mpd",
  "headers": { "Referer": "https://demo.example/" },
  "license": {
    "url": "https://licence.example/widevine",
    "headers": { "X-Example-Token": "..." }
  },
  "expiresAt": "2026-12-28T12:00:00Z"
}
```

`headers` go with the manifest and every segment, `license.headers` with the
licence request. Both are optional, and so is `expiresAt`: once it has passed, the
server asks the addon again before the next licence. Only Widevine over DASH is
supported now.

An addon that cannot answer returns `{ "error": "<code>" }`:

| Code | Meaning |
| --- | --- |
| `sign-in` | the account is missing, or the service refused it |
| `not-entitled` | the account may not play this title |
| `not-available` | there is no such title or variant |

Anything else counts as an outage.

## Playback

| Address | Purpose |
| --- | --- |
| `POST /api/online` | starts a playback from `sourceId` of a listed source |
| `GET /api/online/:id/manifest.mpd` | the DASH manifest, rewritten |
| `GET /api/online/:id/media/...` | encrypted segments named by the manifest |
| `POST /api/online/:id/license` | the licence exchange, the raw bytes of the protection module |
| `POST /api/online/:id/ping` | keeps the playback alive |
| `DELETE /api/online/:id` | ends it |

A playback belongs to the sign-in that started it. It ends when it is closed, when
the account signs out or loses the addon, when the addon or the switch is turned
off, or after five minutes without a request. It lives in memory only, so a restart
ends it too.

The media stays encrypted on its way through the server. The browser decrypts it
with its own protection module, which browsers allow only over HTTPS or on
`localhost`. The server stores no media, manifest, licence or token, and no answer to
the browser names the service's addresses. It fetches only what the manifest names,
over HTTPS, never from the home network. A refused licence is final: the server does
not ask again and does not look for a weaker variant.
