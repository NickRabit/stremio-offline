# Playback

The Docker image and desktop apps include FFmpeg. The player always picks the
cheapest path: the browser reports which codecs it can handle, and the server
decides.

| Source | Mode | NAS load |
| --- | --- | --- |
| MP4/WebM the browser can play | direct play, FFmpeg never starts | none |
| MKV with H.264 or HEVC the player supports | remux to fMP4, video copied | negligible |
| HLS playlist, whatever the addon names it | remux of the tallest rendition, copied | negligible |
| AC3, DTS, or TrueHD audio the player cannot take | remux, only the audio converted to AAC | low |
| MPEG-4 ASP, VC-1, and similar | real transcode to H.264 | high |

A playlist is never handed to the browser as it is: some hosts cut segments that
neither start on a keyframe nor repeat the stream headers, and the browser can then
play from the start but not after a seek. FFmpeg reads the headers once and copies
the picture through.

For ten minutes after a web source redirects, the media proxy asks the address the
last successful read landed on. It still validates that address and sends only the
headers a redirect would have forwarded. A remembered address that stops answering
is forgotten, with the original source asked again in the same request. Playlists
and signed child reads are not remembered.

The current mode is shown in the player header; the real source codecs appear
in playback settings.

Quality other than **Original** transcodes the picture when the file is taller than
the chosen quality or heavier than it allows, because neither can be reduced by
copying. A file that already fits is copied instead, which costs the CPU next to
nothing: no taller than the quality, an overall bitrate of at most three quarters
of the quality's cap (1080p 6 Mb/s, 720p 3 Mb/s, 480p 1.5 Mb/s) so its peaks above
the average stay under it, and a picture codec the player can take as it is.
When the probe found no height or bitrate, or the player refused a copy, the
picture is transcoded; the sound is converted whenever the player cannot take it
as it is. On a NAS without QuickSync, stay on original quality: with a codec the
player supports, the mode label then reads *Direct Stream* and the CPU stays idle. See
[Hardware acceleration](hardware-acceleration.md).

A direct stream the browser refuses before its first frame is converted once,
as a transcode. Some MP4s put their index first and the media after it as
hundreds of separate top-level boxes. FFmpeg's MP4 reader -- Chromium's too --
walks every top-level box when it opens such a file: hundreds of range
requests, or the whole file read through, before the first frame. Chromium
never gets there and reports no error. Before such a source is inspected, the
server reads its top-level box headers (a few 16-byte range reads, at most three
seconds). When four or more media boxes follow the index, the media proxy
serves the file with the first media box's size grown to reach the end of the
file. The other boxes' headers become bytes inside it that nobody reads --
every sample is found by its absolute position in the index -- so the file
opens as an ordinary one, with one request, in the browser, on the TV and in
FFmpeg. The rewrite applies only to a response of exactly the size the check
saw, and only over the bytes it saw. When it cannot be made (an unknown size, or
a box too large for its header), a browser gets a copy into a stream from the
start instead.

Should a direct stream still never load, after 20 seconds of wanting to play
with no metadata the player asks for a conversion too. Since such a stall says
nothing against the codecs, the server copies the streams first and transcodes
only if the copy is refused as well. Time spent paused does not count.

A copy can also be refused later. Safari resets its decoder at a place it cannot
decode and starts again, over and over. After the second reset within ten seconds
of film, or the fourth within a minute, the web player asks for a transcode. It
does so after a single reset too when the picture then stands for five seconds
on data the browser already holds.

The TV does the same with a file its player cannot read, such as one cut short
whose index lies past its end: the server first copies the streams into a new
container, and transcodes only if that fails too. The audio and subtitle tracks
chosen in the player, the position, and a seek still under way are kept.

When playback stalls repeatedly, the player offers a lower quality; a smaller
bitrate helps network drop-outs. The offer appears only when the server has
hardware acceleration, because a software transcode on a weak CPU would make
stalling worse.

## Seeking

Converted segments currently stay in `DATA_DIR/playback`, or under
[`PLAYBACK_DIR`](configuration.md) when it is set, for the lifetime of their
generation. The proposed [bounded playback buffer](playback-buffer-spec.md)
describes RAM storage, safe eviction, and the verification required before
changing this behavior; it is not implemented yet.

