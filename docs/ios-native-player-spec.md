# Native playback trial on iPhone and iPad

Proposed. The first build should let someone play the same downloaded film twice
on one iPhone, once in WebKit and once in AVPlayer, with the same buttons and
resume history. Keep WebKit as the default. Decide separately for each kind of
source whether the extra code earns its place.

## What we want to learn

Today [Player.tsx](../web/src/Player.tsx) drives a video element. For a download,
[PocketScheme](../ios/App/Base/PocketScheme.swift) supplies the bytes. For some
online MKVs, [FileRelay](../apple-direct/Sources/OfflineDirect/FileRelay.swift)
prepares HLS on the device. WebKit still shows the picture in both cases.

Try handing AVPlayer the saved file directly. Can we get a picture sooner, seek
more reliably or use less energy? Can we recover from an interruption without
losing the viewer's place? Both routes may use hardware decoding. Treat battery
life, memory, picture quality and stability as questions to measure.

## First build

Add **Settings → Playback → This device → Native player for downloads (experimental)**.
Default off. Explain that it tries eligible saved films on the next play. Leave
**Open files on this device** alone. That setting controls online file preparation.

- Store the choice in the app per server and account on this device. Read it again
  when opening a film. The online and offline pages use different website stores.
  A choice made before a flight must survive a cold start in airplane mode.
- Advertise a versioned capability and a separate message handler in
  [WebPage.swift](../ios/App/Pages/WebPage.swift). The offline page lacks
  `stremioFiles`. Give the new control its own visibility check in
  [DeviceFilesSettings.tsx](../web/src/DeviceFilesSettings.tsx). Keep it available
  when the MKV control is hidden. Hide it in browsers and older apps.
- Add the active route, WebKit or AVPlayer, to the player controls while testing.
  When the trial is on and WebKit plays, show why, such as unsupported tracks
  or native startup failure. Report the actual route after a switch.
- Follow the [control conventions](ui-conventions.md). Add English and Czech
  strings in the web catalogues and run `node ios/sync_web.mjs`. Build the
  bundled offline page with the change too.

### Choose once per play

Evaluate these rules in order, before attaching a media source.

| Condition | Action |
| --- | --- |
| Missing capability, incompatible page, trial off or unreadable preference | Use the existing player. |
| Protected, live, party, online stream or external playback session | Keep the current route and its access checks. |
| Saved title missing, incomplete, removed or owned by another account | Refuse native access. Use the existing unavailable-title handling. |
| Anything except a ready local MP4 with H.264, one AAC track, no subtitles or alternate tracks and known metadata | Use WebKit. Unknown metadata stays on WebKit. |
| All checks pass and the app confirms the local asset is playable | Open AVPlayer at the requested position and play state. |

A saved copy opened from the connected library also qualifies. Selecting an
online source for that same title must still play the online source. Re-evaluate
on each new episode. Never silently disable a feature to qualify a film.

## Implementation tasks

### 1. Prove the picture and controls can coexist

Use [SystemEngine](../apple-core/Sources/OfflineEngine/SystemEngine.swift)
from the shared Apple package. Start with a test file and an AVPlayerLayer
behind the web controls. Keep the web view transparent only where the picture
belongs. Match the video rectangle, crop, safe areas and animation during
rotation, fullscreen changes and iPad split view. Restore the page on close.

Keep touch handling, VoiceOver focus, gestures and menus in the web page.
Check that a sheet covers the picture and that a frame from the last film
never appears behind another page. If this fails on hardware, stop here and
document the failure before building a second set of controls.

### 2. Connect a saved film

Keep [PocketServer.play](../ios/Phone/Sources/OfflinePhone/Pocket/PocketServer.swift)
as the source of playback metadata. Pass an opaque saved title ID to Swift.
Accept messages only from the active trusted main frame. Resolve the ID against
the active account's [PocketStore](../ios/Phone/Sources/OfflinePhone/Pocket/PocketStore.swift)
using the same ready check as media delivery. Verify the file still exists
before opening. Never accept a path or arbitrary URL from JavaScript or return
a file URL to it. Keep the existing download format and server API.

Put the operations used by both routes behind a small TypeScript interface.
Start with open, play, pause, seek, speed and close. Expose duration, position,
readiness, waiting, playing, ended and failure. Adapt the existing video element
and the Swift [Engine](../apple-core/Sources/OfflineCore/Player.swift) separately.
Keep the web element unloaded while native playback owns the film. Do not start
the TV playback coordinator or a second progress timer.

