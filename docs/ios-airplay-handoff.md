# AirPlay video on iPhone and iPad

## Assignment for the implementing agent

Build the smallest opt-in trial that can answer two questions on hardware.

1. Can a viewer send a saved H.264/AAC MP4 to a TV, seek while paused and
   return to the phone without losing their place, even with the server down?
2. Can we later send an online film without reintroducing the iPhone decode
   failure, unnecessary server conversion or broken seeks described below?

Deliver the first question in the first PR. Treat the second as a separate
experiment. Read [the native player specification](ios-native-player-spec.md)
and [the offline rules](ios-app-spec.md#the-pocket). Follow AGENTS.md on the
target branch. Start from current main. If this document is still in
[PR #1288](https://github.com/NickRabit/stremio-offline/pull/1288), read the
two specifications there without merging the documentation branch.

Check for an existing native iOS player first. At the baseline below it does
not exist. If still absent, start with a developer-only harness in the iOS
target using the shared SystemEngine, an AVPlayerLayer and a legal test MP4
with visible time marks. Keep the harness outside release builds. This answers
whether the system can deliver a file before we invest in the bridge. Do not
ship a second player UI. Production integration depends on the native controls,
account-scoped file lookup and single progress writer in the parent spec.

Return a build, reproducible steps, test output and the results table below.
If hardware is unavailable, finish the harness and automated checks, mark the
device rows untested and leave the feature off. Do not infer success from the
picker opening, a simulator, or an audio route.

## Evidence and remaining uncertainty

Baseline reviewed on 2027-01-01 at [1c84c8251](https://github.com/NickRabit/stremio-offline/commit/1c84c8251dcef46221c40bfb97878097b03abbcb).
Check the diff against current main before implementing.

| Evidence | What it explains | What to reproduce |
| --- | --- | --- |
| [#85](https://github.com/NickRabit/stremio-offline/pull/85) and [#88](https://github.com/NickRabit/stremio-offline/pull/88) | The old web integration forced Safari onto native HLS even for local viewing. On iPhone a copied HEVC picture with TrueHD converted to AAC failed with media error 3 at 4524 seconds. The server escalated to full conversion. Preferring hls.js avoided that path. | Compare a local web session with a native one before choosing a receiver. Distinguish decode refusal from a failed receiver fetch. |
| [#89](https://github.com/NickRabit/stremio-offline/pull/89) | Switching only for a wireless target tried to preserve Mac to HomePod audio. Audio playback did not exercise a TV fetching the media. | A speaker is an audio control case. Verify moving video separately. |
| [#92](https://github.com/NickRabit/stremio-offline/pull/92) | Large seeks on slow storage could exhaust HLS readiness polling. Old subtitle extractors could compete and return stale output. The same PR fixed those issues and removed AirPlay. | Repeat deep seeks with and without a TV. The shared PR does not establish that AirPlay caused both failures. |
| [#1284](https://github.com/NickRabit/stremio-offline/pull/1284) | Later HEVC repacking work addressed changing parameter sets. | No evidence here proves it fixes the original sample on today's iPhone or TV. Test that sample if available, otherwise label a substitute. |

The old forced switch is absent today. Native AVPlayer removes the need to
swap hls.js for native HLS mid-film. It still has to decode the media, and
the receiver may need its own access to the stream. A successful local MP4
run says nothing about either problem with online HLS.

## Trace the current paths

| Area | Inspect | Constraint |
| --- | --- | --- |
| Web | [Player.tsx](../web/src/Player.tsx), [browser assertion](../e2e/tests/player-subtitles.spec.ts) | The element denies remote playback and has no picker. Keep both attributes and the existing test. Never force native HLS just because AirPlay is available. |
| App | [WebPage.swift](../ios/App/Pages/WebPage.swift), [app entry](../ios/App/StremioOffline.swift), [Info.plist](../ios/Support/Info.plist) | WebKit permission, movie audio and background audio mode already exist. None confirms remote video. Keep the app's audio session owner. |
| Saved file | [PocketServer](../ios/Phone/Sources/OfflinePhone/Pocket/PocketServer.swift), [PocketStore](../ios/Phone/Sources/OfflinePhone/Pocket/PocketStore.swift) | Resolve a ready ID in the current account. The custom scheme delivers bytes to WebKit. Give AVPlayer the local asset privately. Do not publish a LAN file endpoint. |
| Native engine | [SystemEngine](../apple-core/Sources/OfflineEngine/SystemEngine.swift) | Reuse its player, seek queue and close path. Its HLS picture check already skips active external playback. Test a route change during that check and after returning. Keep iOS policy out of shared TV defaults. |
| Local MKV preparation | [FileRelay](../apple-direct/Sources/OfflineDirect/FileRelay.swift), [device-files.ts](../web/src/device-files.ts) | The returned loopback address belongs to the phone. Do not pass it to the receiver. Keep this path local. |
| Online | [playback routes](../server/src/routes/playback.ts), [session wiring](../server/src/index.ts), [receiver grants](../server/src/airplay-access.ts) | A receiver may be a separate HTTP client. Trace how the playlist, initialization file and segments actually arrive before changing access rules. |

## PR 1. Prove local video delivery

1. Use the same H.264/AAC MP4 for a local control run and a TV run. Use a
   file longer than five minutes with visible time and audible cues. Record
   codec, duration and a fixture identifier. Keep media out of git.
2. Own the route observer on the main actor for the lifetime of one play.
   Explicitly set [allowsExternalPlayback](https://developer.apple.com/documentation/avfoundation/avplayer/allowsexternalplayback)
   before attaching an item. Its default is true. Set it false outside the
   eligible iOS trial, including when reusing the player. Hiding a button
   alone does not enforce the decision.
3. Use [AVRoutePickerView](https://developer.apple.com/documentation/avkit/avroutepickerview)
   with video devices prioritized. In the integrated app reserve a slot next
   to fullscreen. Position the real native control there and test hit targets,
   rotation, iPad split view and VoiceOver. Hide it with the controls.
4. Observe [isExternalPlaybackActive](https://developer.apple.com/documentation/avfoundation/avplayer/isexternalplaybackactive)
   on the same player. Track picker visibility, external video, audio output,
   user play intent and the last confirmed media time separately. Identify
   callbacks by session and item. Drop stale callbacks after replacement.
5. Keep the same item on a normal route change. Never create an extra
   progress timer, restart the server session or seek back to a cached value
   just because output changed. Unregister observers before releasing the item.

| Event | Expected result |
| --- | --- |
| Picker dismissed, no change | No pause, seek, progress write or error caused by dismissal. A delayed route notification still applies to the current item. |
| Speaker selected | Picture stays local. Do not show a TV video indicator. |
| External video confirmed | Show external output. Keep controls and use confirmed player time. Verify picture on the TV independently. |
| Pause and three seeks during transition | Last target wins. A late playing event cannot override pause. |
| Deliberate return | Keep current position and play intent. Check for one audio output. |
| Receiver disappears or return reason is ambiguous | Pause and offer local resume at the last confirmed time. Do not assume picker dismissal proves intent. Document which system events actually distinguish the two cases. |
| Close, switch account or start an ineligible episode | Stop the old item, release observers and reset external eligibility before the next item. Never continue the previous account's film. |

Keep automatic WebKit recovery suspended while external playback may still be
active. On failure, stop the old item first. Only offer the same authorized
copy. Never re-open a logged-out account's file.

## PR 2. Integrate with the native trial

Once local delivery works, connect the picker to the production native adapter.
Keep the native trial and AirPlay independently switchable. When AirPlay is off,
the same MP4 must play locally. With the native trial off, the existing web
player must behave exactly as before. Use the existing localization pipeline.
Do not change the setting for opening MKV files.

Prove offline resume across a cold start, a return to the server during TV
playback and a second device with a newer position. Test a history-disabled
account. On reconnect verify the queue produces no duplicate completion.
A title with subtitles or alternate audio stays on its current route until
the selected tracks can be verified on the TV. Web overlays do not prove
that captions reach the receiver.

## PR 3. Investigate online MP4, then HLS

First use an ordinary, unprotected direct MP4. Next use an H.264/AAC HLS
control. Only then replay the HEVC case. Compare the same title and starting
position with WebKit locally, AVPlayer locally and AVPlayer externally.
Separate a receiver that cannot reach the server from one that cannot decode
the file. Keep the current server source and conversion decisions.

- Inspect authenticated `POST /api/playback`. With `capabilities.airplay`
  true the server creates a grant at startup and decorates the response URL.
  Do not assume the picker can add a grant to an already open session.
  Restrict the capability to an explicit online trial. Verify an older server
  without receiver support can keep playing locally.
- For direct media, verify receiver reads without phone cookies, including
  HEAD, range requests, resume and a source that caps range responses.
  For HLS inspect master and media playlists, initialization and segments.
  Check the actual receiver can reach the advertised host and trust its TLS.
  Never relax transport checks or expose a private phone URL.
- A grant covers reads for one media tree and playback. It expires at the
  earlier of login expiry and 12 hours. Check stop, logout, revoked library
  access and server restart. Verify previous URLs stop working. Keep ping,
  seek and stop on the authenticated controller. Never send account
  credentials to the TV or include grant URLs in diagnostics.
- Inspect `POST /api/playback/:id/seek` and the returned generation. A seek
  outside the buffered range may restart server work. Check whether the
  receiver follows the new playlist. Record old versus current generation,
  readiness, status codes and any escalation. An obsolete request failing
  after a restart is different from the active playlist failing repeatedly.
- Keep live TV, parties, protected sources, local relay URLs and styled
  subtitles out of scope. Never retry protected media as an ordinary stream.

## Reproduction and decision record

Use a real iPhone and Apple TV first. Repeat on iPad and a second brand of
receiver when available. Leave Wi-Fi connected for the offline run and stop
only the test server. Confirm screen mirroring is off. Record build, device
and receiver OS, source class, engine, output, network and server mode.
Use relative times and anonymous fixture IDs. Omit addresses and tokens.

| Run | Action | Pass condition | Result |
| --- | --- | --- | --- |
| A | Local MP4, picker cancelled, trial off and on | No new conversion, position jump or duplicate sound | Untested |
| B | Server down, connect at 02:00, pause, seek to 03:00, 01:00, 04:00 | TV shows moving video and sound before pause. After resume the last target is within two seconds. | Untested |
| C | Return paused and playing, repeat three times, lock and unlock | One output, correct intent, no lingering audio. Reopen within two seconds of the saved position. | Untested |
| D | Receiver power loss, Wi-Fi loss, Control Center change, close while connecting | Each separate run ends in the expected state without a loop or stale event. | Untested |
| E | Online direct MP4, then HLS, with a receiver that lacks app cookies | Authorized media plays. Stop and revoke prevent further reads. | Untested |
| F | HEVC with AAC conversion at 4524 s or a documented substitute, then deep seeks on slow storage | No unexplained decode error, stale picture or forced full conversion. Record conversion reasons and actual first frame. | Untested |
| G | Switch profiles, start an unsupported title, disable AirPlay | No old video or audio. The local player still works. | Untested |

If local AVPlayer fails before connecting, investigate the asset and engine
first. If local playback works and the receiver gets no bytes, check delivery,
reachability and authorization. If bytes arrive but only audio plays, compare
the video codec, HDR signalling and playlist with the control. If only seeks
fail, compare the player time, visible frame, pending seek and HLS generation.

Enable only the source classes that passed. A failed offline experiment stays
disabled even if online MP4 works. Report the first failing step and rollback
switch for each route. Leave the default unchanged.

## Automated baseline and additions

Run from the repository root with the supported Node version and Xcode.

```sh
npm ci
npm run build -w @stremio-offline/source-selection
(
  cd server
  ../node_modules/.bin/tsx --test --test-timeout=120000 \
    --test-name-pattern='[Aa]ir[Pp]lay|grant' \
    src/airplay-access.test.ts src/routes/playback.test.ts src/revocation.test.ts
)
swift test --package-path apple-core --filter StartTests
```

At the baseline, 16 selected server tests and six macOS engine tests passed.
They cover grants, revocation, range handling and player startup. None sends
video to a receiver. Add fake route events for every transition above, including
a stale event after close and loss during a seek. Test the iOS bridge with
missing capabilities and mismatched accounts. For the online PR add a
cookie-free playlist walk and revocation tests through the actual routes.
Run the affected suites and build the iOS app following the
[installation guide](ios-app.md). Attach device results separately.
