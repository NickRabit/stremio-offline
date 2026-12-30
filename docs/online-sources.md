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
    "sourceId": "film",
    "drm": ["widevine", "fairplay"]
  }
}
```

`kind` is `online-clear` or `online-drm`. `drm` lists the protections the film comes
in; without it the film counts as Widevine only. The handle contains no manifest URL,
licence URL, token, cookie or header. The server asks the addon for those when
playback starts.

The server validates these fields, keeps the handle under the addon that offered
it, and discards any URL, infohash, subtitle address and request headers in the
same stream object. A listing exposes it as online-only and not playable, and names
the handle only while the switch below is on; a client that can play it then offers
it by itself. Inspection, ordinary playback and download admission refuse it.
It cannot enter a download queue, a library or a travel package.

## Switching it on

Playback is off until an administrator turns on **Settings > Addons > Play
protected sources**. Whoever may use the addon may play its online sources, on the
account set up in the addon. While it is off, the web, Android TV and Apple TV apps explain this in the source list.
Older TV apps may leave the source out.

## Where it plays

| Browser | Protection | Format |
| --- | --- | --- |
| Chrome, Edge, Firefox | Widevine | DASH or HLS |
| Safari | FairPlay | HLS or DASH |

Chrome and Edge hand their protection only to a page opened over HTTPS or on
`localhost`. Opened over plain `http://nas:8080`, the app shows a note asking for the
HTTPS address in place of the source. Safari and Firefox have their protection there
too. A browser without a protection the source comes in shows a note to try another
browser or device. The web page
asks the browser what it has and requests that one; it never tries the other after
a refusal.