| Event | Required behaviour |
| --- | --- |
| Open | Assign a new session ID. Keep the player cover active through startup and recovery so reconnect cannot replace the page. |
| Seek | Use seconds from the start of the film. Reject non-finite values and clamp to duration. Keep the latest target and pause intent. Ignore obsolete completions. |
| Pause or interruption | Distinguish buffering from a user pause. Resume only if the viewer still wants playback and the system allows it. |
| End | Deliver completion once. Let the existing web logic choose the next episode. |
| Close, navigation, web process loss or account change | Invalidate the session, cancel pending work, detach observers and layer, close the engine and release audio. Discard late messages in either direction. |

### 3. Preserve progress and recover once

Feed confirmed playback times into the existing [progress rules](../web/src/player-progress.ts).
Keep the same progress key, media version, event time and offline queue. On a
normal close, capture the final confirmed position before teardown. Never save
a speculative seek, a startup zero over a resume point or a second completion.
Respect disabled history. Reconnection must preserve newer activity from another
device. Keep linked Plex and Jellyfin progress within the existing account rules.

On native open failure, a bounded startup timeout or a fatal playback error,
retain the last confirmed position (or initial resume point), speed and play
intent. Close native playback before opening the same saved copy in WebKit.
Allow one handoff per play. If WebKit fails, show the existing error and allow
an explicit retry. Never fetch an online replacement in airplane mode. A close,
logout or loss of access cancels recovery. Test failure while paused and while
a seek is pending. Turning the switch off restores WebKit on the next open.

## Acceptance on a real iPhone

1. Install a matching app and web build. Save a qualifying film longer than
   five minutes and a second film with subtitles. Wait for both to be ready.
2. With the switch off, enable airplane mode, quit and reopen the app. Play the
   first film. Verify WebKit in the controls. Pause at 02:00 and close.
3. Enable the trial, restart offline and reopen the film. Verify AVPlayer and
   resume within two seconds of 02:00. Seek rapidly to 03:00, 01:00 and 04:00
   while paused. The picture should settle near 04:00 and stay paused.
4. Play, rotate, lock and unlock, interrupt audio and reconnect to the server.
   Check the sound, controls and position. The film stays open. Close it and
   check Continue watching from another device after sync.
5. Play the subtitled film. Verify WebKit and the reason. Disable the trial and
   reopen the first film. Verify WebKit resumes the native session's position.
6. In a test build inject native failure before the first frame and again in a
   separate paused session. Verify a single handoff, no overlapping audio and
   no progress reset. Fail both routes and check that retries stop.

Repeat on an iPad in split view. Check large text and VoiceOver. Compare PiP,
lock-screen controls, background audio and return to fullscreen with
WebKit. Record any missing behaviour before offering the trial outside test builds.

### Automated checks for the first PRs

- Web tests with a fake bridge cover the decision table, both combinations of
  the MKV switch with the trial enabled, stale events, rapid seeks, one failed
  handoff and a page with no bridge.
- Swift tests with a fake engine cover wrong account, missing file, close during
  open, repeated close, observer cleanup and a late callback after switching films.
- Exercise the offline queue with history off, start over, completion, reconnect
  twice and a newer position on another device. Verify one logical update per
  event and no writes to another profile. Run existing web playback and Apple
  package tests and build the iOS app with its bundled page.

## Compare the two routes

Use the same build, device, file, brightness, audio output and power mode.
Alternate which route goes first. Run five cold opens per route and the same
ten seeks in both directions. Separate cold and warm runs. Measure from the
tap to the first visible frame and from seek release to the target picture.
A ready event alone does not count. Use a screen recording for timing and
separate unrecorded runs for energy. Use Instruments for memory and energy.
Include the web content process when comparing memory.

Record device, OS, build, file format and run order. Fill one row per route.
Keep raw timings and mark unavailable counters as unknown. Exclude titles,
addresses, paths, cookies and licence data.

| Route and reason | First frame median | Seek median / worst | Stalls / dropped frames | Peak memory / after 10 closes | Energy over same 20 min | Errors |
| --- | --- | --- | --- | --- | --- | --- |
| WebKit | | | | | | |
| AVPlayer | | | | | | |

Do not expand if there is lost progress, wrong-account access, double sound,
a recovery loop, retained players or a repeatable controls regression. Repeat
the comparison on a second day. Expand only if a reproducible failure disappears
or the same metric improves beyond run-to-run variation on both days without a
repeatable regression elsewhere. If results are mixed, keep WebKit as default
and publish the measurements and the switch-off procedure.

