# Styled ASS/SSA subtitles

Status: design, not implemented. Approved by the owner on 2026-12-19, design
asked for on 2026-12-23. Roadmap row: *Styled ASS/SSA subtitles*.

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
| ASS track inside the file, direct play | FFmpeg converts it to WebVTT, drawn as plain text | Media3 draws it: colours, bold and position, no embedded fonts or animation |
| ASS track inside the file, converted playback | As above | As the web: WebVTT, plain |
| ASS from an addon | **Broken:** `toWebVtt` treats every file as SRT, so no cue is found | **Broken**, same route |
| `.ass` or `.ssa` file beside a library video | **Not offered:** only `.srt` and `.vtt` are recognised | **Not offered** |
| Jellyfin, Emby and Plex external subtitles | Converted by that server to SRT | Same |

Reading an embedded track runs one FFmpeg per session, in bursts, so that a
source that allows few connections is not opened twice (`PlayerSidecars`). That
limit shapes this design.

## Step 1: readable ASS everywhere

Server only, no switch. It is worth shipping by itself.

- `subtitle-text.ts` recognises ASS by its content (`[Script Info]` or
  `[V4+ Styles]` / `[V4 Styles]` before the first cue), not by its name, and
  converts `[Events]` to WebVTT.
  - The `Format:` line decides the columns; the text is the last one and may
    contain commas.
  - Override blocks `{…}` go, `\N` and `\n` become line breaks, `\h` a space.
    Drawings (`\p1` and higher) and `Comment:` lines are dropped.
  - Cues are sorted by start. `&`, `<` and `>` in the text are escaped.
  - Everything that reads a subtitle through this function gains it: the player,
    the TV, the private TV addon and automatic subtitle timing.
- `.ass` and `.ssa` join `.srt` and `.vtt` for files beside a video. The pattern
  lives in three places today (`library-sidecars.ts`, `routes/curate.ts`,
  `local-copy-admission.ts`); it becomes one exported pattern. These files then
  also follow their video through rename, move and delete, as `.srt` files do.
- The readers' size limits stay: 2 MB for addon and library files. A larger ASS
  file, usually one with fonts packed into its `[Fonts]` section, is refused as
  now.

## Step 2: web and desktop

### Renderer

**JASSUB** (libass compiled to WebAssembly), at the version current when this is
implemented; 2.5.38 on 2026-12-23. It is the library behind the
desktop players people compare with, and Android TV gets the same engine.

ASS.js was considered: MIT, 34 kB, draws with HTML elements. Its own guide says
it cannot match libass exactly, and several effects depend on recent Safari. The
point of this feature is that a sign sits where its author put it.

Costs, to be accepted knowingly:

- About 2.1 MB of WebAssembly, loaded only when a styled track is chosen.
- `script-src` in `server/src/secure.ts` needs `'wasm-unsafe-eval'`. It permits
  compiling WebAssembly, not `eval` of text. It is sent to every page.
- libass and its parts are LGPL, ISC, MIT and FreeType licensed. They ship as a
  separate, replaceable `.wasm` file, and [licensing.md](licensing.md) has to list
  them with their source.
- Safari 17, Chrome 85 or Firefox 105. Older browsers keep plain text.
- Without cross-origin isolation, which this application does not set, it runs
  on one worker thread. An installation on plain `http://` has no isolation
  either, so that is the case to measure.

`queryFonts` stays `false`: no question about local fonts, and no request to
Google Fonts, which secure mode would forbid.

### Getting the original track

The player says `styledSubtitles: true` in its capabilities when the switch is
on and the browser qualifies. For an ASS or SSA track the existing reader then
writes **both** forms in one FFmpeg process:

```
-map 0:s:N -c:s webvtt -f webvtt pipe:1
-map 0:s:N -c:s copy   -f ass -ignore_readorder 1 pipe:3
```

Checked on FFmpeg 6.1.1 (2026-12-23): one process delivers both as the source
is read, with matching timestamps after `-ss`. The plain form stays because
picture in picture and the native iPhone fullscreen can only show browser cues,
and switching to them must not wait for a new read.

- **Coverage, readiness, pauses, retries and revisions** keep being decided by
  the WebVTT file alone. The ASS file follows it.
- **Published lines only.** The ASS file is served up to its last line break.
- **A resumed burst** writes a header again, which is dropped, and may repeat
  events near the seek. An exact repeat of a line from the previous burst that
  starts within its last 60 seconds is dropped. libass would otherwise stack the
  two copies one above the other.
- **An event that began before a seek** is lost when reading starts after it.
  This happens to plain cues today and is not made worse. It is more visible for
  a sign that stays for a minute, so a test records it.

`GET /api/playback/:id/sidecar.ass` serves it with the same revision, ownership,
readiness and `410` rules as `sidecar.vtt`, including the coverage headers.

