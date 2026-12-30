# Kodi client: specification

Status: shipped in 0.9.0 as an [add-on](../kodi/README.md) with the pages and actions of the
Android TV app, and waiting for a real box. [Installing and using it](kodi.md) has its own page. Written on 2026-12-25 against 0.8.77, after trials in Kodi 21.2. The
[roadmap](roadmap.md) owns the priority; this file owns the scope and the contracts. The screens are drawn in the
[prototype](kodi-client-prototype/index.html).

## Outcome

The counterpart of our Android TV app for boxes that run Kodi. It signs in to an
existing Stremio Offline server and shows what the account sees there: Home,
addon catalogues, local and external libraries, title details with related
titles, and sources. Kodi plays the film, and the position goes back to the
server.

The first target is the owner's OSMC Vero 4K+, where the Android app cannot run.
Other boxes with Kodi 21 should work, but nothing is promised until they are
tried.

It is not a Stremio addon and not a general Stremio client. Nothing is
configured in Kodi except the server address and the account.

Not in scope: administration, managing the download queue, downloads onto the box, a torrent engine, a
server on the box, destructive library actions, and copying titles into Kodi's
own library.

## Rules

1. **Everything goes through our server.** Video, subtitles, artwork and external
   libraries. The add-on never gets the address of a real source, never talks to
   Jellyfin, Emby or Plex, and never asks TMDB or another service itself. There is
   no "play directly" setting.
2. **The server decides.** Rows, their order, grants, source ranking, resume and
   watched state come from the server. The add-on draws them.
3. **The account's cookie stays in the add-on.** Kodi's player and image loader
   never get it.
4. **Same as the TV app unless Kodi forces a difference.** When this file is silent,
   [android-tv-spec.md](android-tv-spec.md) applies.
5. **Nothing the account cannot do is shown.** A child account sees what the server
   allows it, and a removed grant disappears on the next load.

Video and subtitles already follow rule 1. Artwork follows it in secure mode, which is
on by default. The add-on also sends `X-Artwork: proxied`, and the server then hands it
its own picture links whatever the setting.

Rule 1 also has a price: the whole film passes through the NAS, so the NAS and the
network between it and the box carry its full bitrate. A cable is the safe choice
for large 4K files.

## Compared with the TV app

Every client side by side is in [What each client can do](tv-clients.md).

| | Android TV app | Kodi client |
| --- | --- | --- |
| Home, catalogues, search, detail, related rows | Yes | Yes |
| Local, Jellyfin, Emby and Plex libraries | Yes | Yes |
| Sources with the account's rules | Yes | Yes |
| Shared position and watched state | Yes | Yes |
| Next episode | Yes | Yes |
| Player controls, track menus, subtitle look | Our own | Kodi's own |
| Decoding, HDR, passthrough | ExoPlayer | Kodi and the box |
| Screen switched to the frame rate of the film | An option in the settings | Kodi's own setting |
| Skip intro and recap | Yes | Yes |
| Favourites, lists, status, following with automatic downloads | Yes | Yes |
| Downloads to the server and copies from media servers | Yes | Yes |
| Play random, people and their titles | Yes | Yes |
| Several accounts on one device, profile pictures, PIN | Yes | Yes |
| Account settings, this device's source order and name, Trakt | Yes | Yes |
| Sleep timer, zoom, subtitle sync | Our own | Kodi's own |
| Voice search, idle screen | Yes | Not planned |
| Play from the phone, watch together | Yes | Not planned |

## Screens

Kodi's ordinary add-on lists cannot show several rows on one page, so the add-on
draws its own windows (`WindowXML`). They are the largest part of the work.

### Sign-in

1. Server address, typed with Kodi's keyboard. The add-on asks `GET /api/status`
   and says plainly when nothing answers.
2. An eight-character code under its QR code. The phone opens
   `<server>/?pair=<code>` and the person approves the box there.
3. A name and password are the fallback.

A server without an administrator says that setup happens on the web.