Inside an already converted stretch, seeking is instant. A jump further ahead
restarts conversion from the new position with `-ss`. HTTP Range means nothing
before that point is downloaded, so a jump anywhere in a film takes about a
second. Subtitles shift by the same amount. Direct play seeks natively in the
browser.

Because remux copies video, the stream starts at the nearest keyframe before the
requested time. The browser and the TV app send the `startsInside` capability, are told
where the stream really starts (`streamStart`) and go on to the requested time by
themselves.

When restarting conversion at a new position fails twice, the session returns to
the previous generation if its conversion is still running or exited cleanly and
its `master.m3u8` remains available. A failed seek then resumes the old position;
a failed track, quality or escalation restart restores the old generation too,
but still reports the failure to the client. A dead process or incomplete output
does not qualify, so the restart failure propagates unchanged.

## Lead cap

`PLAYBACK_LEAD_CAP_SECONDS` limits how far a conversion may run ahead of the
furthest segment the player has fetched. It is off by default (`0` or unset).
When enabled, FFmpeg is suspended with `SIGSTOP` once it is more than the high
mark ahead, and resumed with `SIGCONT` when the lead falls below 60% of that
mark. For example, `300` suspends above 300 seconds ahead and resumes below 180.

A stream that carries subtitles for AirPlay has a cap of 120 seconds even when this is off, and from the
first second. FFmpeg would otherwise run through a film with few lines of subtitles at full speed.
It starts without `-readrate`, which with subtitles either does not brake at all or holds the film back to
its own speed: the server lets 30 seconds through and then adds to them at the read rate. Past the cap it
still lets a piece through before 0.75 of the target duration is over, also while the film is paused, because
Apple's player gives up a list that stands still.

