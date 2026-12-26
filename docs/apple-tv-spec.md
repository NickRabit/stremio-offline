# Apple TV client: specification

Status: in development, not released. Written on 2026-12-26 against 0.9.2, after trials of the
system player on a Mac. Nothing has run on an Apple TV yet. This file owns the scope and the
contracts of the client in [`apple-tv/`](../apple-tv/).

## Outcome

The counterpart of our Android TV app for an Apple TV. It signs in to an existing Stremio
Offline server and shows what the account sees there, in the same pages, order, words, icons and
with the same behaviour of the remote. The film plays in the app and its position goes back to
the server.

Not in scope: administration, downloads onto the Apple TV, a torrent engine, a server on the box
and any function the Android TV app lacks.

## Rules

1. **The Android TV app is the model.** When this file is silent,
   [android-tv-spec.md](android-tv-spec.md) applies. A difference is written under
   [Differences](#differences-from-the-android-tv-app) with its reason.
2. **Everything goes through our server.** Video, subtitles, artwork and external libraries. The
   app never gets the address of a real source and never asks another service itself.
3. **The server decides.** Rows, their order, grants, ranking of sources, resume and watched
   state come from the server. The app draws them.
4. **One title page** for the catalogue, own files, Jellyfin, Emby and Plex. Where a title came
   from is data handed to the page.
5. **Colours, icons and texts are generated** from the Android sources. Nobody edits the
   generated files, and a test fails when they drift.
6. **The rules know nothing of tvOS.** They live in a package that is tested on a Mac without a
   simulator.

## The player

### What was tried

The system player (AVPlayer) of macOS 26 on an M4 against a server of ours, with two-minute files.
tvOS shares the framework but not the hardware, so this says which containers and streams the
framework accepts, not how an Apple TV performs.

| Source | Straight from the file | Through the server |
| --- | --- | --- |
| MP4, H.264 + AAC | Plays, seeks exactly | – |
| MP4, HEVC 10-bit HDR10 + E-AC-3 5.1 | Plays | – |
| MP4, H.264 + FLAC 5.1 | Plays | – |
| MP4 with two audio tracks | Plays, both can be chosen | – |
| MPEG-TS, H.264 + AAC | Plays | Fails, see below |
| MKV, H.264 + AC-3 5.1 | Cannot open the container | Remuxed, sound stays 5.1 |
| MKV, HEVC HDR10 + E-AC-3 | Cannot open | Remuxed, plays from the media playlist |
| MKV, HEVC + DTS or TrueHD | Cannot open | Remuxed, sound becomes AAC stereo |
| MKV or WebM, AV1 or VP9 | Cannot open | Transcoded to H.264 |
| AVI, Xvid | Cannot open | Transcoded to H.264 |
| MP4 with HEVC tagged `hev1` | Sound without a picture, and no error | The remuxed copy is refused with `-12848`, so it is transcoded |

What the client has to do because of it:

- **Open the media playlist, not the master.** For HDR our master playlist lacks `VIDEO-RANGE`,
  and AVPlayer refuses it with `-12927`. The media playlist next to it plays.
- **Seek to the start explicitly.** The playlist of a running remux grows, and AVPlayer takes it
  for a live broadcast and starts near its end.
- **Take the length from the server's answer.** The player reports none for a growing playlist.
- **Notice a missing picture.** When the sound runs and no video size has arrived after a few
  seconds, the client asks the server for a conversion, once per play.
- **Seek inside what the server has made**, and ask it to start again elsewhere for the rest.

Cookies travel with both files and playlists (`AVURLAssetHTTPCookiesKey`), so no token has to
appear in an address.

### Decision

**The system player with our server's conversion comes first.** It adds no library, handles HDR
switching, AirPlay sound and Dolby Atmos the way the platform wants, and the server already does
the rest. The rest of the app does not know which engine plays: it sits behind a protocol, as
ExoPlayer does on Android.

Its price, for the most common file (an MKV):

- The server repackages it while it plays. That is cheap for the processor, but it writes the
  film's segments to the server's disk.
- DTS and TrueHD arrive as stereo AAC.
- Dolby Vision arrives as HDR10.
- ASS subtitles arrive as plain text.
- After a resume the sound is AAC stereo, whatever it was.

### An embedded engine

An engine inside the app opens MKV itself, so the server would only send bytes. Compared from
documentation only; none has been built or run here.

| | Licence | Remarks |
| --- | --- | --- |
| [AetherEngine](https://github.com/superuser404notfound/AetherEngine) | LGPL-3.0 with an App Store exception, FFmpeg as dynamic frameworks | Repackages on the device and hands the result to AVPlayer, keeps HDR10, Dolby Vision and Atmos, turns DTS and TrueHD into a multichannel format, reads ASS and PGS. Young, one author, a release every few days |
| [MPVKit](https://github.com/mpvkit/MPVKit) | LGPL or GPL build | mpv with a Metal output its authors do not call ready for production |
| [KSPlayer](https://github.com/kingslay/KSPlayer) | GPL-3.0 | The licence does not fit this project |
| [VLCKit](https://code.videolan.org/videolan/VLCKit) 4 | LGPL | Still an alpha |

AetherEngine is the candidate for the second engine. Adding it is a decision of the owner, and it
needs a trial on a real Apple TV plus an entry in [licensing.md](licensing.md). The engine
protocol has room for it: the app would say more containers and codecs in its capabilities and
nothing else would change.

### Capabilities

What the app tells the server with each play:

| Field | Value |
| --- | --- |
| Containers | `mp4`, `ts` |
| Video | H.264, HEVC, HEVC 10-bit; AV1 and VP9 only when the device decodes them in hardware |
| Sound | AAC, MP3, AC-3, E-AC-3, FLAC |
| Subtitles | None in the picture; the app draws WebVTT itself |

"Prefer server conversion" in the settings narrows this to H.264 with AAC, as on Android TV.

### Position

Saved every 10 seconds, on pause, after a seek and at the end, under the same keys as the other
clients. A play that has not reached its start yet reports nothing, so a stored position is never
overwritten by the beginning of the file. The server session is kept alive every 30 seconds, also
while paused, and is ended when the player closes.

## Sign-in

The pairing code of the TV app: the app shows a code and a QR code, the person confirms it on a
phone or computer that is signed in, and the app picks up its session. Name and password work
too. The session cookie is kept in the keychain of the device. A session that is being paired has
its own cookie store and replaces the current one only after the confirmation, so an abandoned
pairing changes nothing.

The app allows plain HTTP, because most servers at home have no certificate. As on Android TV, it
does not follow a redirect from HTTPS to HTTP.

## Installing and updating

Apple TV has no way to install a file as Android TV does. There are three routes:

| Route | Costs | Lasts | Updates |
| --- | --- | --- | --- |
| Free Apple ID, from Xcode on a Mac | Nothing | 7 days, then again | By hand |
| Developer account, from Xcode | 99 USD a year | About a year | By hand |
| Developer account, TestFlight | 99 USD a year | 90 days per build | By itself |

Recommended: a developer account with TestFlight. Until there is one, the app runs in the
simulator, and on a device after signing with a free account. The app cannot offer an update of
its own, so the update panel of the TV app has no counterpart.

The app supports tvOS 17 and newer. tvOS 26 still runs on every Apple TV HD and 4K; tvOS 27 left
out the Apple TV HD and the first 4K model.

## Pages

The same as in the Android TV app, on a canvas of 1920 × 1080 points. One dp of the Android app
is two points here.

Rail: Search, Home, Catalogue, Library, Continue watching, Favourites, Lists, Downloads, Account.

| Page | Android sources |
| --- | --- |
| Rail | `ui/shell` |
| Home | `ui/home` |
| Title with sources | `ui/catalog/CatalogDetail*`, `ui/sources` |
| Player and its overlays | `ui/player`, `playback` |
| Catalogue, search, person | `ui/catalog`, `ui/search` |
| Library | `ui/library` |
| Continue watching, Favourites, Lists, Downloads | `ui/resume`, `ui/favorites`, `ui/lists`, `ui/downloads` |
| Settings, profiles, sign-in | `ui/settings`, `ui/auth` |

## Remote control

| Siri Remote | Meaning | Android TV |
| --- | --- | --- |
| Click | Opens or chooses | OK |
| Hold the click | The menu of a card | Long OK |
| Back (Menu) | One level back, then the rail, then leaves the app | Back |
| Play/Pause | Plays the title in focus, pauses the film | Play/Pause |
| Swipe or ring | Moves the focus, seeks in the film | D-pad |

## Differences from the Android TV app

| Difference | Reason |
| --- | --- |
| An MKV always goes through the server | The system player cannot open it |
| DTS and TrueHD are stereo, Dolby Vision is HDR10, ASS is plain text | The conversion on the server |
| No own update panel, no APK | tvOS installs apps only from TestFlight, the App Store or Xcode |
| Leaving the app is one press of Back on the rail, without the question | tvOS wants Back at the top level to lead to its home screen |
| No voice listening of our own | The keyboard of tvOS has dictation built in |

## How it is built

```
apple-tv/
  sync_tv.py        colours, icons and texts from the Android sources
  Core/             Swift package: server calls, data, rules; tests run on a Mac
  App/              the tvOS app: pages, player, focus
  StremioOffline.xcodeproj
```

No outside package. Tests: `swift test` in `apple-tv/Core`, which also checks that the generated
files are current.

## Steps

1. Base: generated colours, icons and texts, server calls, data and rules with tests.
2. Sign-in, rail and Home.
3. Title page with sources.
4. Player with resume, tracks and subtitles.
5. Catalogue, library, search and person.
6. Continue watching, Favourites, Lists, Downloads.
7. Settings, profiles.
8. Extras of the player: next episode, skipping, sleep timer, play on TV, watching together.

The first version worth showing is after step 4: sign in, Home with real rows, a title with its
sources, one film played and resumed.

## Only a real Apple TV can show

- HDR and Dolby Vision on the television, and switching of the picture mode (Match Content).
- Multichannel sound and Atmos through HDMI.
- Whether large 4K files play without stops.
- Which models decode AV1 in hardware.
- How the Siri Remote's touch surface feels in long rows and while seeking.
- Memory with long rows of posters on the older models.

## Possible later

- The embedded engine above.
- Rows of the app on the tvOS home screen (Top Shelf).