*Settings → Account → Server address* offers another server. It is stored only after somebody
has signed in there; until then cancelling returns to the first one. Each server has its own
file with cookies in the add-on's profile, so nobody is signed out.

### Navigation

A narrow strip on the left, as on the TV: Search, Home, Catalogue, Library, Continue
watching, Favourites, Lists, Downloads, and the account at its foot, which opens the
settings. Left from the first card leads to it, and Back goes there first. A child account
sees only the sections it may open. The start page follows the account's `startView`.

### Home

The rows of `GET /api/home`, in its `order`. An unknown row or card kind is
skipped, and so is `confirm`, which is for administrators. The focused card shows
its title, year and progress in a panel at the top, with its picture behind.

Catalogue rows are asked for as they come near the screen
(`?rows=catalog:<addon>:<type>:<id>`). A row that fails keeps its place with *Try
again* and does not hold up the others.

What OK does on a card:

| Card | OK |
| --- | --- |
| Continue watching | Opens the detail with *Resume* focused |
| Catalogue, favourite, list or recommended title | Opens the detail |
| New episode | Opens the series at that episode |
| Library file or folder | Opens the library title or folder |
| Jellyfin, Emby or Plex title | Opens its detail |

A row the server has more of ends with *Show all*, which opens the page behind it.

### Catalogue

A catalogue picker with type and genre, then a grid that loads the next page with
`skip` before the focus reaches the end.

### Search

The field has the focus and recent searches are listed until one is chosen. OK opens
Kodi's keyboard; there is no voice search or search while typing. Sources, type,
catalogue scope and a library preset narrow the search in the side panel or the
toolbar. A child account without catalogue access searches libraries only.

People come first, then a grid of titles. Files and folders without a definite
identity sit behind their own button. OK asks the server which copies make up a
title, then opens a shared title, the only copy, or a side panel to choose. A
library or catalogue query starts the page with its own filter.

The add-on uses `/api/search/everywhere` and its revisioned session when the server
has it, and falls back to the older add-on-only `/api/search`. It pauses polling
while another page or the player covers search and deletes the session on leaving.

### Library

Local and external libraries on one page, each with its name and kind. Then:

- **Local:** folders and titles from `GET /api/library/browse`.
- **Jellyfin and Emby:** titles (`/items`) or folders (`/browse`).
- **Plex:** titles only, because that is all the server offers for it.

A media server that is switched off gets a message in its own library. The rest
of the add-on keeps working.

### Title

From the top: picture, title, year, length, genres, rating, synopsis and the
actions.

- *Play* or *Resume*, focused. For a series it names the episode.
- *From the beginning*, when there is a position.
- *Sources*, a panel on the right.
- *To library*, *Favourite*, *To list*, *Status*, *Follow* and *Watched*, each with an icon.
  They open the same choices as on the TV, in a panel on the right.

One page serves every title. A catalogue, an own file and a media server only hand it the
version the title was opened from, and *Play* starts that one until another is chosen.

A series then has its seasons and an episode row, with the next episode in view.
OK on an episode chooses it and moves to *Play*, as in the Android TV app. *Play*,
*Sources* and *Watched* then mean that episode until it is watched. The sources panel
names the episode it is for.

Below are the rows the server sends in `GET /api/meta/:type/:id/extras`: related
titles, collection, studio, cast. Film-series parts come from
`/api/meta/:type/:id/film-series`. The card shape comes from the server.

A card opens another detail on top. Back closes one detail and returns to the
same card. The tenth open detail is the last window; a card in it
shows the next title in its place.

### Sources

Quality, language, size and where it comes from, in the order the account's rules give.
Sorting, addon and language filters sit above the list. A source that breaks the rule says
why. *Play* takes the first one that fits; when none does, it opens this panel.

OK on a source only switches to it and goes back to *Play*, as on the web and the TV.
*Play*, *From the beginning* and *To library* then mean that source, the line under the
buttons names it and the panel ticks it. Another episode starts from the default again. When
a chosen source is gone, *Play* opens the panel instead of taking another one.

The search starts with the title page. Libraries and addons are asked one by one and
at once, and the list fills as they answer. *Play* waits for all of them, unless the
source played last time is there, or five seconds have passed and a source that meets
the account's rule is there.

