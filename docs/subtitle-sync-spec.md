# Automatic subtitle sync

Status: design, revised after two reviews (Astra 6.3, 2026-12-20), ready for
implementation. Asked for by the owner on 2026-12-19
("subtitle sync … as a setting"). Roadmap row: *Subtitle sync and ASS/SSA*.
This document covers only the sync; styled ASS/SSA rendering is a separate
task.

## Outcome

An addon subtitle, or a subtitle file beside a library film, is often shifted
against the audio of the release that plays. The usual causes are a different
cut, a different frame rate or a different intro. Today the viewer fixes this
by hand for every title: with *Subtitle timing* on the web, or with the delay
row on Android TV, which allow ±30 s in steps.

With **Automatic subtitle timing** on, choosing such a subtitle for a film
from the viewer's own library asks the server to measure the shift once.

- **When the measurement is sure,** the player shows the subtitle already
  corrected. One line beside the timing control says so, and the viewer can
  undo the correction.
- **When it is not sure,** nothing changes. The line says "Could not be timed
  automatically".

- **Version 1 measures only library files.** The server reads them from its
  own disk.
  - **Addon sources** (debrid and other HTTP sources) answer "unsupported".
    Reading windows of a remote file competes with the playback that reads the
    same file. The player's own previews avoid remote sources for the same
    reason (`PlaybackManager.preview`).
  - **Media-server sources** are never measured. Some servers count connections
    or bytes, and their own subtitles belong to their own files.
  - A remote step can follow once the local one has proven itself.
- **Off by default**, per account, in Settings → Playback and subtitles, like
  the other playback extras. Child accounts have read-only settings, so an
  administrator turns it on for a child through the user editor. This works
  the same way as `remoteQuality` in `routes/users.ts`.
- **Never touches:**
  - the sidecar subtitles cut from the playing file itself, which are in step
    by construction;
  - a media server's subtitles;
  - downloads.
- **Manual timing stays the viewer's own control.** It is unchanged and works
  on top of the automatic correction.

## What is measured

The alignment compares *when somebody speaks* in the audio with *when a line
of dialogue is on screen*. It then finds the transform that makes the two
agree. Established open-source aligners use the same principle. The design
below keeps every step checkable on synthetic data and refuses rather than
guesses.

### Cues

The subtitle is read exactly as `/api/subtitle/:id` serves it: decoded with
the same `lang` the client sends, converted to WebVTT, with no offset, delay or
stretch. Only cues whose timing line the serving code moves are read, so a cue
it would leave in place never decides how far the others move. The text is then cleaned:

- **Dropped cues:**
  - cues whose text, once tags are stripped, is only sound description:
    `[…]`, `(…)`, `*…*` or text in full capitals inside brackets;
  - cues that are only music marks (`♪`, `♫`, `#`) or song lyrics wrapped in
    them;
  - cues with no letters;
  - cues longer than 8 s.
- **Speaker labels** (`NAME:`) are stripped before these checks.
- **Overlapping cues** are merged into one interval.
- A cue becomes "dialogue on screen" frames at 10 ms resolution.

**Forced and sparse tracks are refused.** At the winning transform, the kept
cues must cover at least 8 % of the time of the supporting windows. They must
also cover at least 4 % in each of at least two of those windows. Otherwise
the answer is `unsure`. Forced subtitles (signs, occasional foreign lines) and
near-silent films fall here.

A subtitle that its listing or its file name marks as forced is refused
outright as `unsupported`. Examples are an addon entry whose label contains
"forced" and a library file named `*.forced.*`.

### Speech

FFmpeg decodes `W` windows of the playing file's audio, each `L` seconds long.

- **Track:** the audio track the conversion actually maps. That is
  `variant.audio` for a variant source, not the session's logical track index.
  The implementation reuses the conversion's own mapping function.
- **Format:** mono, 16 kHz, signed 16-bit PCM, piped to the server. Nothing is
  written to disk.

The server marks speech by loudness, on 32 ms frames (512 samples) with a
10 ms hop, each centred on its own time. A frame counts as speech when its
energy reaches both of these:

- **the noise floor plus 9 dB,** the floor being the window's 10th-percentile
  frame energy;
- **the window's median frame energy.** Under a score that never stops, the
  floor is the music and nearly everything clears it; the median keeps the
  count to the louder half, where voices sit over the music.