A film sent over AirPlay as [one list of its whole length](airplay-spec.md#the-length-of-the-film-and-moving-in-it)
has the same cap. Its list does not grow, so the conversion simply stops there and goes on below 60% of the cap.

The produced position is checked on every FFmpeg progress update, not by a
timer, so the burst `-readrate` makes after a resume is stopped again promptly.
A generation is never suspended before the player fetches its first segment or
while a seek, track change or conversion escalation is starting. Stopping the
session or starting a restart resumes the process first.

When the web player waits for a position just past the produced edge, its ping
carries that absolute position as `waitingFor`. The server treats it as fetched
for the cap decision while the player waits, so the conversion resumes without
waiting for the eight-second seek fallback. The position counts for at most 20
seconds past the produced edge, for 30 seconds, and only until the player has
fetched up to it; a viewer who jumps elsewhere meanwhile costs at most that much
extra lead.

Windows has no `SIGSTOP`, so the cap stays off there and logs a warning if the
variable is set. Subtitle extraction and preview processes are independent and
are not suspended.

## Conversion summary

Each remux or transcode session writes one `INFO` line, `Conversion summary`, when
it stops. Direct play writes no summary.

| Field | Meaning |
| --- | --- |
| `id` | Playback session id |
| `mode` | The session's final playback mode |
| `generations` | Number of conversion generations started, including failed attempts |
| `producedSeconds` | Whole seconds written across all generation playlists |
| `fetchedSeconds` | Whole seconds up to the furthest video segment the client requested in each generation |
| `unfetchedSeconds` | Produced seconds the client did not fetch |
| `bytesWritten` | Total size of the files left in the generation directories when they were settled |
| `suspendedSeconds` | Whole seconds the conversion spent suspended by the lead cap |
| `ended` | `closed`, `orphaned`, `unclaimed`, `idle`, `failed`, `revoked`, `shutdown`, or `paused` |

### AC-3 after a seek

AC-3 and E-AC-3 are copied only when a remux starts at zero; from any later
position, or during a transcode, the audio is stereo AAC. The descriptor reports
the codec and channels actually sent. A client that sends the capability
`surroundAac` (the Apple TV app) gets AAC 5.1 instead whenever sound with more
than two channels has to be converted, except after it refused a copy. The stereo fallback is kept because the
original failure was seen on a real file, and no synthetic reproduction or
muxer option was found that made the copy reliable.

## A long pause

A converted session that has been paused without interruption for longer than
`PLAYBACK_PAUSED_RELEASE_MINUTES` (default 30, `0` never) is stopped so it no
longer holds FFmpeg, a hardware encoder slot, or a remote source connection.
Direct play is left alone. The pause clock starts on a ping that reports
`paused: true` and is not moved forward by later paused pings. Any sign of
playing resets it: a ping that reports playing, a seek, a track or quality
change, an escalation, or a segment request that advances the furthest fetched
index. A ping without the field, including from an older client, never starts
the clock.

When the viewer presses play afterwards, the web player and Android TV start a
new session at the paused position with the same audio track, subtitle track
and quality. A successful recovery shows buffering rather than an error, and
the saved progress is unchanged. If the server also dropped the source id
while the session was gone, the web player looks that source up once and
starts its fresh id at the same position. A failed lookup is reported once;
later session pings do not repeat it.

## A session the server closed

The server closes a playback session after 90 seconds without a player request.
When the web player later finds that session gone, it starts a new one at the
current position once, preserving the paused state, the audio and subtitle
tracks, the chosen quality and the subtitle delay. Another loss before playback succeeds is reported as an
ordinary failure.

## A conversion that ends short

A dropped source can make FFmpeg finish its playlist with `#EXT-X-ENDLIST` and
exit successfully well before the probed duration. The server treats that as
short only when the reached position is more than `max(30 seconds, 2%)` from the
end; the tolerance absorbs normal timestamp and keyframe differences. Without a
probed duration it cannot judge the end and reports a normal completion.
A conversion that exits with an error before the end is reported as failed and
handled the same way; one that exits with an error but reached the end, or one
without a probed duration, is a normal completion.

The clients read `GET /api/playback/:id/status` when converted playback ends. A
short result restarts conversion at the reached position, at most three times
per opened source; the fourth short end is a network failure. Direct play never
makes this call. The web player tells a file cut short by the browser jumping to
its end: it then says that the source stopped early and keeps the last position,
instead of closing and marking the title watched.

When the server stops answering during playback (it is restarted or updated),
the web player says so and asks again every two seconds for up to three minutes.
Once the server is back, playback goes on where it stopped; a library file is
opened again by its path, because the restarted server gives it a new id.

The TV treats a 502, 503 or 504 the same way, because a proxy in front of the
server answers with them while the server is away. When the server itself refuses
to start the source, the TV says so at once.

## A source that goes silent

Some sources stop sending without closing the connection. After 15 seconds
without a byte (10 for a read several requests share), the server drops the
connection and asks again from the next byte. A player that is not reading, because
it is paused or its buffer is full, is never taken for a silent source. A transfer
is given up after five pick-ups; one that brought new bytes and then lasted more
than 30 seconds starts the count again. A source that cannot go on from the next
byte is given up at once.

A conversion has 40 seconds to deliver its first segments. If at least 20 of them
were spent waiting for the source, the source is blamed: no software attempt
follows, and the hardware encoder is not counted as failing.

## Player controls

The picture fills the available player area without cropping. The header and
bottom controls overlay it, so hiding the controls does not resize the video.
Subtitles move above the bottom controls while they are visible.

**Fill screen** crops the edges instead, so a 21:9 or 4:3 picture fills a
16:9 screen. On the web and the desktop app it is a button in the player and
lasts for that playback. On Android TV it is a row in the **Quality** panel,
below the speed, and the television keeps the choice for every later playback.

**Zoom** enlarges the picture around its centre on top of either, from off
(100 %) to 150 % in 5 % steps, and crops what falls outside the screen. It is
for a film whose black bars are part of the picture itself, which Fill screen
cannot see. Subtitles stay on the screen. On the web and the desktop app it is
a choice in the **Picture** group of the player settings; on Android TV it is
the row below **Fill screen**, where LEFT and RIGHT change it a step at a time
and OK goes round the steps. Each browser and each television keeps its own
zoom for every later playback; it is off until someone chooses one.

**Sleep timer** pauses playback after 15 minutes to 2 hours, or closes the player when
this title ends instead of going on to the next episode. On the web and the desktop app
it is in the **Picture** group of the player settings and the bottom bar says when; on
Android TV it is the row below **Zoom**, where LEFT and RIGHT change it and OK goes round
the choices, and the time stands under the clock.
A film the timer has paused stays paused until you touch something, even when a seek or
a restarting server was just being dealt with.
The paused screen may then go dark, and the place in the film is kept. The timer
follows you to the next episode and ends when the player closes; watching
together has none, because everybody plays by one clock.

**Picture in picture** keeps the film in a small window above other windows while
you do something else. On the web and the desktop app it is a button in the
player, shown when the browser supports it.

The close button and favorite star stay at the top right in every orientation.
Playback, seeking, subtitle visibility, settings and fullscreen are available
from the bottom controls. Playback settings contain quality, audio and subtitle
track selection, source codecs, and downloads to the library or device.
Controls stay visible while settings are open or a control has keyboard focus.
Double-click the picture to toggle fullscreen. Hovering or dragging on the
timeline shows preview frames for library files; a remote source gets none, because
each frame opens the file afresh and hosts that count connections stop answering. Volume is remembered on the current device.

For a series with a next episode available, finishing an episode offers a
five-second countdown, **Play now** and **Cancel**. The next episode carries
your audio and subtitle choices. If you picked the source by hand, it stays
with that provider while it still has a source; if the active rule picked it, the
rule picks again, and a library copy of the next episode that meets the rule
plays from the library. The library also offers previous/next-file navigation. Finishing
a movie, or the last episode there is, closes the player and returns to the title's detail.

On Android TV the countdown card plays the next episode at zero, **OK** plays it at once
and **Back** dismisses it. An episode started from a catalogue title's detail moves on
through that detail the same way: a source you picked by hand -- in the detail's
**Sources** or in the player's own -- stays with that provider (the same addon install,
not just one of the same name) while it has a source, and otherwise the detail's source
rules pick, the same way Play would there. When that episode has nothing playable, the player closes on its detail,
which shows the sources or the reason.