### Timing

The styled form is served with the **source's own timestamps**. The renderer's
`timeOffset` carries the session offset, the viewer's delay and the automatic
shift. Moving the timestamps on the server would clamp an event that starts
before zero and restart its animation at the wrong moment.

A stretch from [automatic timing](subtitle-sync-spec.md) other than 1 cannot be
expressed that way. The server multiplies the event times in that case.

For an addon or library file: `GET /api/subtitle/:id?format=ass`, with `stretch`
as the only timing parameter. It answers `406` when the file is not ASS, and the
player keeps the plain form it already has. The subtitle listing cannot know the
format in advance, so the player asks once when such a subtitle is chosen.

### Fonts

Matroska files carry fonts as attachments. FFmpeg writes them at the start of
the same read with `-dump_attachment:t:N <path>`, so they cost no connection.

- The probe lists attachments: index, declared type, name, size.
- Only TrueType, OpenType and collection fonts by declared type or extension,
  then confirmed by their first bytes.
- At most 64 fonts, 32 MB each and 128 MB together. Over the limit, the first
  ones that fit are used.
- The output path is ours: `font-<n>` in the session's folder. The name in the
  file is never used as a path.
- Served by index at `GET /api/playback/:id/font/:n`, under the same session
  check, as `font/sfnt`, `nosniff`, `no-store`. Deleted with the session.
- They are written only for a session that asked for styling and chose an ASS
  track, so the NAS writes nothing for anybody else.

A font that is missing is replaced by the renderer's bundled one. Whether that
one covers Czech and the other interface languages is **not verified**; if it
does not, a font with a free licence is added.

### In the player

- The canvas lies in the layer that holds plain subtitles now. While it draws,
  the plain layer is empty. The cue tracks stay loaded and hidden.
- Switch to plain text when: picture in picture or native fullscreen starts, the
  renderer fails to start within five seconds, its worker dies, or the browser
  loses the drawing context twice. One line is logged; the viewer sees subtitles
  either way.
- The account's own size, colour and position **do not apply** to a styled
  track. The style panel says so while one is showing.
- Subtitles off, hidden, and *subtitles after a skip back* work as for plain
  ones.
- The canvas is limited to 1080 lines of drawing; larger screens scale it.
- The renderer is destroyed on a change of track, source or episode, and when
  the player closes.

## Step 3: Android TV

**libass-android** (`io.github.peerless2012:ass-media`, MIT, over libass), which
Jellyfin's Android TV app and NuvioTV use. Minimum Android 5 (0.5.1) or 6
(0.6.0-rc01), below our Android 7.

- **Direct play only.** Media3 then hands over the track and the attached fonts
  from the file itself, without the server. Converted playback and addon files
  keep plain text in this version.
- Drawn by `OVERLAY_OPEN_GL`: a separate layer, so HDR and Dolby Vision output is
  untouched and the interface thread is free. At most 1080 lines.
- **The player is built with it only when the switch is on.** It replaces the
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

It goes through the settings route, `PERSONAL_SETTINGS`, backup and the
administrator's user editor for a child, the same way as `subtitleAutoSync`. New
texts go into all ten catalogues. The TV shows the row only from step 3.

## Collisions with NFO files

[NFO files](nfo-files-spec.md) touch the scan, this touches playback. They share
no file in NFO's version 1. Later writing of NFO files and step 1 here both
change `library-sidecars.ts`, so step 1 goes first.

## Delivery

Each step is its own pull request and release, because each is useful alone:

1. Readable ASS everywhere. Small, server only.
2. Web and desktop. Starts with a throwaway check of the renderer under our
   content security policy, over plain HTTP, on Chrome, Firefox, Safari and the
   desktop app. If that fails, the design comes back here before any player code.
3. Android TV.

### Tests

- **Step 1:** column orders, commas in text, override blocks, drawings, comments,
  CRLF, UTF-16 and Windows-1250 files, SSA v4, an SRT that merely mentions
  `[Script Info]` in a line of dialogue; the offer, rename, move and delete of
  `.ass` files beside a video, including a journal written before the change.
- **Step 2, server:** both forms from one process (asserted by counting
  processes); a burst that resumes; a write that ends mid-line; seek, pause and
  retry; fonts over each limit, with a hostile name, with a false type; another
  account's session gets nothing; no font is written without the capability.
- **Step 2, browser:** a sign at its position (pixel check on a generated file),
  a seek backwards, delay both ways, converted playback with an offset, off and
  hidden, picture in picture and back, an old browser, a renderer that does not
  start. Over `http://` and `https://`.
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
2. **`'wasm-unsafe-eval'` in the security policy.** Needed for step 2.
   Recommended: accept.
3. **Step 1 by itself, first.** Recommended: it repairs subtitles that do not
   work today.