A 150 ms minimum run and a 200 ms hangover, split evenly before and after the
run, turn the frames into speech segments. A window where more than 70 % of
frames count as speech is discarded as noise-dominated, and one where fewer
than 5 % do is discarded as too quiet: its correlation curve is flat, and a
flat curve would vouch for the first shift searched. Steady sound (a held
chord, constant noise) and silence never clear the floor.

**Why loudness alone.** The first design added spectral tests: at least 55 % of
the energy in 300–3400 Hz, and a spectral flatness between two bounds. On real
titles from the test library they missed dialogue under music in every window.
The measurement found no answer for any of them, while plain loudness found the
true shift. The defence against loud non-speech is the length of the windows
and their agreement, not the detector.

### Windows

- **Placement:** 4 windows of 5 minutes each, spread evenly over 8–88 % of
  the duration, away from the opening and the credits. Windows of 45 s were
  tried first: in real titles a single window of that length peaked at a random
  shift about as often as at the true one.
- **Shorter titles:** when four windows of 5 minutes do not fit, the windows
  shrink to tile the usable part without overlap. A film shorter than
  12 minutes uses its middle 80 %. Below 4 minutes of usable audio the answer
  is `unsure`.
- **Unknown duration:** the answer is `unsupported`.

### Search

0. **Candidate stretch first.** The whole search runs once for each candidate
   stretch `s` in {1, 25/23.976, 23.976/25, 25/24, 24/25}. Each cue time is
   first mapped to `t·s`, then the residual shift is searched. A frame-rate
   mismatch accumulates minutes of drift over a feature film, more than four
   minutes at 25/23.976 by minute 106, so a slope fitted to raw shifts would
   never reach it. After the stretch, what remains is a constant shift.
1. **Score.** For each window and shift `d` from −90 s to +90 s, the score is
   the *normalised, mean-centred correlation* between the window's speech
   frames and the stretched cue frames shifted by `d`. Silence that matches
   silence earns nothing, and a window full of speech cannot win by volume
   alone.
2. **Averaged over the windows.** The windows' score curves are averaged
   shift by shift. The true shift is present in every window and adds up;
   each window's chance peaks lie elsewhere and do not.
3. **Peak.** The averaged curve's best shift must stand clear of its
   second-best shift more than 1.5 s away by at least 0.03 in correlation.
   The search steps 100 ms, then 10 ms within ±0.5 s of the best coarse shift,
   on the averaged fine correlation. The result is the shift `a`.
4. **Support.** A window *supports* `a` when its own best shift lies within
   0.5 s of it. At least two windows, and at least half of the usable ones,
   must support it.
5. **Contradiction.** A window whose own best shift lies elsewhere and beats
   its score at `a` by at least 0.1 *contradicts* the answer, and the stretch
   gives no answer. That is a section cut differently: one shift would put the
   subtitles wrong there. A window whose peak is only weak and elsewhere is
   noise, and does not count against the answer.
6. **Choosing.** Among the stretches that answer and pass coverage, the unit
   stretch wins unless another one has an averaged peak at least 0.02 higher.
   None means `unsure`.
7. **Result.**
   - **In step:** `|a| < 0.15 s` with `s = 1` gives `inStep`.
   - **Shifted:** otherwise the answer is `shifted` with shift `a` and stretch
     `s`. The served cue time is `t' = t·s + a`, so a later subtitle has a
     positive `a`, the same sign as `delay`.

**Measured on real titles** from the local test library, all with text
subtitles from their own files: a feature film, a children's episode and a
comedy episode. Each subtitle was damaged by a known transform (±2.5 s, −4 s,
+30 s, 25/23.976 with +1 s, 23.976/25), and the answer undid it within 0.08 s.
The comedy episode's own subtitles came out 0.65 s late in every case, a
property of that file. Another title's subtitles always gave `unsure`, and so
did an episode whose separate subtitle file belongs to another release.

**Cost:**
- **Decoding:** 20 minutes of audio. On one core of a desktop machine this
  took 4–6 s (AAC stereo, E-AC-3 5.1). A NAS is expected to take several times
  longer, at the lowest priority.
- **Event loop:** about 120 ms for the five stretches on 4 × 5 minutes. The
  tests check that one measurement stays under 400 ms.

## NAS load

- **Disk reads:** about 20 minutes of a local file's audio, demuxed from the
  file. That means reading those minutes of the file, about a sixth of a 2 h
  film, once per subtitle, file and audio track.
- **No temporary files.** One SQLite row is written per answered pair, and
  never rewritten.
