# Styled ASS/SSA subtitles

Status: steps 1 and 2 implemented. Reviewed and revised on 2026-12-23 (see [What the review
changed](#what-the-review-changed)). Approved by the owner on 2026-12-19. Roadmap row: *Styled ASS/SSA subtitles*.

## Outcome

ASS and SSA subtitles carry their own fonts, colours, positions and effects.
Anime releases use them to translate signs on the picture. Today the web player
flattens them to plain lines, so a sign's translation lands among the dialogue.

- With **Styled subtitles** on, such a track is drawn as its author made it, on
  the web, desktop and Android TV.
- **Off by default**, per account. Off, everything looks as it does now.
- Where styling cannot be drawn, the plain text is shown. Subtitles never
  disappear because of this feature.
- Independently of the switch, ASS files that are unreadable today become
  readable as plain text (step 1).

## What happens today

| Subtitle | Web and desktop | Android TV |
| --- | --- | --- |
| ASS track inside the file, direct play | FFmpeg converts it to WebVTT, drawn as plain text | Media3 draws it. With the default subtitle look: its colours, bold and position, no embedded fonts or animation. With the viewer's own look: plain |
| ASS track inside the file, converted playback | As above | As the web: WebVTT, plain |
| ASS from an addon | **Broken:** `toWebVtt` treats every file as SRT, so no cue is found | **Broken**, same route |
| `.ass` or `.ssa` file beside a library video | **Not offered:** only `.srt` and `.vtt` are recognised | **Not offered**, and neither are `.srt` and `.vtt`: the TV app drops the list `POST /api/library/source` returns |
| Jellyfin, Emby and Plex external subtitles | Only SRT ones are listed | Same |

Reading an embedded track runs one FFmpeg per session, in bursts, so that a
source that allows few connections is not opened twice (`PlayerSidecars`). That
limit shapes this design.

## Step 1: readable ASS everywhere

No switch. It is worth shipping by itself.

- `subtitle-text.ts` recognises ASS by its content: the first line that is
  neither blank nor a `;` comment is a section header `[Script Info]`,
  `[V4+ Styles]`, `[V4 Styles]` or `[Events]`. The name does not matter.
  - The `Format:` line of `[Events]` decides the columns; the text is the last
    one and may contain commas. Without that line the standard order is used.
  - Override blocks `{…}` go, `\N` and `\n` become line breaks, `\h` a space.
    Drawings (`\p1` and higher) and `Comment:` lines are dropped.
  - Cues are sorted by start, stably.
  - Only what WebVTT would misread is escaped: `<`, a `&` that starts an entity,
    and `-->`. A plain `Tom & Jerry` stays as it is, because TV apps already
    installed show entities literally. `SubtitleVtt.kt` learns to decode them,
    which also repairs embedded tracks that FFmpeg escapes today.
  - Everything that reads a subtitle through this function gains it: the player,
    the TV, the private TV addon, a downloaded subtitle and automatic timing.
- `.ass` and `.ssa` join `.srt` and `.vtt` for files beside a video. The pattern
  lives in three places today (`library-sidecars.ts`, `routes/curate.ts`,
  `local-copy-admission.ts`); it becomes one exported pattern. These files then
  also follow their video through rename, move and delete, as `.srt` files do.
- **A subtitle of another video is never touched.** With `Film.mkv`,
  `Film.en.mkv` and `Film.en.ass`, the last one matches both videos. Renaming,
  moving or deleting either of them leaves it alone. This also protects `.srt`
  files, which have the same flaw today. Pairs already recorded in a journal are
  carried out as recorded.
- **Order.** `.srt` and `.vtt` files are listed before `.ass` and `.ssa` ones, so
  within one language the automatic choice stays with the file it picks today. A
  Czech `.ass` can now be chosen where an English `.srt` was: that is the
  viewer's own order of languages, applied to a file that was invisible before.
  A start sends the first 100 subtitle ids and languages, as many as the server
  accepts; the rest keep working under the ids they were listed with.
- **Size.** Addon files are limited to 2 MB. Library files are limited only on
  the TV addon's route; the player's route reads a file of any size into memory.
  Both now open it the TV addon's way: a regular file of at most 2 MB. Where a
  path may lead is still decided by `libraryTarget`, which refuses a link that
  leaves the library. A larger ASS file, usually one with fonts packed into its
  `[Fonts]` section, is refused, and does not count as a subtitle when a rule
  requires one.
- **Not here:** offering files beside a library video on Android TV. It is
  missing for `.srt` as well and is a change of its own in the TV app.

## Step 2: web and desktop

### Renderer

**JASSUB** (libass compiled to WebAssembly), at the version current when this is
implemented: 2.5.38. (2.5.39 came out on the day of the implementation and
changes the compiled libraries; it was not measured.) It is the library behind the
desktop players people compare with, and Android TV gets the same engine.

ASS.js was considered: MIT, 34 kB, draws with HTML elements. Its own guide says
it cannot match libass exactly, and several effects depend on recent Safari. The
point of this feature is that a sign sits where its author put it.

Costs, to be accepted knowingly:

- Two builds of WebAssembly, 2.1 and 2.2 MB, 0.9 MB compressed. A browser loads
  one of them, and only when a styled track is chosen.
- **The page keeps today's security policy.** Only the response that carries the
  renderer's worker script gets `'wasm-unsafe-eval'` in its `script-src`. A
  worker follows the policy of its own response, so WebAssembly may be compiled
  inside that one worker and nowhere else. It never permits `eval` of text.
  Only JASSUB's worker is used, behind a small worker script and a canvas of our
  own. The part of the package that runs in the page compiles a test module
  there, resizes the canvas by its own rules and brings a GPL-3.0 dependency.
- libass and its parts are LGPL, ISC, MIT and FreeType licensed. They ship as a
  separate, replaceable `.wasm` file, and [licensing.md](licensing.md) has to list
  them with their source.
- The browser is asked for what it needs (module workers, WebAssembly,
  `transferControlToOffscreen`, `requestVideoFrameCallback`), not for its version.
  Without it, plain text stays.
- Without cross-origin isolation, which this application does not set, it runs
  on one worker thread.

`queryFonts` is `false`: no question about local fonts, and no request to Google
Fonts, which secure mode would forbid.

**Checked on 2026-12-23** with JASSUB 2.5.38, this application's policy on the
page, `'wasm-unsafe-eval'` on the worker only, over plain `http://` from an
address that is not localhost:

| Engine | Starts | Sign at its place | 100 animated lines at once, one frame (median / p95) |
| --- | --- | --- | --- |
| Chromium 161 | yes | yes | 3.5 / 19 ms |
| Firefox 162 | yes | yes | 6 / 12 ms |
| WebKit 27.2 (Playwright, macOS; **not a real iPhone**) | yes | yes | 6 / 9 ms |
| Electron 45.7 | yes | yes | 5 / 6 ms |

Measured on an Apple Silicon Mac with a graphics card. On the same Mac without
one (Linux containers) the median is 15 to 55 ms. Without `'wasm-unsafe-eval'`
anywhere, every engine refuses to start it. No request left the server.

The bundled Liberation Sans (SIL OFL 1.1) covers every interface language, and
also Ukrainian, Greek, Turkish, Hungarian, Romanian and Vietnamese. It has no
Japanese or Arabic.

### Getting the original track

The player says `styledSubtitles: true` in its capabilities when the switch is
on and the browser qualifies. For an ASS or SSA track the existing reader then
writes **the original instead of WebVTT**, still one FFmpeg and one file:

```
-map 0:s:N -c:s copy -f ass -ignore_readorder 1 pipe:1
```

The plain form is made from that file with step 1's converter, whenever
`sidecar.vtt` is asked for. It stays because picture in picture and the native
iPhone fullscreen can only show browser cues, and switching to them must not wait
for a new read. One file means one answer to how far the reading got, and no way
for the two forms to disagree. Without the capability the reader, its command and
its file are exactly today's.

The ASS reader differs from the WebVTT one in these points:

- **Coverage is the latest event start**, not the latest end, for pausing,
  resuming and what the player is told. A sign that stays from 0:10 to 16:00 says
  nothing about the dialogue in between; by its end the reader would pause and
  later skip that dialogue. Whether there is something to show yet is still
  decided by the latest end, as today, so a sign followed by a long silence does
  not wait for the next line.
- **A resumed burst** starts one second before the coverage and overlaps on
  purpose. Its header is dropped. Of its events, as many copies of an identical
  line are dropped as the file already holds, so an event is neither lost nor
  doubled, and lines an author repeats on purpose survive. Several events with
  the same start are common in typesetting.
- **A burst that was stopped** can end in the middle of a line. The file is cut
  back to its last line break before the next burst appends. Only whole lines are
  ever served.
- **Finished means written.** The reader counts as finished when the file is
  flushed, not when FFmpeg exits. This applies to WebVTT too: it closes a short
  window in which an incomplete file is served as the final one.
- **An event that began before a seek** is lost when reading starts after it.
  This happens to plain cues today and is not made worse. It is more visible for
  a sign that stays for a minute, so a test records it.

`GET /api/playback/:id/sidecar.ass` serves the original with the same revision,
ownership, readiness and `410` rules as `sidecar.vtt`, including the coverage
headers. The session says `styled: { fonts: n }` when the chosen track has an
original to offer. `roles.ts` lists the new route, or ordinary accounts get 403.

### Timing

The styled form is served with the **source's own timestamps** and no timing
parameters. The player asks the renderer for the source time that belongs to the
picture:

```
source = (video.currentTime + start - delay - sync) / stretch
```

`start` is where the stream's own zero lies in the film (`streamStart`, else
`offset`; zero in direct play). Moving timestamps on the server would clamp an
event that starts before zero and restart its animation at the wrong moment.
Dividing the clock also lets a [stretch](subtitle-sync-spec.md) other than 1
keep karaoke in step with its line.

For an addon or library file: `GET /api/subtitle/:id?format=ass`. It answers
`406` when the file is not ASS, and the player keeps the plain form it already
has. The listing cannot know the format in advance, so the player asks once when
such a subtitle is chosen. For an account with the switch on, the downloaded
bytes are shared by the two requests for one minute, so the addon is asked once.
The key is the resource id, which belongs to one sign-in, and access is checked
again after the read. Media server subtitles are SRT and answer `406` at once.

An embedded track is kept up to 16 MB, one line up to 1 MB. A larger one is read
again as plain text for the rest of the session. The server reads the original only
for an account whose switch is on when playback starts, whatever a page that is
still open asks for.

### Fonts

Matroska files carry fonts as attachments. FFmpeg writes them before the first
event of the same read with `-dump_attachment:t:N <path>`, so they cost no
connection.

- The probe lists attachments: index, declared type, name, size. FFmpeg holds
  them in memory anyway, and the size it reports is the real one.
- Only TrueType, OpenType and collection fonts by declared type or extension,
  then confirmed by their first bytes before they are served.
- At most 64 fonts, 32 MB each and 64 MB together: they all go into the
  browser's memory. Over the limit, the first ones that fit are used. The size on
  disk is checked again before serving.
- Extracted **once per session**, into a new folder of the session's own. FFmpeg
  refuses to overwrite an attachment and then ends without a single subtitle, so
  a second burst never repeats the option. A burst that ends before its first
  output leaves nothing behind; if it failed, the session does without fonts.
- The output path is ours. The name in the file is never used as a path.
- Served by index at `GET /api/playback/:id/font/:n`, under the same session
  check, as `font/sfnt`, `nosniff`, `no-store`. The route is registered before
  the generic `/:generation/:file` one. Deleted with the session.
- They are written only for a session that asked for styling and chose an ASS
  track, so the NAS writes nothing for anybody else.

A font that is missing is replaced by the bundled one. A track that has no fonts
of its own and writes in a script the bundled one does not cover (Japanese,
Arabic, Thai…) keeps plain text, which the browser can draw from the system.

### In the player

- The canvas is a sibling of the video with the video's own box, `object-fit` and
  zoom, so Fill screen and Zoom move a sign together with the picture. The
  controls do not lift it, unlike plain text.
- Plain text is shown until the renderer has drawn once, fonts included. Then the
  plain layer is empty. The cue tracks stay loaded and hidden.
- Switch to plain text when: picture in picture or native fullscreen starts (and
  back when it ends), the renderer does not start within five seconds of having
  its fonts, its worker reports an error, or a frame it was asked for does not
  come within five seconds. One line is logged. A lost drawing context is
  restored by the renderer itself.
- Plain text also comes back while a longer read of the same track cannot be had,
  or takes over two seconds, and gives way again once that read is drawn.
- The account's own size, colour and position **do not apply** to a styled
  track. The settings text says so.
- Subtitles off, hidden, and *subtitles after a skip back* work as for plain
  ones.
- The canvas is limited to 1080 lines of drawing; larger screens scale it.
- The renderer is destroyed on a change of track, source or episode, and when
  the player closes. A later read of the same track only replaces its text.

## Step 3: Android TV

**libass-android** (`io.github.peerless2012:ass-media`, MIT, over libass), which
Jellyfin's Android TV app and NuvioTV use. Minimum Android 5 (0.5.1) or 6
(0.6.0-rc01), below our Android 7.

- **Direct play only.** Media3 then hands over the track and the attached fonts
  from the file itself, without the server. Converted playback and addon files
  keep plain text in this version.
- Drawn by `OVERLAY_OPEN_GL`: a separate layer, so HDR and Dolby Vision output is
  untouched and the interface thread is free. At most 1080 lines.
- **The player is built with it only when the switch is on.** Today the player is
  created before the account's settings arrive, so the settings have to be read
  first. It replaces the
  Matroska reader and the text renderer, and this application already has its own
  renderer factory (`TvRenderersFactory`: E-AC-3 7.1, night audio). With the
  switch off, the player is built exactly as today.
- When it fails to start, Media3's own drawing is used, as today.
- It adds roughly 7 MB to the download, for four processor types. The TV app
  updates itself, so every television downloads that.
- **Version.** Stable 0.5.1 was built against Media3 1.8; the one built against
  our 1.11.1 is a release candidate. Take the stable release that supports our
  Media3 when step 3 starts. If there is none, step 3 waits.

## Settings

`styledSubtitles?: boolean`, a personal setting in Settings → Playback and
subtitles and in the TV's settings:

> **Styled subtitles**
> Show ASS and SSA subtitles with the fonts, colours and positions their author
> gave them. Your own subtitle style does not apply to them.

The row appears where a browser can do it. It goes through the settings route, `PERSONAL_SETTINGS`, backup and the
administrator's user editor for a child, the same way as `subtitleAutoSync`. New
texts go into all ten catalogues. The TV shows the row only from step 3.

## Collisions with NFO files

[NFO files](nfo-files-spec.md) touch the scan, this touches playback. They share
no file in NFO's version 1. Later writing of NFO files and step 1 here both
change `library-sidecars.ts`, so step 1 goes first.

## Delivery

Each step is its own pull request and release, because each is useful alone:

1. Readable ASS everywhere.
2. Web and desktop. The check of the renderer it depended on has passed.
3. Android TV, once a stable libass-android exists for our Media3.

### Tests

- **Step 1:** column orders, commas in text, override blocks, drawings, comments,
  CRLF, UTF-16 and Windows-1250 files, SSA v4, an SRT that merely mentions
  `[Script Info]` in a line of dialogue; the offer and its order, rename, move and
  delete of `.ass` files beside a video, a stem shared by two videos, a journal
  written before the change; a file over the limit and a link; entities on the TV.
- **Step 2, server:** one process per read (asserted by counting processes); a
  long sign does not skip dialogue; a burst that resumes among events with one
  start; a write that ends mid-line; seek, pause and retry; the output of a
  session without the capability is byte for byte today's; fonts over each limit,
  with a hostile name, with a false type, dumped once; another account's session
  gets nothing; an ordinary account gets everything; the addon is asked once; the
  policy of the page and of the worker.
- **Step 2, browser:** a sign at its position (pixel check on a generated file),
  also filled and zoomed; a seek backwards, delay both ways, converted playback
  with an offset, off and hidden, picture in picture and back, an old browser, a
  renderer that does not start.
- **Step 3:** the player built with and without it plays the same test files with
  the same audio route; HDR output; a film with 40 fonts; Android 7, 9, 12 and 14.
  D-pad through the setting. Then the owner's television.
- **Performance:** on the weakest TV and an iPad, a karaoke scene must not drop
  video frames that plain subtitles do not drop.

## Not included

- Styling for converted playback and addon files on Android TV.
- Burning subtitles into the picture. It would force a conversion.
- The private addon for Stremio and Nuvio: plain text, as now.
- Picture subtitles (PGS, VobSub) on the web.
- The viewer's own fonts.

## Decisions for the owner

1. **Off by default.** Recommended, because it costs power on a weak device.
2. **`'wasm-unsafe-eval'` for the renderer's worker.** Needed for step 2. The
   page's own policy stays as it is; only one script file is served with the
   permission. Recommended: accept. **Not confirmed by the owner yet.**
3. **Step 1 by itself, first.** Recommended: it repairs subtitles that do not
   work today.

## What the review changed

Astra reviewed the first version on 2026-12-23 and asked for a rework. All
findings were checked against the code.

| Finding | Outcome |
| --- | --- |
| A long sign makes the reader skip dialogue | Holds. The ASS reader measures by event starts. The WebVTT reader has the same flaw today and is left alone here, because playback with the switch off must not change; it is a follow-up |
| Two outputs disagree about what is published | Holds. One output, the plain form is derived |
| A subtitle of another video is deleted | Holds, today for `.srt` too. Fixed in step 1 |
| The library reader has no limit and follows a link | Holds. Fixed in step 1 |
| The TV app drops library subtitles | Holds, for `.srt` as well. Left out as a separate change; entities are decoded in step 1 |
| A new file displaces today's choice; more than 100 ids stop a start | Holds. Order and cap in step 1 |
| A repeated font dump stops the reader | Holds, measured. Once per session |
| Roles, capability and route order | Holds. Written down |
| The canvas moves with the controls and not with the zoom | Holds. The canvas follows the video |
| Sixty seconds is an arbitrary rule for repeats | Holds. Counting copies |
| Divide the clock by the stretch | Accepted, the server then needs no timing at all |
| A narrower policy | Accepted and checked in four engines |
| A second addon download | Holds. Shared for a minute |

A second reading of the revised version found five more points. Accepted: a
subtitle two videos share is protected in both directions, readiness is separate
from coverage, a script without a font keeps plain text, the list of languages is
capped too. Not accepted:

- *The file check still follows links.* `libraryTarget` resolves a link before the
  file is opened, and refuses a result outside the library. A link inside a library
  that leads into a library nested in it and hidden from the viewer is followed
  today for videos and subtitles alike; that check is a change of its own.
- *A newly found Czech file displaces an English one.* That is what the viewer's
  order of languages asks for.