### Player overlays

*Skip intro*, *Skip recap* and *Skip credits* sit over Kodi's picture without replacing
its player. The account can skip intros and recaps by itself. Credits with a next episode
play that episode; without one they lead to the end.

The account chooses when to offer the next episode. Before the end, a card counts down
from 5 seconds. OK plays the next episode now. Back closes the card, and the same card
comes once more when the episode has ended. *Still watching?* pauses before the next
episode after several in a row; Back or the play key lets this one play on. With the offer
set for the end, both come over the title page. A pause or a pressed button starts the
count again.

Kodi cannot seek in a film the server converts, so such a film offers no skipping.

- Catalogue series: the next episode in the series metadata.
- Local files: `GET /api/library/next/:sourceId`.
- External libraries: the item's `/episodes`.

### Settings

The sections of the TV app: account and profiles, appearance and browsing, audio and
subtitles, playback, sources, and about with diagnostics. The source order and the device
name can also be kept for this device only. Settings of the TV's own player are left out,
because Kodi has its own.

## Remote control

| Button | Browsing | Film |
| --- | --- | --- |
| Arrows | Move | Kodi's own |
| OK | Open | Kodi's own |
| Back | One step back, first to the strip on the left | Ends and returns to the page |
| Stop | Nothing | Ends and returns to the detail |
| Context | Play random on a library, watched marks on an episode, else settings | Kodi's own |

## Waiting and failures

Every page has a loading, empty and failed state. A failure says what happened in
one sentence and offers one way on.

| What happened | What the add-on does |
| --- | --- |
| Server does not answer | Keeps the page, *Try again* or *Change address* |
| Sign-in ended (`401`) | Forgets the account's data and asks to sign in |
| Access removed (`403`, `404`) | Says the title is no longer available, reloads the page behind |
| Source does not start | Offers the other sources; never switches quality silently |
| Kodi cannot play the format | Asks the server once to convert it (`/escalate`), same position |
| Network drops in a film | Kodi's own waiting; the last saved position stays |
| Server too old | Names the version it needs |

Texts come from the server's `messageKey`. They are translated into the languages
the app has, from the same source as the web and TV texts.

## Playback

1. Get a source: from the source list, from `POST /api/library/source`, or from the
   external item's `/sources`.
2. `POST /api/playback` with the capabilities below, the wanted position and the
   chosen subtitles.
3. Give Kodi the returned address, the title, the picture and the start position.
4. Ping every 30 s, also while paused. Without it the server closes the session
   after 90 s.
5. Save the position.
6. `DELETE /api/playback/:id` when Kodi stops, ends or fails.

### Capabilities

- `containers`: `mp4`, `webm`, `mkv`, `ts`, `avi`, `mpeg`, `asf`, `flv`.
- `videoDecode`: the older eight-bit picture codecs of those files, `mpeg4` (DivX and
  Xvid), `mpeg2video`, `vc1`, `wmv3` and others. A server older than 0.9.0 does not
  know it and converts them; a converted film cannot be seeked.
- `audioDecode`: everything Kodi decodes itself, including `dts` and `truehd`.
- `audioPassthrough`: from Kodi's audio settings over JSON-RPC. The settings are
  missing when the output cannot pass anything through; that means off.
- `subtitles`: `subrip`, `ass`, `webvtt`, `hdmv_pgs_subtitle`.
- Video: H.264, HEVC and VP9, with 10 bits for HEVC and VP9. AV1 is off until the
  box shows it can play it.
- `startsInside: true`.
- `airplay: true`, see below.

With these the server hands over the original file. It converts only what Kodi
cannot play.

### The player and the cookie

`airplay: true` already exists for AirPlay. The returned address then carries a
token for that one playback, and Kodi needs no cookie. The token stops working
when the playback ends, and after 12 hours at the latest. It can still appear in
Kodi's log.

An address with `|Cookie=` is never built. Kodi writes the whole address to its log
when a read fails, also with debug logging off, and the session lasts 30 days.