**Settings → Playback and subtitles → Offer the next episode** can bring that offer forward: at
97–99 % of the episode, or 30 s to 3 min before its end. With either of those, a
known start of the end credits brings it forward further. **When the episode ends**
keeps the behaviour above.

**Settings → Playback and subtitles → Still watching?** (per account, after 3 episodes by
default; Never, or after 2–5) stops episodes running on to an empty room. When
the player has moved on by itself that many times in a row with nobody touching
anything -- the countdown ran out each time -- the next offer pauses the
episode and asks **Still watching?** instead of counting down. **Continue**
plays on and starts a new count; **Stop** closes the player. Any key, click,
tap, scroll or media-key press counts as somebody watching and resets the
count, and so does pressing Play behind the question. Escape on the web, or
**Back** on Android TV, hides the question and leaves the title paused. Left
unanswered for 10 minutes, the question closes the player. Only hand-overs that
actually started the next episode count; a pointer moving over the web player
does not.

### What is playing, chapters, intro and credits

Under the title the player names what actually plays: the resolution (`4K`,
`1080p`, …), HDR10, HLG or Dolby Vision, and the audio format with its channels.
A conversion is described as converted (H.264, stereo AAC, no HDR), not as the
source was.

While the controls are up, the player says when the film or episode will end
("Ends at 21:50", in the interface language's clock on the web and the desktop
app, in the TV's own 12/24-hour format under the clock on Android TV). It counts
from the position on screen, so it follows a seek straight away, and it moves on
while playback is paused.
The time of day sits in the top-right corner of the player head on every
platform: on the web and the desktop app in the interface language's clock,
beside the close button.

A file with two or more chapters gets marks on the timeline, the current
chapter's name above it, its name in the timeline preview, and a chapter list
that jumps to a chapter (on the TV, the **Chapters** button). On the web the
player settings show a **Chapters** row naming the current chapter; it opens the
list as a page of the panel, with a way back and Escape returning to the
settings. The settings themselves are grouped into picture, sound and
subtitles, with the codec and the saving actions kept at the foot.

For a film or an episode with an IMDb id, the server asks
[IntroDB](https://introdb.app), a community database, where the intro, the recap
and the end credits are. While one of them plays, **Skip intro**, **Skip recap** or
**Skip credits** appears (on the TV, OK skips while the controls are hidden).
Skip credits starts the next episode when there is one. **Settings → Playback and
subtitles → Intro and recap → Skip automatically** skips intro and recap without asking,
once each per episode. Only the server talks to IntroDB, sends it nothing but the
IMDb id with the season and episode, and keeps its answers for a day, so secure
mode leaves it on. A library file is looked up under the title it is bound to.
IntroDB times one cut of a title and does not say which, so the players keep an
intro or a recap only when it starts in the opening fifth of the file (at most 20
minutes in) and credits only when they run to within 45 seconds of its end;
credits timed on a shorter cut are not shown a minute or more before the end.
A title IntroDB does not know, or an unavailable service, simply shows no button.

## Keyboard

| Key | Action |
| --- | --- |
| <kbd>Space</kbd> or <kbd>k</kbd> | play / pause |
| <kbd>←</kbd> <kbd>→</kbd> | ±10 s |
| <kbd>m</kbd> | sound off / on |
| <kbd>f</kbd> | fullscreen |
| <kbd>p</kbd> | picture in picture |
| <kbd>c</kbd> | hide / show subtitles |
| <kbd>&lt;</kbd> / <kbd>&gt;</kbd> | slower / faster |
| <kbd>,</kbd> / <kbd>.</kbd> | move subtitles earlier / later by 0.25 s |

The letters work with Caps Lock on and on layouts without Latin letters, where
the key in the same place counts. Combinations with Ctrl, Cmd or Alt stay with
the browser. While the player is open, Tab moves only among its controls.

## Media keys and system controls

While the player is open it publishes the title and poster through the
browser's Media Session API. The keyboard's play/pause, next and previous keys
then work even with the tab in the background, and the macOS Now Playing
widget, the Windows media overlay, headphones and a phone's lock screen show
the title with play, pause, ±10 s and scrubbing. Next and previous appear only
when the player has a next or previous episode. Seeks from these controls go
through the player's own timeline, so a converted stream seeks the same way as
<kbd>←</kbd> <kbd>→</kbd>. Closing the player clears what it published.

### Speed, subtitle appearance and sound

**Speed** runs from 0.5× to 2× in quarter steps, with the pitch kept. It is
remembered on the current device, a badge such as `1.5×` shows any speed other
than normal, and "Ends at" divides what is left by it. On the web and desktop
it is the first row of the player settings (<kbd>&lt;</kbd> and <kbd>&gt;</kbd>
step it); on Android TV it is the first row of the **Quality** panel, where
**OK** goes round the steps and **Left**/**Right** stop at the ends. While the
TV sends AC-3, E-AC-3 or DTS to the amplifier as it is (passthrough), the sound
cannot be stretched: the TV plays at normal speed, the badge shows that, and the
row says why. Above 1.5× a converted stream can outrun the server's conversion
and stall; the web offers to go back to normal speed, the TV does not yet.

**Boost dialogue** and **Even out loudness** are the two switches in the web and
desktop player's **Sound** settings group. Dialogue boost moves the balance
towards the centre of a surround mix or the middle of stereo, while Even out
loudness compresses loud and quiet parts towards the same level. They can be
used separately or together. Processed sound is played in stereo, the switches
are remembered per device, and a stream whose channels cannot be mixed by the
browser is not offered the switches. The sound may be unavailable in iPhone or
iPad Safari, which can play HLS natively without the processing path the web
player uses.

**Subtitle appearance** -- size, colour, text opacity, background (none, box or
line) and its opacity, edge (shadow, outline or none) and height above the
bottom -- is stored with the account, so the web, the desktop app and Android TV
draw subtitles alike. An HDR title can use its own look, which starts as the
normal one with the text at 75 %. On the web it is in **Settings → Playback and subtitles**;
on Android TV in **Settings → Audio and subtitles → Subtitle appearance**, a panel with a full-size
preview where **Left**/**Right** change a value and every change is saved at
once. Untouched, the TV keeps its own system subtitle style, as before.

**The same two switches on Android TV** are in the **Audio and subtitles** panel,
under the audio tracks. They run in the TV's own player, so direct play stays
direct play, the server does no extra work and the sound keeps its channels.

- **Boost dialogue** lowers everything but speech. Speech means the centre
  channel of a 5.1 or 7.1 track, or what both sides of a stereo track share. The
  rest goes down by 4 dB (3 dB on stereo) and the bass channel by 6 dB more. A
  mono track, or a rare layout such as 5.0 or 6.1, stays as it is.
- **Even out loudness** presses loud scenes towards quiet ones and lifts the
  whole by up to 9 dB.
- With both on, speech is made louder instead of the rest quieter, because the
  levelling keeps it in range. That is what the single **Night audio** switch did
  before 0.8.31. A TV that had it on starts with both switches on and sounds the
  same.

The choices are remembered on the device. Changing either one reloads the stream
at the same position, and with both off the processor is not part of the player's
sound at all. Neither can change sound passed through to an amplifier as a
bitstream, and the rows say so for such a track.

**E-AC-3 7.1 to a receiver** (Android TV). The TV player passes E-AC-3 7.1
through with the HDMI layout of E-AC-3 5.1. A 7.1 stream is a full 5.1
programme plus a dependent substream for the back pair, so a 5.1 soundbar
decodes it and a 7.1 receiver still gets the whole stream. Media3 alone opens a 7.1
output for it on Android 10-12 TVs, and a Shield behind a Samsung TV and a
Sonos Arc played that silent, with only half-second bursts of sound and no
error, while E-AC-3 5.1 played -- most likely the 7.1 output takes an HDMI mode
the TV's ARC cannot forward. On
Android 9 and older, and 13 and newer, Media3 reads the HDMI channel count and
refuses the 7.1 bitstream to a 5.1 soundbar outright. When no audio track of a
source can be played, the TV logs `No playable audio track` with each track's
codec, channels, language and support, locally and to the server; every
bitstream it sends is logged as `Audio bitstream` with the source's channels
and the ones sent.

## Audio tracks and subtitles

The player lists audio tracks and subtitles, including off. Subtitles come from
two places:

- **embedded in the file** — extracted as a WebVTT sidecar (muxing them into
  fMP4 HLS makes FFmpeg die with "timescale not set"),
- **subtitle addons** (for example OpenSubtitles) — attached in the browser.

Subtitle files beside a library video (`Film.srt`, `Film.cs.srt`; also `.vtt`,
`.ass` and `.ssa`, up to 2 MB) are offered in the player as external tracks and
follow the video when it is renamed, moved or deleted. A file that would belong
to two videos in the folder (`Film.en.srt` beside `Film.mkv` and `Film.en.mkv`)
is offered but never moved or deleted with either.

ASS and SSA subtitles are read whatever they are named and shown as plain text,
without their fonts and positions.

**Styled subtitles** (Settings → Playback and subtitles, off by default, per
account) draws them as their author made them instead, with their fonts, colours,
positions and effects. It works on the web and in the desktop app, for tracks
inside a file, files beside a library video and files from addons.

- The account's own subtitle appearance does not apply to such a track. A sign
  belongs to a place in the picture, so it also moves with **Fill screen** and
  **Zoom**, and the controls do not lift it.
- Fonts attached to the file are used. A missing font is replaced by Liberation
  Sans. A track without fonts of its own, in a script that font does not cover
  (Japanese, Arabic, Thai), stays plain text.
- Plain text also stays in picture in picture, in the iPhone's native fullscreen,
  in a browser that cannot draw styled subtitles (the setting is not offered
  there), and when the drawing fails. The log then says why.
- After a jump to a part of the film whose subtitles were not read yet, a sign of
  a track inside the file that began before that place is not drawn. Plain lines
  have the same limit.

Audio or quality changes restart conversion at the current position. Subtitle
changes keep video playing; **Off** stops the subtitle reader. If an audio,
subtitle or quality change fails, the previous choices remain selected and
playback continues with them. Bitmap subtitles (PGS, VobSub) are not offered
because they cannot become WebVTT.

The subtitle icon in the controls (or <kbd>c</kbd>) does not change the track: it
only stops drawing the text. Playback and conversion keep going, and turning
subtitles back on is instant, even mid-line.

**Subtitles while the sound is off**: muting the web player with the speaker or
<kbd>m</kbd>, or pulling its volume down to nothing, shows subtitles that are hidden
or off until the sound is back; <kbd>c</kbd> hides them again and brings them back. Hidden subtitles come
back as they were. With subtitles off it uses one from an addon in your subtitle
language, your second one or the spoken one; tracks inside the file are not started,
because that would interrupt the film. Your own choice of subtitles does not change.

**Subtitles after a skip back** (Settings, on by default, per account): with
subtitles off or hidden, a skip back of up to 30 seconds shows subtitles for
the replayed seconds only, the way Emby 4.10.2 does. They go away again once
playback passes the point the skip started from; a chain of skips counts from
the first one, a jump further back than 30 seconds is navigation and shows
nothing, and picking a subtitle, the subtitle icon or <kbd>c</kbd> ends the
replay. On the web a quick-hidden track is simply drawn again; with subtitles
off, an addon subtitle in the account's first subtitle language, then its
second, else the spoken language is mounted for the replay. Embedded subtitles are not used there,
because reading them would restart the server's subtitle reader. On Android TV
an embedded text track that the television draws itself in direct play is
selected for the replay, otherwise the addon subtitle; the server is never
asked to restart anything.

**Subtitle delay** in playback settings adjusts embedded and addon subtitles
in 0.25-second steps, from −30 to +30 seconds. Positive delay makes text appear
later; **Back in step** resets it. The adjustment lasts for this playback session.

**Automatic subtitle timing** does it for you. Turn it on in **Settings →
Playback and subtitles** (on Android TV in **Settings → Audio and subtitles**);
it is off at first and belongs to the account. When you play a video from a local library and choose an
addon subtitle or a subtitle file beside it, the server compares the times of the
lines with the speech in the audio. If it finds a reliable match, it moves the
subtitles earlier or later; the player says so and lets you undo it. Otherwise
nothing changes. A measurement can take a minute or more. Embedded and forced
subtitles and sources outside your own library are left alone.

**Settings** pick preferred audio and subtitle languages. The first-run
interface language seeds both preferences. Audio selection prefers that
language, then the account's second audio language, then a default or first
available track. The second audio language defaults to English and can be set
to none; it only picks the track at the start and does not change how sources
are ranked or downloaded. Audio that falls back to it still counts as not
understood, so subtitles in the first subtitle language are turned on.

Subtitle selection prefers the first subtitle language from anywhere, embedded
before addon. It then uses the account's second subtitle language the same way.
The second language defaults to English and can be set to none. Full embedded
tracks come before addon tracks in their language, and forced-only embedded
tracks come last. If the audio already matches your preferred audio language,
only a forced subtitle track in the first subtitle language is selected
automatically. The optional subtitle-menu filter hides other languages while
keeping Off, the selected subtitles, untagged tracks and a **More languages…**
entry for the rest of the title. See [Languages](languages.md).

When a television starts the same film again, after an error or with another source, it brings back the
subtitles you were watching, full or forced only. When the new source does not have them, an addon's subtitles
in the same language fill in, also when they arrive after the start. New in 0.9.57 (Android TV and Apple TV).

Some files do not say what language their audio is in, and nor does the source's
listing. The player then cannot know that you understand it, so it starts
subtitles. To say that you understand it, turn on **I understand this sound**: on
the web and in the iPhone and iPad app it is in the player's settings, under
**Sound**, on Android TV and Apple TV in the tracks panel, under the sound tracks.
The subtitles go away, except for forced ones (in a film kept in the phone those
go too). Turn it off to take it back.

The player can also ask by itself. Turn on **Ask about an unknown language** in
**Settings**, under playback and subtitles on the web and under audio and
subtitles on a television. It is off until you do, and it holds for your account
on every device. The web and the phone then ask for a few seconds: **We don't
know what language this is in**. The televisions ask for 15 seconds in the
corner: press OK on the remote while the controls are hidden, or choose the same
button among the controls. New in 0.9.59.

The server remembers the answer for your account, that file and that audio
track, so next time it starts without subtitles. Another source of the same
film, or the next episode, is another file, and so is a file an addon gives a
new address each time. Subtitles you picked yourself are left alone. Protected
online films do not offer the answer. Kodi shows subtitles by its own settings
and does not ask.

In the source list, language is guessed from the title the addon sent. The
selected source also shows the real languages found by probing the file.

## Playing on a television

A title can be sent from the web app, on a phone or a computer, to a television
that runs the [Android TV app](install-android-tv.md) or the
[Apple TV app](apple-tv.md) **signed in to the same account**. The television plays it through its own session; the phone becomes a
remote.

- **Play on TV** is in a title's details (**On TV**), in the menu of a library
  file and among the player's controls. It appears once the account has a
  television among its [signed-in devices](users.md#signed-in-devices). Sent
  from the player, the title goes on at the same place, in the same languages;
  the phone lets go of the source first, because some sources allow only one
  connection.
- The television has to have the app on the screen. One that is off, asleep or
  in another app is listed but cannot be chosen, and nothing waits for it: a
  film never starts by itself hours later.
- When something already plays there, the phone asks before replacing it.
- The source chosen on the phone is used when the television finds the same one.
  Otherwise the account's [source rules](downloads.md) choose, and when they
  choose none, the phone says **Choose a source on the TV**. A title without
  any source says so.
- The remote has the timeline, ten seconds back and forward, pause, next
  episode, audio, subtitles, another source and stop. A seek or a change the
  television is still preparing is shown on both screens. It stays while one episode follows
  another, and says when the television did not do what was asked. Closed, it
  leaves a bar at the bottom of the page until the play ends. Another phone on
  the account reaches it through **Play on TV → Remote**. The television's own
  remote keeps working.
- **Settings → This television → Play from the phone** on the television turns it off there.
- A child account can use it with a television open on its own account. It is not
  available in [restricted mode](users.md#restricted-mode).

The connection behind it is a long-lived `GET /api/live` (server-sent events).
A reverse proxy must pass the response on as it comes; the server asks for that
with `X-Accel-Buffering: no` and sends something every 20 seconds. If a
television stays unavailable only behind a proxy, turn response buffering off
for that path. Nothing about it is written to disk.

## Watching together

Up to eight devices signed in to this server can play the same title in step, on
one account or several: browsers, phones and televisions with the
[Android TV app](install-android-tv.md) or the [Apple TV app](apple-tv.md).

- **Watch together** is in a title's details, in the menu of a library file and
  among the player's controls, on the television too. It shows a code and a QR
  link, valid for ten minutes; whoever is invited opens the link, or types the
  code under **Join with a code** in the account menu. The camera of an iPhone or
  iPad opens the link in the browser, where **Open in the app** hands the code
  over to the [app](ios-app-spec.md); it then asks the server it is signed in to,
  whatever address it knows that server at.
- The invited person first sees who invites them, to what and how far it is, and
  can watch there or on a television of their account. Somebody without access
  to the title is refused and does not learn what it was.
- Every device plays its **own source**, chosen for its own account. Two devices
  mean two streams, possibly two conversions. When yours is more than five
  seconds longer or shorter than the host's, the player says so over the
  picture and offers another source; the scenes may then not match.
- The panel lists who is watching. Where your own account is there on more than
  one device, it names the device too; **Invite** brings the code back.
- Pause, seek, **Skip intro** and the next episode apply to everyone, and the
  others are told who did it. The host can choose **Only I control playback**;
  another person's pause then stops only their own device, and Play returns
  them to the others.
- Until somebody else joins, nothing is corrected: the film plays at its own pace
  and the party follows it, so whoever joins lands where it really is.
- When somebody's playback stalls, the others wait for them, at most 30 seconds.
  Who joins late, falls behind or picks another source catches up by themselves,
  and nobody waits for a source that failed to play.
- The speed is 1× and intros are not skipped automatically meanwhile. Both are
  back afterwards.
- Progress, history and trackers belong to each account separately. Of several
  devices of one account only one records.
- A child account can join what it may play itself, but not start a party. It is
  not available in [restricted mode](users.md#restricted-mode).

The devices usually stay within about a third of a second of each other, and
within a second and a half on a television that passes surround sound through to
an amplifier. An Apple TV with speakers over the air, such as a HomePod, keeps
its speed too and may stay up to three seconds behind. In one room two
loudspeakers that far apart are heard as an echo.
A party lives in the server's memory and ends with a restart of the server;
every device then plays on by itself.

## Remote playback

The app for iPhone and iPad can [send a film to a television over AirPlay](airplay-spec.md), once it is
turned on in **Settings → Playback**. Apple's own player takes the film for that time.

The web player itself has AirPlay switched off everywhere, following playback and seek
regressions.