- **One measurement at a time per server, one waiting.** A duplicate request
  for the same session, subtitle and audio joins the running or waiting one.
  Joined requests are reference-counted: one client that disconnects does not
  cancel the measurement for the others. A
  request from a session that has since chosen another subtitle or audio track,
  or another source, replaces that session's waiting one and cancels its
  running one. When the queue is full the answer is `409 busy`.
  - The newest choice is taken the moment its request arrives, before any
    read: an older choice still reading its subtitle is answered `409
    superseded` and cannot displace it. A new choice answered from the cache
    still cancels the session's older measurement, and so does one that finds
    the queue full.
- **Deadline:** 90 s, counted from the request, queueing included. It covers
  the preparation too (resolving the file, reading the subtitle, the cache), as
  does the session stopping, so a read that cannot be cancelled never holds the
  caller past it.
- **Cancellation.** The FFmpeg child is spawned through `media-tools`
  (`runMedia`/`trackMedia`), so server shutdown kills it. In addition, the
  measurement holds its own `AbortController`, aborted by any of these:
  - the session stopping (`PlaybackManager.stop`, including the idle and
    unclaimed closes);
  - the session's subtitle, audio track or source changing;
  - the deadline;
  - the last joined client disconnecting.

  An external subtitle is chosen on the client, and the server's
  `PlaybackManager.track` only tracks embedded ones. So the player aborts its
  own sync request on every subtitle change: another subtitle, Off, or another
  audio track. The disconnect then cancels the measurement.

  On abort the FFmpeg child is killed.
- **Priority.** FFmpeg runs under `nice -n 19` where the platform has `nice`
  (Linux and macOS), with `-threads 1` as an input option, so it binds the
  decoder. It never uses hardware acceleration.
  - It does not start while any conversion on the server is still starting,
    that is, before its first segment. It waits, inside the deadline.
  - A conversion that starts mid-measurement is not delayed. The measurement
    is single-threaded and niced, and decodes audio only.
  - The tuning run records the CPU seconds of one measurement on the test
    instance, and the PR states them.

## Cache

Table `subtitle_sync`, in a new migration:

```
CREATE TABLE subtitle_sync (
  user_id TEXT NOT NULL, algorithm INTEGER NOT NULL,
  subtitle_hash TEXT NOT NULL, source_key TEXT NOT NULL, audio_stream INTEGER NOT NULL,
  outcome TEXT NOT NULL, shift_ms INTEGER, stretch REAL, measured_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, algorithm, subtitle_hash, source_key, audio_stream)) STRICT
```

- **Per account.** One account's measurements never answer, or reveal, another
  account's. The answer carries no "cached" flag.
- **`algorithm`** is a constant raised whenever the thresholds or the detector
  change, so old answers are ignored.
- **`subtitle_hash`** is the SHA-256 of the converted WebVTT text.
- **`source_key`** is the SHA-256 of the library id, the relative path, the
  file size and the modification time, read with `stat` just before the
  measurement. A replaced or re-encoded file gets a new key.
- **`audio_stream`** is the per-type audio index that was decoded (`0:a:N`).
- **Not cached:** `shifted`, `inStep` and `unsure` are stored. `busy`,
  `unsupported`, aborts and errors are not.
- **Cleanup:** deleting an account deletes its rows, in the same place as the
  account's other per-user tables. Rows older than 365 days are deleted at
  start-up, with one `DELETE … WHERE measured_at < ?` that writes nothing when
  nothing matches.

## API

`POST /api/playback/:id/subtitle-sync` with
`{ "subtitleId": "…", "lang": "cs", "audioTrack": 1, "label": "English (forced)" }`.

- **`audioTrack`** is the logical index into the session's probed audio tracks,
  the same index `/api/playback/:id/track` takes and both players already hold.
  The server maps it to the per-type FFmpeg index (`0:a:N`, `Track.index`) the
  conversion uses. Direct play on the TV selects audio locally
  (`PlaybackController.selectAudio`), so it sends its own selection. An index
  outside the probed tracks answers `400`.
- **`label`** is the subtitle's label as the client lists it. It is optional
  and used only to refuse forced tracks. For a library subtitle file the server
  also checks the file name.

- **Ownership.** The route is mounted under the existing
  `app.use("/api/playback/:id", …)` middleware, which establishes that the
  caller owns the session. Like `/track`, it calls `guardOwned(id)` before and
  after every await.
- **Subtitle checks.** The subtitle resource is checked with
  `mediaResources.get(subtitleId, owner.sid, "subtitle")`. A media-server
  subtitle answers `unsupported`. A sidecar is never a resource and needs no
  check.
