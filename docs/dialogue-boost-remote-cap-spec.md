# Dialogue boost, loudness levelling and a quality limit away from home

Status: specification, not implemented. The owner approved both features on
2026-12-19, each as a setting. This document replaces the sketch under
[Player extras](roadmap.md#player-extras).

The two features share a document because each one decides where its work
runs: in the viewer's browser or in the NAS's FFmpeg. They do not depend on
each other and ship as separate slices.

## Part A: dialogue boost and loudness levelling on the web and desktop

### What exists

- Android TV has **night audio**, a single switch kept per device (split into
  the two switches below in 0.8.31). It runs in
  the TV's own player (`NightAudioProcessor.kt`), so direct play stays direct
  play. It does three things:
  - lifts the centre channel of 5.1 and 7.1 by 4 dB, and the mid (`(L+R)/2`)
    of stereo by 3 dB;
  - lowers the LFE channel by 6 dB;
  - compresses: −28 dB threshold, 4:1 ratio, 9 dB makeup, 10 ms attack and
    250 ms release, with a soft limiter above 0.9.

  It cannot touch a bitstream passed through to an amplifier, and its row says
  so. See [playback.md](playback.md#speed-subtitle-appearance-and-sound).
- The web player (`web/src/Player.tsx`) plays from a single `<video>`. With
  hls.js it uses Media Source Extensions. Where the browser plays HLS itself
  (Safari on iPhone and iPad, the `canPlayType("application/vnd.apple.mpegurl")`
  branches), it uses `video.src`. Every source is same-origin, because every
  byte comes through the NAS. Speed and volume are kept per device in
  `localStorage` (`player-speed.ts`, `player-volume.ts`).
- When the server converts audio, the result is stereo AAC
  (`-c:a aac -ac 2 -b:a 160k`). A copied stream keeps its channels.

### Decision: process the sound in the browser, not on the server

The roadmap sketch asked for an FFmpeg audio filter. This specification drops
it. A filter in FFmpeg would turn every direct play into a conversion and every
audio copy into a stereo AAC transcode. The NAS would pay in CPU and in the
seek complexity of a conversion, and the copied 5.1 would be lost. The web
player therefore processes the sound on the viewer's device, with the Web
Audio API. No server route changes.

The web cannot copy the TV's processor exactly:

- The TV's compressor shares one envelope across all channels and smooths its
  gain over 5 ms; its limiter is a tanh curve. Reproducing that needs a custom
  sample processor (`AudioWorklet`).
- An `AudioWorklet` exists only in a secure context. Most installs open the NAS
  over plain HTTP on a private address, where the web code already works
  around other secure-context APIs (`clipboard.ts`, `playback-wake-lock.ts`,
  `desktop/src/origin.ts`).

So the web uses **only the built-in nodes** (`GainNode`, `ChannelSplitterNode`,
`ChannelMergerNode`, `DynamicsCompressorNode`), which work over plain HTTP. It
aims at the TV's effect with documented web values, not at sample-equal
output. TV equivalence is not a requirement.

### Behaviour

- **Two switches**, off by default and independent:
  - **Boost dialogue** shifts the balance towards the centre (or the mid of
    stereo) and lowers the bass channel.
  - **Even out loudness** compresses loud scenes towards quiet ones.

  Night audio on the TV was one switch when this was written. Since 0.8.31 it is
  the same two; see [playback.md](playback.md#speed-subtitle-appearance-and-sound).
- **Where:** the player settings get an **Audio** group of their own. It is
  shown whether or not the audio-track picker is (`Player.tsx` draws that
  picker only when there is more than one track).
- **Kept per device** in `localStorage`, as speed and volume are; the owner
  chose per device on 2026-12-19.
- A change applies at once, with no restart and no jump. The processing is the
  same in direct, remux and transcode mode.

### Where the feature is offered

The switches are **enabled** when both of these hold, and the stream is
eligible under *Output and channels*:

1. `AudioContext` exists.
2. `Hls.isSupported()` is true, so every HLS stream this player will ever play
   goes through hls.js and Media Source Extensions.

No context needs to exist for the switches to be enabled. A running context is
a condition of **connecting** the element, not of offering the switches (see
*Activation*). The two checks run before any element is connected, and the
answer holds for the page's lifetime. The two native-HLS branches in `attach`
(`video.src = url` after `canPlayType("application/vnd.apple.mpegurl")`) are
the risk: once an element is connected to Web Audio, it is heard only through
the graph, and a native-HLS stream there may be silent. Neither branch runs on
a page where `Hls.isSupported()` is true: `hls-loader.ts` keeps a module once
it has loaded, and both branches are the `else` of that support check. A unit
test pins this, so a later fallback cannot add a native branch unnoticed.

Where the feature is not offered, the two rows are disabled and give the
reason: this browser cannot adjust the sound of this player. iPhone and iPad
Safari without Managed Media Source are expected to land here. The owner
checks on a real iPhone which case applies.

### Activation and the autoplay policy

The trap is a connected element in a context that is not running: it plays in
silence. So **the element is connected only while the context is `running`**,
and **only once a switch is on**. A viewer who never turns a switch on never
has the element connected, and hears exactly what plays today.

- The context is created and `resume()`d synchronously inside a user gesture:
  - the click on a switch;
  - otherwise, with a switch stored on, the click that opens or plays a
    title.
- When the context is running, the element is connected and the graph is
  applied.
- With a switch stored on but the context not running (a pending or refused
  `resume()`, such as a title that started by itself), the element stays
  unconnected. It plays with its own sound, unprocessed. The player shows a
  small notice, *Sound adjustments are waiting for a tap*, with a button that
  resumes the context and connects.
- After connection, the context can leave `running` (an interruption, a
  suspended tab). The player listens to `statechange` and resumes on `play()`
  and on visibility. A resume still pending after 1 s while the video plays
  shows the same notice. Silence without a way out is a defect.

Tests use a fake context and cover:

- first use: both preferences off and no context yet; the switches are enabled,
  and the first click creates, resumes and connects;
- a stored-on preference with no gesture;
- a resume that stays pending;
- a resume that is refused;
- an interruption after connection;
- the notice's button.

### Lifetime

- `createMediaElementSource` can be called once per element. The graph lives as
  long as its `<video>`. With both switches off it is an exact pass-through, as
  set out under *Output and channels*.
- The player's whole tree is removed when it closes
  (`if (!open) return null`), and the context is then `close()`d. Opening and
  closing the player repeatedly must not leak contexts. Browsers limit how
  many can be open.
- A source change on the same element (a quality or track change, the next
  episode, an hls.js recovery) re-plans the graph from the new descriptor. The
  compressor's state is reset by rebuilding the nodes after the source node.

### Output and channels

The server's channel count is a **hint**, not the decoded layout.
`PlaybackDescriptor.playing.audioChannels` is the encoded stream's count: 2
for converted audio, and the probe's count for a copy. Web Audio defines
speaker mixing only for 1, 2, 4 and 6 channels. Any other count mixes
*discretely*, and channels beyond the output's are dropped. The rules:

- **The processing works on stereo only.** The first node after the source is
  a `GainNode` with `channelCount = 2`, `channelCountMode = "explicit"` and
  `channelInterpretation = "speakers"`. The browser then performs Web Audio's
  defined downmix of a 1, 2, 4 or 6-channel decoded output, centre included.
  No processing step relies on a channel order of its own.
- **Where processing is not offered for a stream:** a hint of more than 6
  channels, an unknown count on a copied stream, or a count of 3 or 5.
  - **Direct play with several audio tracks:** the browser may pick a track
    other than the first, for example a surround default. So the stream is
    eligible only if **every** audio track in the probe has a known count of
    1, 2, 4 or 6.
  - A remux or transcode maps exactly one track, so the hint is that track's. The
  rows are disabled for that title, with the reason: this sound has more
  channels than the adjustment can mix.
  - Such a stream must never play through a connected element, because the
    graph would drop its channels. *Keeping a connected element within six
    channels* explains how the server prevents it. An element is first
    captured only while no transition (seek, track change, recovery) is on its
    way, so an answer sent without the cap reaches an uncaptured element and
    plays natively. Only an element captured earlier can still meet one (its
    request was sent in the moment between a switch going on and its first
    capture being held); it hears it through the plain pass-through until the
    viewer converts it or the next restart, which carries the cap.
  - A transcoded stream (2 channels) is always eligible.
- **Pass-through, both switches off on a connected element** (the viewer
  turned the switches off again):
  - The source connects straight to the destination.
  - The destination's `channelCount` is the **largest** count among the
    stream's eligible tracks: every audio track for a direct file, the single
    mapped one for a remux or transcode. It is then lowered to the largest
    speaker layout of 1, 2, 4 or 6 that fits within
    `destination.maxChannelCount`, so a device reporting 3 or 5 channels gets
    2 or 4 and the defined speaker downmix, never a discrete mix that drops
    channels.
  - Whichever track the browser picks is then either kept or upmixed by Web
    Audio's speaker rules (stereo to L and R, mono to C, quad to L, R, SL and
    SR), and never folded down on a device that has the channels. A
    stereo-first, 5.1-default file on a 5.1 device keeps 5.1.
  - When the device has fewer channels, the browser's defined speaker downmix
    applies, as it would inside the element.
- **Boost dialogue**, on the stereo signal: a mid/side matrix of gain nodes,
  with mid × 1.0 and side × 0.5 (−6 dB). The centre of a 5.1 source sits in
  mid after the downmix, so it is lifted relative to the sides. No makeup gain.
- **Even out loudness:** a `DynamicsCompressorNode` with threshold −28 dB,
  ratio 4, knee 6 dB, attack 0.010 s and release 0.25 s. The node's own
  automatic makeup is the only makeup.
- **Bounded output**, whenever either switch is on, as the last two nodes:
  1. a `DynamicsCompressorNode` with threshold −3 dB, ratio 20, knee 0,
     attack 0.001 s and release 0.1 s, to keep peaks out of the shaper;
  2. a `WaveShaperNode` with `oversample = "none"`, whose 4096-point curve is
     the TV's `limit` function sampled over [−1, 1]: the identity up to 0.9,
     then its tanh knee. The curve's ends are ±`limit(1)`, about ±0.976.

  A wave shaper without oversampling maps every sample through its curve, and
  clamps any input beyond ±1 to the curve's ends. No resampling filter follows
  it that could overshoot. So **no output sample can exceed `limit(1)`**,
  whatever the input or the downmix produced: this is the hard bound the
  compressor alone could not give.
- **Proof** (a Playwright test in Chromium): the real graph builder is rendered
  in an `OfflineAudioContext` from synthetic buffers.
  - With either switch on, and for inputs of 1, 2, 4 and 6 channels (each
    full-scale correlated, with transients), no output sample exceeds
    `limit(1)`.
  - A centre-only 5.1 tone is louder relative to a left-only tone with Boost
    dialogue on than off.
  - **Pass-through, both off:**
    - with a destination of the input's own count (2 into 2, 6 into 6), the
      output equals the input within 1e-6;
    - a stereo input into a 6-channel destination arrives on L and R
      unchanged, with the other channels silent;
    - with a smaller destination (6 into 2), the output matches Web Audio's
      published 5.1-to-stereo matrix within 1e-6. No peak bound is promised
      there, as there is none without the graph.

### Keeping a connected element within six channels

The element is never replaced. Instead, a connected element is only ever given
streams of at most six channels, and the server makes sure of that:

- **A new capability**, `maxAudioChannels` (an integer from 1 to 8), joins
  `ClientCapabilities`. The web sends `6` whenever a sound switch is on or the
  element has ever been connected, and leaves it out otherwise. A
  `MediaElementAudioSourceNode` holds the element for the rest of its life, so
  turning both switches off again keeps the capability: dropping it would let a
  7.1 stream reach a graph that can no longer pass it. Android TV never
  sends it, so nothing changes there.
- **With it set**, the server's plan:
  - copies an audio track only when its channel count is known, no higher
    than the maximum, and one of the speaker layouts Web Audio mixes by its
    rules (1, 2, 4 or 6), so a 3- or 5-channel track is converted rather than
    mixed as discrete channels;
  - otherwise converts that track as it converts any audio today (stereo AAC);
  - refuses direct play when any audio track of the file has an unknown count,
    more channels than the maximum, or a count outside those layouts. The browser may pick any of them.
- **`/track`, `/seek` and `/escalate` accept `maxAudioChannels`** too, and
  store it on the session before re-planning, rolled back if the restart
  fails. The web sends it on each of them while a switch is on or the element
  is captured, so every re-plan carries the cap as it stood when the request
  left, whatever became of an earlier one.
- **A switch turned on mid-title** is told to the server at once with a
  `/track` that carries only the cap. When the playing output already meets
  it, the server only notes it, with no restart, and the web attaches nothing
  from the answer. A looser cap, or `null`, never changes a conversion that
  keeps running: its own cap stays until the next restart re-plans it, so the
  descriptor still describes what plays.
- **An answer that breaks the cap** -- one to a request sent before a switch
  went on: a start, a track change, a seek or a recovered start -- is attached
  exactly as on main, and the player converts nothing on its own account: a
  conversion the viewer did not start would change the server's stream behind
  every transition the viewer did start. The stream plays through the plain
  pass-through, the switches show the channel reason, and the sound panel
  offers **Convert the sound to adjust it**, an ordinary track change carrying
  the cap. The next restart (a seek that restarts, a track or quality change, a
  recovery) carries the cap anyway.
- **The channel note.** A switch turned on, or an element captured, while the
  server was not told of the cap sends a `/track` with only the cap and
  `note: true`. The server takes the cap only when the stream playing meets
  it, and never restarts for a note; one it breaks is not taken. The answer is
  not attached. A subtitle change never carries the cap, so the server never
  restarts the conversion for one, and a late subtitle answer naming another
  stream than the one attached keeps that stream's descriptor. A seek that
  keeps the playing generation because the new position could not be opened
  keeps the cap that generation was planned under.
- **A captured element is never silent.** Should a stream the graph cannot
  take reach it anyway, the hook connects the plain pass-through (the
  switches' processing off) until the next answer fits.
- **A stream already playing above six channels** when a switch is first
  turned on (switches off at the start, a 7.1 direct file) is not connected.
  The rows are disabled for that title with the channel reason. The next start
  carries the capability.
- **Tests:**
  - server: a 7.1 track under the capability is converted; a 5.1 one is
    copied; an unknown count is converted; direct play is refused for a file
    with a 7.1 second track; `/track` takes the capability; and with no
    capability, nothing changes;
  - web: the capability is sent exactly when a switch is on or the element is
    connected, on start, on recovery and on `/track`.
- A real media element test plays a file with a single 5.1 track whose six
  channels each carry a distinct tone. Through a connected element with both
  switches off, it checks each tone on its own channel for a 6-channel
  destination, and the speaker downmix for 4 and 2 channels. The selection
  rule (the largest supported layout among the tracks, capped by the maximum)
  is a unit test of the pure function for maximums of 2, 3, 5, 6 and 8. No
  test relies on which track a browser chooses in a mixed file.

### Volume

The element's own `volume` and `muted` remain the only volume control, as
today. Volume, mute, the stored device volume, the keyboard and media keys all
keep writing them. The Web Audio specification has a media element source
honour them, so nothing is mirrored into a gain node and nothing is
attenuated twice. Volume therefore acts before the compressor: at low volume,
levelling compresses less. That is accepted and stated in the row's help.

An offline graph cannot prove this, because it has no media element. A
**real-time Playwright test in Chromium** proves it instead:

- a real `<video>` plays a short generated audio fixture (a 1 kHz stereo tone)
  through the real graph;
- an `AnalyserNode` measures the output level at volume 1, 0.5 and 0, muted
  and unmuted, with each switch combination.

The test launches Chromium with autoplay allowed. The implementer runs the
same check once in the packaged desktop app (Electron) and reports it. The
owner checks Firefox and Safari by ear. An engine that does not honour the
element volume is reported before any fix is chosen.

### Out of scope

- Server-side filters.
- The TV.
- The Samsung TV addon.
- A level slider.
- Per-title memory.

### Tests

- Unit tests of the pure graph plan (which nodes and gains for each layout and
  switch combination).
- The Playwright `OfflineAudioContext` test and the real-time volume test above.
- Player tests:
  - the offer check runs before connection;
  - exactly one source node per element;
  - pass-through when both are off;
  - re-planning on a new descriptor;
  - `close()` on unmount;
  - every activation case listed above;
  - the rows' placement with a single audio track;
  - a stream with more than 6 channels, or an unknown count on a copy, is
    never connected, and the rows show the channel reason.
- All ten web catalogues.

## Part B: a quality limit away from home

### What it is, and what it is not

A **resolution limit with a best-effort bitrate target**, chosen to spare a
slow upstream or a mobile connection. It is a convenience of the normal
playback plan, not an access control. A client that fetches original bytes
by another route is not stopped, by design. That covers:

- a download to the device;
- an AirPlay grant;
- the Samsung TV addon;
- an external player given a media link.

### What exists

- **Quality:** `PlaybackOptions.quality`, one of 1080, 720 or 480, with
  `QUALITY_BITRATE` of 6 Mb/s, 3 Mb/s and 1.5 Mb/s.
  - `fitsQuality` checks the height and the probe's whole-file average bitrate
    against ¾ of the tier.
  - `plan` copies the video when it fits and the codec is H.264 or HEVC the
    client takes, and transcodes otherwise.
  - `directAllowed` refuses direct play whenever any quality is set.
  - The encoder honours the bitrate except on VAAPI without bitrate control,
    which falls back to `-qp`. VideoToolbox and Media Foundation receive the
    bitrate whenever a quality is set. Audio (160 kb/s) and container
    overhead add to the video target.
- **Starts and restarts:**
  - Every normal playback starts with `POST /api/playback`
    (`server/src/routes/playback.ts`): addon, library and Jellyfin, Emby or
    Plex sources, from the web and from Android TV.
  - `/track` changes tracks or the quality.
  - `/seek` and internal restarts keep the session.
  - `/escalate` does not lower the quality. It turns a stalled direct stream
    into a conversion, or sets `copyRejected` and restarts.
  - The lower-quality offer after stalls is the web player calling `/track`.
- **Server restarts:** `playback-handover.ts` keeps listed sources and subtitle
  resources across a server restart, not playback sessions. A player whose
  session is gone starts a new one with `POST /api/playback`.
- **Client address:**
  - `clientAddress(req)` honours `TRUST_PROXY` and `TRUST_PROXY_HEADER`.
    Without a trusted proxy, the socket peer is the answer, whatever it is.
  - `isPrivateAddress` covers loopback, RFC 1918, link-local and ULA.
  - The device list shows `home: true | false | null`, where null means the
    address is unknown. The account and administrators also see the address.

### Home or away

- **The verdict is taken at each `POST /api/playback`** and fixed for that
  session. A new start (the next title, recovery after a lost session, an
  Android TV retry, a server restart) takes a fresh verdict. `/track`,
  `/seek`, `/escalate` and internal restarts keep the session's verdict.
  - **Home:** a resolved address that is private by `isPrivateAddress`, or
    that lies in a range the administrator adds under **Settings → Server →
    Home network**.
  - **Away:** every other resolved address, and an unresolved one.
- **Shared with the device list.** One shared classifier serves both, so the
  device list shows the same verdict. The list keeps `null` (unknown) for an
  unresolved or unrecorded address, as today; only enforcement counts unknown
  as away. Both use the same ranges. The list shows the latest observation,
  while a playing session keeps the verdict it started with, and the help text
  says so.
- **Deployment, written into `docs/configuration.md` with the setting:**
  - **NAS port publishing that keeps the source address** (iptables DNAT,
    Docker's default for IPv4): works as it is.
  - **Docker Desktop on macOS or Windows, and Docker's userland proxy:** every
    client arrives from the gateway's private address and counts as home, so
    the limit never applies. Trusting that gateway as a proxy is wrong (it
    sends no forwarded header) and is prohibited in the docs.
  - **A reverse proxy or tunnel on a private address without `TRUST_PROXY`:**
    everyone counts as home. With `TRUST_PROXY` set to that proxy, the real
    client address is used.
  - **A proxy on a public address without `TRUST_PROXY`:** everyone counts as
    away.
  - **VPN:** a VPN that gives clients RFC 1918 addresses counts as home on its
    own. A CGNAT-range VPN (`100.64.0.0/10`) is away until its narrowest range
    is added. Add the VPN's own subnet, not the whole `100.64.0.0/10`, when it
    is known.
  - **IPv6 at home:** home devices that reach the NAS from global IPv6
    addresses count as away until the home prefix is added. A residential
    prefix can change, and the help text says that the range then needs
    updating.
  - **Check it:** open **Settings → Devices** on a phone on mobile data. The
    phone must show as away, and a computer at home as home.

### The setting

- **Values:**
  - inherit (*Use the server default*), stored as the key being absent;
  - `"none"`, an explicit No limit;
  - `1080`, `720` or `480`.

  In both PATCH routes, `null` means inherit and deletes the stored key, and
  an absent key leaves the value alone, as for every other setting.
- **Server default:** an instance setting, beside the home-network ranges.
  Absent means No limit, so nothing changes for an install that never touches
  it. The ranges are validated with the `TRUST_PROXY` range parser, and
  blanket ranges are refused as they are there.
- **Per account:** a personal preference, `remoteQuality`, added to
  `PERSONAL_SETTINGS` in `users.ts` so `splitSettings` treats it as personal
  and the backup carries it like the other personal settings.
  - `splitSettings` in `routes/settings.ts` enumerates personal fields on its
    own, and `backup.ts` `parseSettings` enumerates accepted fields. Both gain
    the three new settings: the personal `remoteQuality`, and the instance
    default and home ranges.
  - **Restore:** a backup that carries an account's preferences sets
    `remoteQuality` from it. If that account's preferences in the backup lack
    the key (an older backup, or an inherited value), the restore deletes any
    existing override, so the account inherits. The import does not leave an
    old override behind.
  - An adult writes its own through `PATCH /api/settings`.
  - An administrator sets another account's value through `PATCH
    /api/users/:id`. That route writes the target's
    `state.userData[id].prefs` inside the same write that rechecks the actor
    is an administrator, and `GET /api/users` shows the value.
  - A child has no setting of its own and gets the value an administrator set.
  - Both write paths validate the value.
- **No write on a read path.** The value is read with `prefsOf(req)` at
  playback start.
- An adult may set any value, above the server default too; the owner decided
  so on 2026-12-19.

### Effect on a session

- The session keeps three values instead of one:
  - `requestedQuality`: the viewer's choice, `null` for Original or Automatic;
  - `limit`: fixed at start, `null` at home or with no limit;
  - `quality`: the effective value, the lower of the two.

  Every place that reads `session.quality` today reads the effective value:
  - the FFmpeg arguments;
  - `fitsQuality`;
  - `plan`;
  - the resolution facts;
  - the logs.

  `/track` sets `requestedQuality` and recomputes the effective value. A
  failed `/track` rolls back all three, as `before` does today. A viewer can
  always go lower, but never above the limit.
- **Direct play.** In `directAllowed`, the first refusal changes from
  "any quality is set" to two checks:
  - refuse if `requestedQuality !== null` (an explicit choice, as today);
  - refuse if `limit !== null` and not `fitsQuality(info, limit)`;
  - refuse if `limit !== null` and the file has **more than one playable video
    stream** (cover art excluded). The probe checks only the first, and a
    player may pick another. The probe gains a count of playable video streams
    if it lacks one.

  Every later check stays as it is:
  - `copyRejected`;
  - the split MP4 layout;
  - `checkLayout`;
  - the native capability path;
  - the browser's default-audio rule;
  - `directPlay`.

  So a limited viewer on Original keeps direct play exactly when the file fits
  the limit and would have played directly anyway. An explicit 720p under a
  720p limit behaves as an explicit 720p does today.
- **Encoder availability** has three states, read after `capabilitiesReady`
  and before the session's plan is committed:
  - **confirmed:** any one encoder works. That is hardware acceleration found
    by its own probe (VAAPI, NVENC, VideoToolbox or hardware Media
    Foundation), the Media Foundation software encoder, or libx264 named in a
    successful `ffmpeg -version`. An encoder confirmed independently wins over
    an unresolved libx264 check, so a working GPU confirms even while the
    version retry is still pending.
  - **pending:** nothing is confirmed yet, but discovery is still under way
    (the first probe, or a scheduled version retry).
  - **none:** nothing is confirmed, and discovery has ended. That covers a
    version probe that ended in failure, including a background retry ending
    in `ENOENT`, with no hardware or Media Foundation encoder found.

  The limit applies only when the state is **confirmed**. When it is pending
  or none, the limit is not applied to that session: `limit` is not set,
  direct play stays possible, and the log names the state. A later
  confirmation applies to later sessions. `softwareEncoder`'s optimistic
  initial `true` never counts as a confirmation.
  - **Runtime failure of a capped conversion:** the existing failure path
    handles it. There is no retry above the limit.
- **The settings warning** appears only on the administrator's server-default
  row. It comes from two new fields in the server settings view, read
  synchronously from the manager's current state:
  - `conversion: "hardware" | "software" | "none" | "pending"`, from the three
    states above:
    - *confirmed* is `"hardware"` when a hardware encoder works, and
      `"software"` otherwise (libx264 or software Media Foundation);
    - *pending* is `"pending"`;
    - *none* is `"none"`.
  - `bitrateControl: boolean`, derived from the argument path a capped session
    would take. It is false only for VAAPI without bitrate control, where
    `-qp` replaces the target. libx264, NVENC, VideoToolbox and Media
    Foundation all receive a bitrate whenever a quality is set.

  The texts:
  - `"pending"`: still checking the server's converter, shown again on the
    next load;
  - `"software"`: the limit may stall;
  - `"none"`: the limit cannot apply;
  - no bitrate control: the limit caps the resolution only.

  No other diagnostics are exposed.
- **What the player is told.** The descriptor keeps `quality` as the viewer's
  `requestedQuality`, so the current web and TV menus keep their meaning, and
  gains `limit?: 1080 | 720 | 480`, present only when a limit applies.
  - **Web and desktop:** *Original* reads *Automatic (up to 720p away from
    home)*, and the options above the limit are disabled with that reason.
  - Every fresh start and handoff (lost-session recovery,
    `capturePlaybackHandoff`, the TV's retries) sends the viewer's
    `requestedQuality`, never the effective value. So *Automatic* stays
    automatic, and a return home lifts the limit at the next start.
  - The stall offer (`lowerQuality`) works from the effective value, which the
    client computes from the descriptor as the lower of `quality` and `limit`
    when both are set, the one that is set when only one is, and `null` when
    neither is. `null` keeps today's meaning, Original, so an uncapped viewer
    still gets the 720p offer.
  - **Android TV:** the Quality panel shows the same on its quality row. A TV
    that ignores the field keeps working, because the server enforces the
    limit.
- **Privacy.** New playback descriptors and the new log fields carry no
  address, only `limit` and `away`. The device list keeps showing addresses to
  the account and administrators, as today. A `limit` in a descriptor does
  reveal the away verdict to that player, which is intended.

### Every way playback starts (exhaustive)

The implementer greps for every caller of `PlaybackManager.start`, `track`,
`seek`, `escalate` and `restart`, and every client call of `startPlayback`,
`setTrack`, `seekPlayback` and `escalatePlayback`, on the web and the TV. The
report lists each one as *applies the limit* or *needs nothing, because …*.
Media byte routes (`GET /api/media/:resourceId`, signed children, AirPlay
grants, the Samsung TV addon) are listed as exempt by design.

### Tests

- **Classifier:**
  - private, loopback, link-local and ULA addresses;
  - an added range;
  - a CGNAT address with and without its range;
  - an unresolved address (away, while the device list shows `null`);
  - IPv4-mapped IPv6.
- **Session:**
  - away with a 720p limit transcodes a 1080p file;
  - a directly playable 720p file at 2 Mb/s (MP4, H.264, AAC, default audio)
    stays direct play;
  - unknown height or bitrate is not direct play;
  - a fitting first video stream with an oversized second one is not direct
    play under a limit;
  - a `copyRejected` session is not direct play;
  - an unpatchable split MP4 is not direct play for a browser, while a
    fitting, patchable one stays direct under Automatic with a limit;
  - at home nothing changes;
  - an explicit 480p wins over a 720p limit;
  - an explicit 1080p under a 720p limit plays at 720p;
  - a failed `/track` rolls back;
  - both `/escalate` branches keep the effective value;
  - `/seek` keeps the effective value;
  - a new start takes a fresh verdict;
  - each encoder-state combination:
    - a GPU confirmed while the version retry is pending applies the limit;
    - pending alone does not;
    - a retry ending in `ENOENT` with no GPU is `none`;
    - libx264 confirmed applies the limit;
  - recovery and handoff resend `requestedQuality`, at home and away;
  - the client's stall offer for uncapped Original (720p), capped Automatic
    (the step below the limit) and an explicit lower choice;
  - the descriptor's `quality` and `limit`.
- **Settings and roles:**
  - inherit, `"none"` and a tier;
  - `PERSONAL_SETTINGS` membership;
  - the backup round trip;
  - an adult sets its own value but not another account's;
  - a child cannot set one;
  - an administrator sets another account's value, with the recheck inside the
    write;
  - invalid values are refused on both paths;
  - `null` returns to inherit on both PATCH routes;
  - a restore from an older backup clears an existing override.
- **Android TV:**
  - a descriptor DTO test;
  - a controller test that the effective quality and the limit reach the
    panel;
  - a Compose test of the panel text;
  - a real capped HLS playback on the emulator through the media proxy.
- **Strings:** all ten web catalogues and `strings.keys` for the TV.

## Slices

1. **A1:** the web audio graph, the activation rules, both switches and the
   tests. The owner checks the sound by ear in Chrome or the desktop app,
   Firefox and Safari, and on an iPhone.
2. **B1:** the home-network classifier, its ranges setting, the device list
   sharing it, and the deployment documentation.
3. **B2:** the limit: the setting on both write paths, the three session
   values, the direct-play rule, the descriptor and the web display.
4. **B3:** the limit on Android TV, checked on the emulator.

## Owner decisions (2026-12-19)

1. Dialogue boost and levelling are kept per device.
2. An adult may set its own limit above the server default.
3. The TV's night audio is to be split into the same two switches later, as
   a separate task after A1.