Addon subtitles are downloaded by the add-on and given to Kodi as local files.
Tracks inside the film are chosen in Kodi's menu. In a converted film a track
change goes through `/api/playback/:id/track` instead.

### Position

| Playing | Where it goes |
| --- | --- |
| Catalogue title | `POST /api/progress`, `movie:<id>` or `series:<id>:<season>:<episode>` |
| Local file | `POST /api/progress`, `file:<library path>` |
| Jellyfin, Emby, Plex | `PATCH …/items/:itemId/state`, and `POST …/items/:itemId/playing` with one `playId` per play |

`/api/progress` refuses `remote:` keys. The position is saved every 10 s, on pause,
after a seek and at the end. Opening the player never writes zero over a saved
position. The account may have tracking switched off; the server then stores
nothing.

## How it is built

One Python add-on in `kodi/`, with the standard library only.

| Part | What it does |
| --- | --- |
| `api` | Requests, cookie, time limits, error keys. |
| `model`, `title_model`, `browse_model` | Read server answers into cards, titles and sources, and decide. |
| `art`, `subtitles` | Download pictures and subtitles with the cookie. |
| `playback`, `playing` | One play from start to delete, pings and position. |
| `page`, `home`, `title`, `browse`, `pairing` | The screens; their XML comes from `kodi/skin/`. |
| `session`, `app` | Open pages over each other, sign in and out, wait for the end of playback. |

The first two rows import nothing from Kodi, so plain Python tests them.

- A window callback never waits for the network. Workers fetch, the window fills
  its lists with one `addItems()` per row.
- A detail is a window opened from the one below it. Kodi shows the film over them
  and returns to the same card.
- `onInit` runs again after every return, so a window fills itself only once.
- Answers for a page the person has left are thrown away.
- The code runs on Python 3.8 and later. Subclasses of Kodi's windows call
  `super().__init__()`, which Python 3.14 in Kodi 22 insists on.
- The cookie file sits in the add-on's profile folder with access for its owner
  only. Kodi has no safe store for secrets, so the box should be treated like any
  signed-in device. It can be signed out from the web.
- The picture cache holds at most 200 MB and goes on sign-out.
- Kodi's log gets no cookie, token, title or address.

## What the trials showed

Throwaway add-ons in Kodi 21.2 (Debian, arm64, virtual screen) ran against an
empty test server with a made-up addon.

**First trial, contracts.** Sign-in by code, rows with artwork, landscape related
titles, direct playback of 10-bit HEVC with DTS and E-AC-3 (Kodi reported HDR10),
start at 30 s, an addon subtitle, the shared position, and a local library file.

**A seek could stop for about 20 seconds.** It happened in 7 of 10 plays from our
server and in none of 4 straight from the source. Kodi leaves its first read open
but unread and opens a second one further on. Our server attached the second to
the first, and neither moved. In 0.8.77 the second read asks the source itself once
the first has stood still for three seconds. With that in place, every one of 15
seeks took about 2.5 seconds, and the hand-over was used each time. An earlier
round found no cookie in Kodi's log.

A source that allows only one connection cannot serve two reads at once. The read
that let go then keeps asking for up to a minute, and a very slow player beside
another one can still be cut.

**Second trial, screens.** Twelve rows with 240 cards from local pictures took
about 20 MB of memory. A detail opened over Home and another over that. Playback
started from the inner detail and returned to it, after Stop and after the end of
the film. Back returned to the same card on each level. A panel over the running
film took the OK button while the film played on. Kodi reported start, pause,
seek, stop and end.

A converted film plays from the start or from a saved position. Kodi reports no length
for it and ignores a seek, so a seek has to ask the server for a new start.

The trial add-on also ran in Kodi 21.2 on an Android TV emulator, installed through
Kodi's menus, and in Kodi 21.3 on a Mac, where HDR10 decodes in hardware.

**Step 2.** The title page, seasons and episodes, sources, addon subtitles, catalogues
with genres and further pages, and search ran in Kodi 21.2 against a made-up addon,
also with secure mode off.