- **Re-checks.** Two grants are checked separately with `requireAccess`:
  - the playing file's library grant;
  - the subtitle's grant (its addon, or its library for a library subtitle
    file).

  Each is checked again after the queue wait, after the FFmpeg read, and right
  before the row is written and the answer is sent, the way `/api/subtitle`
  does. The account setting and
  the session's subtitle, audio and source are checked again at those points
  too. A change answers `409 superseded`.
- **Allowed** in `USER_ALLOWED` and `CHILD_ALLOWED`. A child plays films too,
  and the route reads only what that child's session already plays. Restricted
  mode keeps its explicit allowlist and does **not** list this route.
- **Answer.** `200 { "outcome": "shifted" | "inStep" | "unsure" | "unsupported",
  "shift": 1.24, "stretch": 1 }`. `shift` and `stretch` are sent only with
  `shifted`. Errors: `409 busy`, `409 superseded`, `404` for an unknown session
  or subtitle.
- **Headers.** `cache-control: private, no-store`.

### Serving a corrected subtitle

`GET /api/subtitle/:subtitleId` gains two optional query parameters:

- **`sync`**, in seconds, within ±90;
- **`stretch`**, from 0.95 to 1.05.

Any other value of either is ignored. The served time is
`t' = t·stretch + sync + delay − offset`. `delay` keeps its ±30 s clamp, so the
automatic correction and the manual timing are separate terms and neither
limits the other. Without the new parameters the route answers byte for byte as
today. A new `transformVtt` applies all four terms; `shiftVtt` stays as the
offset-only case. The sidecar route does not change.

## Players

The automatic correction is state of its own, `{ key, sync, stretch }`, kept
apart from the manual `subtitleDelay`. The `key` is the subtitle id together
with the session's source and audio track.

- **Request timeout.** Both clients call the route with an explicit 105 s
  timeout. The web default of 30 s and the TV default of 10 s would give up
  before the server's deadline.
- **Which id to send.** Starting a playback mints replacement subtitle ids, and
  both players resolve them through `subtitleIds`. The request carries the
  resolved id. The correction and the Undo are keyed by the subtitle's logical
  identity instead: its entry in the subtitle list before resolution. That way
  a restart keeps an Undo.
- **When to ask.** The player asks once per key while the setting is on and
  the source is a library file. That happens when the viewer picks an addon or
  library subtitle, or when the player chooses one automatically. An answer for
  any key other than the current one is dropped.
- **Shifted.** The track URL gains `sync` and `stretch`. The timing row reads
  "Timed automatically: +1.24 s" above the manual control, with *Undo*. Undo
  sets `sync` to 0 and `stretch` to 1 for that key and keeps them so: the
  player does not ask again for that key in this playback.
- **In step.** The row reads "Already in step".
- **Unsure.** The row reads "Could not be timed automatically".
- **Busy, unsupported or an error.** Nothing is shown.
- **Manual timing.** It is applied on top of the correction (`delay`) and
  keeps its ±30 s range and its reset. If the viewer had already moved the
  manual timing before the answer arrived, the answer still applies, and the
  line names it. The viewer's own offset is never discarded.
- **Restarts and switches.** The handoff does not carry the correction.
  - After a conversion restart or a quality change, the file, subtitle and
    audio track are unchanged, so the player reuses the answer it already
    settled for that key in this playback, with no new request; the server
    cache would answer the same. A new playback asks again, and a library file
    is a cache hit that answers at once.
  - A different subtitle, audio track or source is a different key and is
    asked for afresh. An undone key stays undone for the rest of that playback.
- **Reloading the track.** The track element is keyed by subtitle, offset,
  delay, sync and stretch, so any change reloads the subtitle. This is the web
  `<track>` key and the TV subtitle replay key.

**Android TV.** The behaviour is the same, in `PlayerScreen`,
`PlayerTracksPanel` and `SubtitleUrls`:

- `SubtitleUrls` adds `sync=` and `stretch=`;
- the delay row shows the automatic line with an *Undo* action reachable by
  D-pad;
- strings are generated from the web catalogues through
  `android-tv/strings.keys`.

**Settings.** One switch, "Automatic subtitle timing", with a hint: "Measures
a subtitle against the audio of a film from your library once and shifts it
when it is sure. Takes the server up to a minute per subtitle." It sits beside
the subtitle options on the web and on the TV.

It is stored as the personal setting `subtitleAutoSync: boolean`; absent means
off. It goes through `PERSONAL_SETTINGS`, the settings route, export and
import, and the administrator user editor.

