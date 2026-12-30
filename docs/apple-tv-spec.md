# Apple TV client: specification

Status: built from the source, not offered for download. Every page of the Android TV app has its
counterpart and runs in the tvOS 26.5 simulator against a server of ours. It has run on one real
Apple TV 4K (2nd generation), where films play; what only such a device can show is
[still open](#only-a-real-apple-tv-can-show).
This file owns the scope and the contracts of the client in [`apple-tv/`](../apple-tv/).
How to install and use it is in [apple-tv.md](apple-tv.md).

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
| MPEG-TS, H.264 + AAC | Plays | Remuxed (failed before 0.9.15) |
| MKV, H.264 + AC-3 5.1 | Cannot open the container | Remuxed, sound stays 5.1 |
| MKV, HEVC HDR10 + E-AC-3 | Cannot open | Remuxed, plays from the media playlist |
| MKV, HEVC + DTS or TrueHD | Cannot open | Remuxed, sound becomes AAC 5.1 |
| MKV or WebM, AV1 or VP9 | Cannot open | Transcoded to H.264 |
| AVI, Xvid | Cannot open | Transcoded to H.264 |
| MP4 with HEVC tagged `hev1` | Sound without a picture, and no error | Remuxed. Before 0.9.15 the copy could be refused with `-12848`, see below |

What the client has to do because of it:

- **Open the media playlist, not the master.** AVPlayer refuses our master playlist of a PQ film
  with `-12927`. It would want both `VIDEO-RANGE` and `FRAME-RATE`, and with them it still refuses
  the film on a screen without HDR (`-11868`). The media playlist next to it plays everywhere.
  Since 0.9.15 the server answers Apple's player with it at the master's address too.
- **Seek to the start explicitly.** The playlist of a running remux grows, and AVPlayer takes it
  for a live broadcast and starts near its end.
- **Take the length from the server's answer.** The player reports none for a growing playlist.
- **Notice a missing picture.** When the sound runs and no video size has arrived after a few
  seconds, the client asks the server for a conversion, once per play.
- **Ask for a conversion after `-12848`.** It is not about the tag of the codec: FFmpeg 6.1 writes
  an empty `sdtp` box when the source marks disposable pictures, and AVPlayer refuses the copy.
  The server hides that box since 0.9.15; an older one still needs the conversion.
- **Switch the television itself.** A player that is not the system's own page has to ask for the
  picture mode. The range comes from the film once it is ready, the frame rate from the film or,
  for a playlist, from `playing.frameRate` of the server's answer. tvOS follows it only when
  Match Content is on in its settings, so the app has no switch of its own.
- **Seek inside what the server has made**, and ask it to start again elsewhere for the rest.

Cookies travel with both files and playlists (`AVURLAssetHTTPCookiesKey`), so no token has to
appear in an address.

### Decision

**The system player with our server's conversion comes first.** It adds no library, handles HDR
switching, AirPlay sound and Dolby Atmos the way the platform wants, and the server already does
the rest. The rest of the app does not know which engine plays: it sits behind a protocol, as
ExoPlayer does on Android.

Its price, for the most common file (an MKV), was the reason for the second engine below. It still
holds for a film that the server converts:

- The server repackages it while it plays. That is cheap for the processor, but it writes the
  film's segments to the server's disk.
- DTS and TrueHD arrive as AAC 5.1. The two back speakers of 7.1 are mixed into the sides and
  Atmos is lost.
- Dolby Vision arrives as HDR10.
- ASS subtitles arrive as plain text.
- After a resume AC-3 and E-AC-3 become AAC 5.1 as well, so their Atmos is lost too.

### An embedded engine

An engine inside the app opens MKV itself, so the server would only send bytes. AetherEngine was
tried on a Mac; the others are compared from documentation only.

| | Licence | Remarks |
| --- | --- | --- |
| [AetherEngine](https://github.com/superuser404notfound/AetherEngine) | LGPL-3.0 with an App Store exception, FFmpeg as dynamic frameworks | Repackages on the device and hands the result to AVPlayer, keeps HDR10, Dolby Vision and Atmos, turns DTS and TrueHD into a multichannel format, reads ASS and PGS. Young, one author, a release every few days |
| [MPVKit](https://github.com/mpvkit/MPVKit) | LGPL or GPL build | mpv with a Metal output its authors do not call ready for production |
| [KSPlayer](https://github.com/kingslay/KSPlayer) | GPL-3.0 | The licence does not fit this project |
| [VLCKit](https://code.videolan.org/videolan/VLCKit) 4 | LGPL | Still an alpha |

AetherEngine 7.87.0 on macOS, playing straight from the server with the session cookie in the
headers (2026-12-27). Every file started within 1.5 s and went on from a seek to 60 s within 1.5 s:

| File | Picture | Sound |
| --- | --- | --- |
| MKV, HEVC HDR10 + TrueHD 5.1 | Native, HDR10 | Re-encoded on the device, 6 channels |
| MKV, HEVC HDR10 + DTS 5.1 | Native, HDR10 | Re-encoded on the device, 6 channels |
| MKV, H.264 + AC-3 5.1 | Native | Untouched, 6 channels |
| MP4, HEVC HDR10 + E-AC-3 5.1 | Native, HDR10 | Untouched, 6 channels |
| MKV, AV1 + Opus | Native on the Mac | Re-encoded |
| WebM VP9 and AVI Xvid | Decoded by the engine | Decoded by the engine |

On 2026-12-28 it was built into the app itself on a branch of its own, behind the engine protocol,
with files going to it and converted streams staying with Apple's player. Xcode 27.3 builds it
without a patch. On the Mac ten kinds of files (MKV, WebM, AVI, TS and MP4, `hev1` and DTS among
them) started, paused, moved, saved their place and went on from it, all straight from the server.
When the engine gives up, the server converts the film and it goes on from the same place. In the
simulator, which has no hardware decoder, eight of the files played too.

Since 0.9.76 it is part of the app, on by default, with **Settings → Playback → Open files
on this device** to turn it off. Measured on a Mac on 2026-12-30, for one minute of watching:

| MKV | A move, before → now | Written to the server's disk | Processor time of the server |
| --- | --- | --- | --- |
| 1080p | 0.72 → 0.09 s | 271 MB → 0 | 4.8 → 2.1 s |
| 4K HDR, E-AC-3 | 0.68 → 0.15 s | 1,028 MB → 0 | 14.5 → 3.0 s |
| 4K HDR, DTS | 0.72 → 0.16 s | 1,012 MB → 0 | 29.3 → 3.6 s |

Which engine plays is decided by the server, in the one request that starts a film. The app sends
what Apple's player opens as its usual capabilities, and what the second engine opens as `engine`
inside them:

1. What Apple's player opens goes to it, and so does every protected film.
2. H.264 and HEVC in another container or with another sound goes to AetherEngine. The answer then
   says `engine: true`.
3. The server converts the rest: AV1, VP9 and older pictures, a lower quality, files from Jellyfin,
   Emby and Plex, and whatever AetherEngine gave up on. The film goes on from the same place.

It needs tvOS 17.4 and adds about 12 MB to the download. Not tried yet: a real Apple TV, Dolby
Vision, HDR switching of the television, surround sound through a receiver and a whole long film.
In 324 rounds of quick moves on the Mac one last move was lost, and the cause is not known.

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

During rapid seeking, the AVPlayer engine keeps only the latest waiting position.
Changing the film cancels pending seeks and discards results for the previous item.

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

*Settings → Account → Server address* opens the same page for another server. Nothing of the
current one changes until somebody is signed in there, and Back returns to it. The address in use is
refused, because a second sign-in would end the session it means to keep.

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

### With a free Apple ID

Once per Mac and Apple TV:

1. Xcode, Settings, Accounts: add the Apple ID. Xcode makes a "Personal Team" for it.
2. On the Apple TV open Settings, Remotes and Devices, Remote App and Devices, and stay there.
3. Xcode, Window, Devices and Simulators: choose the Apple TV, Pair, and type the code it shows.
   Both have to be in the same network.
4. When the Apple TV asks for it, turn on Settings, Privacy & Security, Developer Mode. It restarts.

Each time, at the latest after 7 days, with the Apple TV awake:

```bash
xcodebuild -project apple-tv/StremioOffline.xcodeproj -scheme StremioOffline -configuration Release \
  -destination "platform=tvOS,name=<Apple TV>" -derivedDataPath apple-tv/build/device \
  -allowProvisioningUpdates DEVELOPMENT_TEAM=<team id> \
  MARKETING_VERSION="$(node -p "require('./package.json').version")" build
xcrun devicectl device install app --device "<Apple TV>" \
  apple-tv/build/device/Build/Products/Release-appletvos/StremioOffline.app
```

The team is given on the command line so that nobody's id gets into the project file. Tried on
2026-12-27: Xcode 26.6 installed and started the app on an Apple TV 4K (2nd generation) with
tvOS 27.2.1. The profile Apple issued to that free team says 365 days, not 7; whether the app
really keeps starting after a week is still to be seen.

The app supports tvOS 17.4 and newer, because the second engine does. tvOS 26 still runs on every Apple TV HD and 4K; tvOS 27 left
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
| Back (Menu) | One level back, then the rail, then leaves the app | Back, which asks once more on the rail |
| Play/Pause | Plays the title in focus, pauses the film | Play/Pause |
| Swipe or ring | Moves the focus, seeks in the film | D-pad |
| Page up, Page down | Moves the focus five rows in a grid | – |

## Differences from the Android TV app

[What each client can do](tv-clients.md) lists the functions. This table is about how the same
page behaves.

| Difference | Reason |
| --- | --- |
| An MKV is opened by a second engine | The system player cannot open it |
| ASS is plain text | The player draws only plain subtitles |
| In a film the server converts, DTS and TrueHD are AAC 5.1 and Dolby Vision is HDR10 | The conversion on the server |
| No own update panel, no APK | tvOS installs apps only from TestFlight, the App Store or Xcode |
| Leaving the app is one press of Back on the rail, without the question | tvOS wants Back at the top level to lead to its home screen |
| The microphone button of the search is missing | The keyboard of tvOS has dictation built in |
| The search starts when the keyboard closes, not while somebody types | The keyboard of tvOS covers the whole screen |
| The search opened from the catalogue, a library or a folder lies over the page | The page under it keeps its place |
| The page needs a server with the common search; the older way of searching is not carried over | The app is new, so no older server has to be served |
| A folder opened from Home covers the rail | Home stays as it was under it |
| No louder speech and no limit of loudness | The system player offers no filter for the sound |
| Protected online films come in HLS with FairPlay | Apple devices have no Widevine |
| Subtitles inside the file cannot be moved in time | The system player draws them itself |
| "Send diagnostics" holds failed requests and crashes, not every line of the app | The app keeps no other journal |
| Continue watching is not on the home screen of the television | Top Shelf, see below |
| Skipped episodes can be walked onto in the list of what is saved | A list of tvOS skips no row in the middle |
| A trailer opens in the YouTube app and is not offered without it | tvOS has no web page view |
| When the actions of a title need two lines, the system picks the nearest button in the other one | tvOS moves the focus by position |
| Changing the source of a title on a media server keeps the place | The Android app starts it over |
| A series that could not be read shows only that and a button | The Android app shows what the card knew, without episodes there is nothing to do with it |
| A held series of a media server without a catalogue title can be marked as watched | The Android app offers the marks only for titles of the catalogue and own files |
| Every page that failed reads again once the server answers | The Android app does so on the title, the catalogue and the library |

## How it is built

```
apple-tv/
  sync_tv.py        colours, icons and texts from the Android sources
  parity.py         texts of Android TV this app does not use; left-out.txt names those it need not
  App/              the tvOS app: pages, player, focus
  Walk/             tests that press the keys of the remote in a simulator
  Support/          Info.plist
  StremioOffline.xcodeproj
apple-core/          Swift package: server calls, data, rules; tests run on a Mac. The iPhone app uses it too
apple-direct/        Swift package: the engine that opens MKV. The iPhone app uses it too
```

No outside package. AVKit is linked by force: the only thing the app takes from it is a property
of the window, which the linker does not see, and without the library the first film crashes.

| What | How |
| --- | --- |
| Rules | `swift test` in `apple-core`, on a Mac without a simulator. Also says when the generated files are out of date |
| Where a film starts | `OfflineEngineTests`, in the same run. The tests make a film whose frames carry their number, give it out as a list that grows, and check where it begins and that the picture agrees with the clock |
| Playing | The same with `--filter LiveTests` and `ATV_SERVER` and `ATV_COOKIES` (a file with the session) set. Plays files of a running server with the system player |
| Pages and focus | The `Walk` tests of the Xcode project in a tvOS simulator, with `TEST_RUNNER_ATV_SERVER` and `TEST_RUNNER_ATV_COOKIES`. Those about late answers need `TEST_RUNNER_ATV_SLOW`, an address where the lists and the search answer after some seconds, and are skipped without it |
| Focus on Home | `HomeFocusTests` need no server: they start one of their own (`Walk/Stage.swift`), which can answer late, empty or with an error |
| Pictures | `testTour` presses the keys in `TEST_RUNNER_ATV_TOUR` and keeps a picture for every `=name` |

A debug build started with `ATV_OPEN` opens a section (`library`) or a title (`movie/tt1254207`) at
once.

## Only a real Apple TV can show

- HDR and Dolby Vision on the television, and whether the picture mode switches (Match Content).
- Multichannel sound and Atmos through HDMI.
- Whether large 4K files play without stops.
- Which models decode AV1 in hardware.
- How the Siri Remote's touch surface feels in long rows and while seeking.
- Memory with long rows of posters on the older models.

## Possible later

- Continue watching on the tvOS home screen (Top Shelf). It is an extension with an identifier of
  its own and a group shared with the app, both registered in the developer account.