**Steps 3 to 5, in part.** In Kodi 21.2 in a container: leaving a film with Back, also
at its first picture, starting another, the end of an episode with its countdown, and
an installation from the server followed by an update to a newer version.

**Step 4.** Jellyfin 12.2 in the same Kodi: both libraries, a film left and resumed, a
series that went on to its next episode, and the watched mark in Jellyfin.

**Not tried:** Emby and Plex in Kodi, and anything on a real box.

## Vero 4K+

- OSMC ended support for it on
  [1 January 2025](https://osmc.tv/2025/02/announcing-end-of-support-for-vero-4k-and-4k/).
  Kodi will probably stay at 21, with Python 3.9.
- It has [no Dolby Vision](https://discourse.osmc.tv/t/dolby-vision-support/108557).
  What such a film looks like there has to be tried.
- Memory and graphics are modest: small pictures, few rows kept, no blur, short
  animations.

A container says nothing about speed, HDR on a television, passthrough or the
remote.

## Steps

Each step ends with something that can be tried on the Vero.

| Step | Contents | Done when |
| --- | --- | --- |
| 0 | Server fix for seeking | In 0.8.77 |
| 1 | **Trial on the Vero:** sign-in, Home with real rows, one film | Moving in rows feels smooth, a 4K HDR film plays as well as in Kodi alone, passthrough and the remote work. Otherwise stop here. |
| 2 | Artwork always through the server. Home, catalogue, search, film detail with related rows, sources, playback, position | A film started on the Vero continues on the web, and the other way round |
| 3 | The next episode by itself (seasons, episodes and the watched state came with step 2) | Three episodes in a row with no input |
| 4 | Local libraries, then Jellyfin, Emby and Plex | One film and one series from each kind, position in our app and on the media server |
| 5 | Failure states, all languages, settings, zip and update repository | Installed on a clean Kodi from the zip, then updated |
| 6 | Skip intro and recap | Built, tried in a container |
| 7 | Lists, following, downloads to the server, account switching | Built, tried in a container |

Steps 2 to 5 together were meant as version 1. The server's image carries the add-on in the
server's version and serves it with a repository at `/kodi/`, so the two always fit
together and Kodi updates by itself. Kodi's official repository is not planned at first.

## Possible later

The add-on is complete without these. They are ideas, not a plan, and the TV app is the
model for each of them.

- Switching the source during a film. Until then: stop, choose another source on the title
  page and play; it goes on from the same place.
- Lower quality, or forcing a conversion, from the player.
- Automatic timing of subtitles.
- Night audio and louder dialogue.
- Voice search, playing on Kodi from the phone, watching together.
- The add-on in the desktop apps, which do not carry it.
- A workflow that runs the add-on's tests.

The sleep timer, zoom and the look of subtitles stay with Kodi's own.

## Verification

- `api`, `model` and `playback` tests on Python 3.9 and 3.14, against recorded
  server answers that the server's own tests also check.
- Kodi in a container against a test server on every change: sign-in, rows, detail
  in detail, playback, seek, subtitles, position, next episode, one title from
  each kind of library.
- Expired session, removed grant, server off, media server off, child account.
- A check that neither cookie nor token is in the add-on's own log lines.
- On the Vero before each release: 4K HDR10, passthrough, a long film, a pause
  overnight, an hour of browsing without growing memory.

## Open until step 1

- The exact Kodi and Python version on the owner's box.
- How many rows and what picture size stay smooth.
- Whether AV1 at 1080p is usable there.
- What Dolby Vision files without an HDR10 layer look like.

## Alternatives

- **An existing Stremio client for Kodi**, such as
  [Rivulet](https://github.com/rivulet-kodi/plugin.video.rivulet), with our private
  addon. In its code we found neither our related titles nor reports of the
  position. It was read, not run.
- **The Android TV app on the Vero.** We found no ready Android image, and
  [OSMC did not plan one](https://discourse.osmc.tv/t/android-build/87519).
- **The server on the Vero.** It would take memory from the player and gain
  nothing over the NAS.