## Out of scope

- **Addon and media-server sources.** A remote step may follow later, with
  byte and connection budgets.
- **Reference alignment.** Aligning to an embedded text subtitle instead of
  the audio is a possible second step.
- **Non-linear corrections**, such as a cut with scenes removed. Only a shift
  and a constant stretch are applied. A window counts as agreeing when its own
  peak lies within 0.5 s of the answer, so a cut whose parts differ by less
  than that is answered as one timing, and part of the film can stay up to
  half a second off. Further apart, the contradiction rule refuses.
- **Forced subtitles named only in an addon's title.** The forced check reads
  the label the client sends (language and addon name) and the file name; an
  addon that marks a forced track only in its `title` is measured like any
  other, and its few cues usually answer `unsure`.
- **Styled ASS/SSA rendering.**

## Decisions

These follow the review.

1. **Off by default, per account.** A false correction is worse than none.
2. **Fix the scoring before any tuning.** This revision does that: per-window
   correlation, robust fit and agreement.
3. **Library files only in version 1.** Remote sources answer `unsupported`.
4. **One running, one waiting, 90 s including the queue.** Duplicates join a
   measurement and superseded requests cancel. The hint states the minute.

## Tests

Each new test must fail without its change.

**Server unit tests** (pure functions, no FFmpeg):
- **Cue cleaning:**
  - sound descriptions, music marks, speaker labels, lyrics and long cues are
    dropped or cleaned;
  - overlapping cues merge.
- **Detector** on synthetic PCM: formant-like bursts count as speech, while a
  sustained pure tone, a held chord, white and pink noise, and silence do not.
- **Per-window search:**
  - it finds −7.3 s and +42 s;
  - a periodic cue pattern abstains;
  - an all-silence window abstains.
- **Stretch and agreement:**
  - a 25/23.976 stretch over a 110-minute timeline is recovered, with two
    outlier windows;
  - a partial-cut pattern (agreement in the first half only) is `unsure`;
  - a middle-cut pattern (two consecutive contradicting windows) is `unsure`;
  - an aligned pair is `inStep`.
- **Forced or sparse tracks** are `unsure`.
- **Serving:** `sync` and `stretch` on `/api/subtitle` give the exact cue times,
  and without them the bytes are unchanged.

**Server route tests:**
- the playback middleware and `guardOwned` refuse another account's session;
- revoking the playing library's grant refuses, and so does revoking the
  subtitle's grant, each on its own and also when it happens during the
  measurement;
- a wrong `audioStream` gives `400`;
- the subtitle resource is owned;
- the grant is re-checked after each await;
- with the setting off, the answer is `unsupported`;
- an addon source and a media-server source answer `unsupported`;
- a queue overflow gives `409 busy`;
- a duplicate joins the running measurement;
- a changed subtitle answers `409 superseded` and kills FFmpeg;
- a session stop aborts the measurement;
- **cache:**
  - a cache hit runs no FFmpeg;
  - each pair gets one row, never rewritten;
  - rows are per account;
  - an `algorithm` bump ignores old rows;
- deleting an account deletes its rows.

**FFmpeg integration test.**
- **Fixture:** FFmpeg synthesises a 10-minute mono file of formant-like bursts
  at known times. Window length and count come from the constants, so the test
  can use 6 × 30 s.
- **Check:** a matching VTT shifted by +3.5 s answers `shifted` within ±0.05 s,
  and the unshifted VTT answers `inStep`.
- **Runtime** must stay under 10 s.

**Web tests:**
- a `shifted` answer sets `sync` and `stretch` on the track URL;
- the manual delay stays separate, and its ±30 s range is unchanged;
- *Undo* stops further requests for that key;
- a stale answer for an old key is dropped;
- a restart keeps the settled correction without a new request, and a restart after Undo stays undone;
- a subtitle change aborts the request;
- the settings switch works.

**TV Robolectric tests:**
- `SubtitleUrls` carries `sync` and `stretch`;
- the delay row shows the automatic line and *Undo*;
- the settings row works.

**Tuning before release.** Run the measurement on the local test instance,
never on a third-party library, with a few real library films and three kinds
of SRT file:
- known-good SRT files;
- SRT files shifted deliberately by known amounts;
- an SRT file for the wrong cut.

Include films with music-heavy scenes. Record the outcomes and the CPU time in
the PR. A wrong `shifted` answer in that run blocks the release until the
thresholds are fixed.