The Android TV app plays them with the Widevine of the television, in DASH or HLS. A television
without it says so in the list of sources. The Apple TV app plays them with FairPlay, in
HLS, and says the same about a film the service has under another protection only. Neither
needs HTTPS. The Kodi add-on [does not](tv-clients.md#reasons).

The film plays in the ordinary player with the same controls. Subtitles follow the
viewer's own style, and the first sound and subtitles follow the viewer's languages.
Quality is picked by the player from the speed of the connection. Saving, downloads,
timeline previews and sound adjustments are not available for these films.

## What the addon answers

The server sends the handle to the address `online/resolve` next to the addon's
manifest:

```
POST <addon>/online/resolve
{ "version": 1, "kind": "online-drm", "provider": "demo",
  "assetId": "movie-123", "sourceId": "film",
  "drm": ["widevine", "fairplay"], "want": "widevine",
  "device": { "secure": true, "hevc": true, "hdr": ["hdr10"] } }
```

`want` is the protection the viewer's browser has. The answer has to come in it.

`device` says what the player can show, so that the addon can ask its service for the best
form the device gets a licence for. Every part is optional, and an unsaid one means no:

| Part | Meaning |
| --- | --- |
| `secure` | the protection keeps keys and pictures in hardware. Services often want that for more than 720p; Chrome and Firefox do not have it |
| `hevc` | it plays protected H.265 |
| `hdr` | the kinds of HDR it shows on its present screen: `hdr10`, `dolby-vision` |

An older app sends no `device`. Answer it with the plainest form.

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
licence request. A segment, playlist or certificate on another host than
`manifestUrl` gets only what a browser would send anywhere (`User-Agent`, `Referer`,
`Origin`, `Accept`, `Sec-*`), never a cookie, a token or another header of your own.
Both are optional, and so is `expiresAt`: once it has passed, the server asks the
addon again before the next licence.

When the service puts something else before the film, such as a trailer, `leadIn` says how
many seconds it takes (600 at most). The player then counts the position, the length and an
addon's subtitles from the film itself, so a remembered position holds even when the next
trailer is longer. Only the web player reads it; the TV apps count from the start of what
the service sends.

The picture has to be encrypted: a description or a variant list that marks no picture
as protected is refused. A clear introduction, clear sound and clear subtitles are fine.
Subtitles of a clear introduction are offered only in the languages the film has too.

Widevine comes as DASH, or as HLS when the source lists `{"drm": "widevine", "protocol": "hls"}`
among its `variants` and the segments are encrypted with `cenc` or `cbcs`. The playlists
of the picture have to carry the Widevine key data (`EXT-X-KEY` with the key format
`urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed`); keys of other protections are left out.
Apps older than 0.9.77 do not play this form.

For FairPlay the answer has `"drm": "fairplay"`,
`"protocol": "hls"`, a master playlist in `manifestUrl` and the service's certificate
in `license.certificateUrl`, which is required:

```json
"license": {
  "url": "https://licence.example/fairplay",
  "headers": { "X-Example-Token": "..." },
  "certificateUrl": "https://licence.example/fairplay.cer"
}
```

The licence exchange carries raw bytes both ways. A service that wants them in JSON is
named by `"exchange": "json"` in `license`, for FairPlay over DASH only: the server then sends
`{"assetId": "<key id, 32 hex digits>", "spc": "<base64>"}` and expects
`{"ckc": "<base64>"}`. The player tells it the key id in `?key=` of the licence address.

A FairPlay request names its key as the list does, `skd://` included. A service that wants the
name without it is marked by `"keyName": "bare"` in `license`, for FairPlay over HLS only. The
Apple TV app then leaves the prefix out, and Safari plays the film through the same engine as
other browsers instead of reading the lists itself. That engine takes the name from the first
part of the pieces, so this is only for films that carry it there, and Safari needs iOS 17.1 or
newer on an iPhone. Apple TV apps older than 0.9.77 ignore the mark and get no licence.

FairPlay may also come as `"protocol": "dash"`, when the description is encrypted with
`cbcs` and the source lists `{"drm": "fairplay", "protocol": "dash"}` among its
`variants`. Safari plays it through the same engine as other browsers. The Apple TV app
plays HLS only, so the server lists the same encrypted pieces as HLS for it: the film
alone, without what comes before it, with the sounds and the WebVTT subtitles it has. The
addon is asked for `"protocol": "dash"` and does nothing more. The film has to lie in one
period, its description has to name the key ids, and a file has to be cut either by a
template or by an index in front of the pieces (`sidx`).

Apple TV apps older than 0.9.63 cannot ask for a licence of such a film. In what the server
passes on, `drm` therefore names only the protections that come in their usual format;
newer apps look at `variants`.

Playlists have to be of a finished
film. Under FairPlay their keys have to be `skd://` ones. The name of such a key reaches the
browser unchanged, because the key exchange needs it. An addon must not offer a film
whose key name carries a token.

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
| `POST /api/online` | starts a playback from `sourceId` of a listed source; `drm` is `widevine` (default) or `fairplay`, `protocol` is `dash` or `hls`, `device` is what the player can show, as above |
| `GET /api/online/:id/dash/film/manifest.mpd` | the DASH manifest, rewritten |
| `GET /api/online/:id/manifest.m3u8` | the HLS master playlist, rewritten |
| `GET /api/online/:id/playlist/:n.m3u8` | the playlists it names, rewritten or made from a DASH manifest |
| `GET /api/online/:id/certificate` | the FairPlay certificate |
| `GET /api/online/:id/media/...` | encrypted segments named by the manifest or a playlist |
| `POST /api/online/:id/license` | the licence exchange, the raw bytes of the protection module |
| `POST /api/online/:id/ping` | keeps the playback alive |
| `DELETE /api/online/:id` | ends it |

A playback belongs to the sign-in that started it. It ends when it is closed, when
the account signs out or loses the addon, when the addon or the switch is turned
off, or after five minutes without a request. It lives in memory only, so a restart
ends it too.

The media stays encrypted on its way through the server. The browser decrypts it
with its own protection module, which Chrome and Edge allow only over HTTPS or on
`localhost`. The server stores no media, manifest, licence or token, and no answer to
the browser names the service's addresses. It fetches only what the manifest names,
over HTTPS, never from the home network. A refused licence is final: the server does
not ask again and does not look for a weaker variant.