## AirPlay video from iPhone and iPad

See the [AirPlay implementation assignment](ios-airplay-handoff.md) for the original
failures, a standalone device experiment and the test matrix.

After local playback passes, add AirPlay to the native trial. The viewer should
be able to send a film to a TV, control it from the phone and bring it back
without opening it again. Screen mirroring and audio alone do not pass this test.

The [iOS shell](../ios/App/Pages/WebPage.swift) allows AirPlay, but
[Player.tsx](../web/src/Player.tsx) explicitly disables remote playback.
[Playback and seeking regressed](playback.md#remote-playback) when it was enabled.
Keep those WebKit restrictions in place. The first-build exclusion for an
existing external session still applies. Start the trial on the device and
let the viewer choose a TV during playback.

### Controls and recovery

- Put Apple's [route picker](https://developer.apple.com/documentation/avkit/avroutepickerview)
  beside the fullscreen control for eligible native video. Make it accessible
  in both orientations. Cancelling leaves playback untouched.
- Show the active output separately from the engine. Confirm TV playback from
  [AVPlayer state](https://developer.apple.com/documentation/avfoundation/avplayer/isexternalplaybackactive),
  not from a tap. Reflect changes made in Control Center. Never label an
  audio-only connection as video on the TV.
- Keep one playback session and one progress writer. Pause, resume and seek
  from the phone. Returning to the device keeps the confirmed position and
  pause state. On unexpected disconnect, pause locally and offer Resume.
  Do not start a second player while the receiver still owns playback.
- If the receiver refuses a file, explain why when known and keep local
  playback available. Stop external playback on close, logout or account
  change. Ignore late events from a previous film.

### Sources and release checks

Start with the same downloaded MP4. Test with Wi-Fi on and the app server
unreachable. Verify the TV actually receives video and sound without fetching
the original again. Never publish a local file server or send the receiver
a device path, custom scheme or loopback URL. If the system cannot deliver
that file, record the limitation and keep that route disabled.

When online MP4 and HLS arrive, test them separately on a receiver that can
reach the server. Review the existing [receiver grants](../server/src/airplay-access.ts)
for any receiver fetch. Require scoped, expiring access and verify revocation
on close. Never forward account cookies or log grant URLs. Keep protected
sources, parties and the local MKV relay out of this trial. Verify selected
audio and subtitles on the TV itself before enabling multi-track sources.

On a physical iPhone and iPad paired with an Apple TV, repeat the following
with a second AirPlay TV when available. Record sender and receiver models,
OS versions and results per source.

1. Cancel the picker, then connect while playing. Check picture, lip sync,
   phone controls and a single audio output. Lock and unlock the phone.
2. Pause, seek forward and back rapidly, then resume. Verify the last target
   within two seconds, no spontaneous resume and no jump to the beginning.
3. Return to the device once paused and once playing. Repeat three round trips.
   Close and reopen the film. Check one resume position and no lingering audio.
4. Disconnect Wi-Fi, turn off the receiver and change output in Control Center
   in separate runs. Verify recovery without a retry loop. Test a rejected
   connection and an expired online grant.
5. Automate cancel, route loss, stale events and close during connection with
   a fake route observer. Keep the hardware checks for actual video delivery.
   Disable AirPlay independently of local native playback if these checks fail.

## Later work, each behind its own checks

1. Add multiple audio tracks and WebVTT. Preserve language, delay and speed
   through seeks and handoff. Keep ASS on WebKit until the
   [canvas renderer](../web/src/ass-canvas.ts) has accurate frame times and
   matches fonts, positioning, animation and HDR colours.
2. Try online MP4 and HLS. Respect server source choice, quality, cookies,
   conversion and audio processing. Test expiry, network loss, server restart
   and an older server. Check request counts and lip sync after recovery.
3. Compare [FileEngine](../apple-direct/Sources/OfflineDirect/FileEngine.swift)
   with the existing MKV relay on the same HEVC HDR film. Check seeking and
   audio changes. Use Apple TV as a reference and measure full-film memory
   and frame-rate switching there separately.
4. Keep parties on WebKit until one clock drives [party sync](../web/src/party-sync.ts)
   through buffering, reconnection, handoff and next episode for host and guest.
   Keep protected playback on the licensed route. Never retry protected content
   through an ordinary file engine.

Changing the default requires a separate decision. This trial changes no
browser, TV or Kodi behaviour.
