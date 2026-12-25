# Kodi client: specification

Status: proposed. Nothing is built. Written on 2026-12-25 against 0.8.75, after
a trial with Kodi 21.2 in a container. The [roadmap](roadmap.md) owns the
priority; this file owns the scope and the contracts.

## Outcome

A Kodi add-on that signs in to an existing Stremio Offline server and shows
what the account sees on the web: Home, addon catalogues, libraries, title
details with related titles, and sources. Kodi plays the film, and the position
goes back to the server.

The first target is an OSMC Vero 4K+. Other boxes with Kodi should work, but
nothing is promised until they are tried.

This is not a Stremio addon and not a general Stremio client. The user installs
no addons in Kodi. The server resolves everything, as it does for the TV app.

Not in scope: administration, downloads onto the box, a torrent engine, a
server on the box, and copying titles into Kodi's own library.

## What the account can open

The add-on talks only to our server, so every kind of content uses the same
sign-in and the same `POST /api/playback`.

| Content | Browse | Get a source | Trial in Kodi |
| --- | --- | --- | --- |
| Addon catalogues | `GET /api/home`, `GET /api/catalogs`, `GET /api/catalog` | `GET /api/streams/:type/:id` | Rows, related titles, playback, subtitles |
| Local libraries | `GET /api/libraries`, `GET /api/library/browse` | `POST /api/library/source` | Playback and seeking of one file |
| Jellyfin, Emby and Plex libraries | `GET /api/remote-libraries`, `GET /api/remote-libraries/:id/items` and `/browse` | `GET /api/remote-libraries/:id/items/:itemId/sources` | Not tried; read in the code only |

Kodi never connects to Jellyfin, Emby or Plex and never sees their passwords.
The server passes the media through, checks the grant and decides what the
account may open. A library must be connected and granted on the server first.

## Screens

1. **Sign-in.** Server address, then a code and a QR code to approve on a phone.
   A password is the fallback.
2. **Home.** The rows and the order the web shows. Catalogue rows load when
   they come near the screen.
3. **Search.**
4. **Libraries.** Local and external ones in one list, then their titles.
5. **Title.** Artwork, synopsis, seasons and episodes, sources, and the rows
   below: related titles, film series, studio and cast when the server sends
   them. A card opens the next title and Back returns to the same place.
6. **Player.** Kodi's own, with its controls, audio and subtitle menus.

Kodi's ordinary add-on lists cannot show several rows under a title. The
add-on therefore needs its own windows (`WindowXML`), and they are the largest
part of the work. Rows are written in the skin file and filled with
`addItems()` in one call.

Lists, favourites, following and the download queue come later.

## Contracts

- **Sign-in.** `POST /api/auth/pair/start`, then `POST /api/auth/pair/poll` no
  more often than the returned `interval`. Polling every second got `429` in
  the trial.
- **Session.** The add-on keeps the cookie and uses it only in its own requests.
  Kodi's player and image loader never get it.
- **Capabilities.** Declare `containers`, `audioDecode`, `audioPassthrough`,
  `subtitles` and `deepColor` as the TV app does. The server then hands over the
  original file. Add `airplay: true` for an address without the cookie.
  `audioPassthrough` must follow Kodi's audio settings.
- **Playback.** `POST /api/playback`, a ping every 30 s, also while paused, and
  `DELETE /api/playback/:id` at the end. `subtitleIds` returns the subtitle
  addresses the player can open.
- **Position.** `POST /api/progress` about every 10 s, on pause, after a seek
  and at the end, with the keys the other clients use.
- **External libraries.** Start, pause and stop also go to
  `POST /api/remote-libraries/:id/items/:itemId/playing`.
- **Related titles.** `GET /api/meta/:type/:id/extras`. The ids are opaque.

A server that is too old for the add-on gets a plain message, not an error
from the middle of a screen.

## What the trial showed

A throwaway add-on in Kodi 21.2 (Debian, arm64, virtual screen) ran against an
empty test server with a made-up addon.

Worked:

- pairing by code, approved by a second session,
- six rows on one screen, one of them with landscape related titles, with
  artwork behind the cookie and movement by the Down key,
- direct playback of a 10-bit HEVC MKV with DTS and E-AC-3 tracks; Kodi reported
  it as HDR10 and listed both tracks,
- starting at 30 s, and an addon subtitle with Czech letters,
- the position saved on the server, and the film then in Continue watching,
- playback and seeking of a file from the local library.

Found, and dealt with on the server:

1. **A seek could stop playback for about 20 seconds.** It happened in 7 of the 10
   plays of an addon source that Kodi read from our server, and in none of the 4
   plays straight from the source. Kodi keeps its first read open but stops
   taking data from it, and opens a second one further on. `SharedRemoteReads`
   attached the second to the first, which was held back by the paused reader, so
   neither moved until Kodi gave up. Fixed in 0.8.76: a read held back for 250 ms
   asks the source for the rest itself, and the paused read lets go of its
   connection until its player takes data again.
2. **The session cookie ended up in Kodi's log.** When a read fails, Kodi writes
   the whole address with the cookie, also with debug logging off. People post
   these logs on forums, and the session lasts 30 days. The player must not get
   the cookie at all; see [The player and the cookie](#the-player-and-the-cookie).

The trial was repeated with both: 8 plays, 8 seeks without a stop, and no
cookie in the log.

## The player and the cookie

- Send `airplay: true` among the playback capabilities. The server already has
  this for AirPlay: the returned address then carries a token for that one
  playback, and Kodi needs no cookie to read it. The token stops working when
  the playback ends, and after 12 hours at the latest. It can still appear in
  Kodi's log.
- The add-on downloads addon subtitles and artwork itself, with the cookie in its
  own requests, and hands Kodi local files. Subtitles were tried this way,
  artwork was not. Clear the files on sign-out and keep the artwork cache small.
- Never build an address with `|Cookie=`.

## Vero 4K+ limits

- OSMC ended support for the Vero 4K and 4K+ on
  [1 January 2025](https://osmc.tv/2025/02/announcing-end-of-support-for-vero-4k-and-4k/).
  The Kodi version on the box will probably stay at 21.
- Its system is Debian 11, so the code should run on Python 3.9 as well as on
  the Python 3.14 of Kodi 22. Check the version on the box first.
- It has [no Dolby Vision](https://discourse.osmc.tv/t/dolby-vision-support/108557).
- Memory is small. Load few rows at a time and ask for small artwork.

The container says nothing about speed, HDR on a real television, audio
passthrough or the remote. Those need the box.

## Delivery

1. The server fix for seeking. Done in 0.8.76.
2. A trial on the Vero: one screen with rows, one 4K HDR film, passthrough, the
   remote. Stop here if the rows are slow or playback is worse than Kodi alone.
3. Sign-in, Home, search, title detail with related rows, sources, playback and
   position for addon catalogues.
4. Local and external libraries, including position reports to media servers.
5. Installation from a zip and updates from a Kodi repository.
6. Later: lists, favourites, following and downloads.

The add-on would live in `kodi/` in this repository and be tested against the
same server contracts.

## Verification

- Unit tests of the client, position keys and capabilities on Python 3.9 and
  3.14.
- Kodi in a container against the test server: sign-in, rows, title, playback,
  seek, subtitles, position, and one file from each kind of library.
- An expired session, a removed grant and an unreachable server.
- On the Vero: HDR, passthrough, the remote, a long film and a pause overnight.

## Alternatives

- **An existing Stremio client for Kodi**, such as
  [Rivulet](https://github.com/rivulet-kodi/plugin.video.rivulet). It could use
  our private addon for Stremio and Nuvio. In its code we found neither our
  related titles nor reports of the position, so Continue watching would stay
  apart. It was read, not run.
- **The Android TV app on the Vero.** We found no ready Android image for it,
  and [OSMC did not plan one](https://discourse.osmc.tv/t/android-build/87519).
- **The server on the Vero.** It would take memory from the player and gain
  nothing over the NAS.
