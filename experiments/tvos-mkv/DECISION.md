# Does direct MKV playback earn its place on Apple TV?

2026-12-30, app 0.9.71 (`1126ab8e0`), AetherEngine 7.87.0 (`5e6a6ca9`).

**Not yet. Keep the current playback.** The engine removes all of the server's work for an MKV and
moves faster, but nothing here ran on an Apple TV, one move was lost and not explained, and the
engine needs tvOS 17.4 where the app supports 17.0.

## What was measured

On a Mac (Apple M4 Pro) against a server in a container on the same computer, so neither the
network, the disk nor the processor is that of a household. Five timed starts and twenty moves
for each route and clip, the order of routes turned round for the second part. Every clip carries
the number of its frame in the picture, so a place is read from the picture, not from the player's
clock. Raw rows are in [results/runs.csv](results/runs.csv), totals in
[results/summary.txt](results/summary.txt).

| Clip (180 s) | Route | First frame, median | Move, median / p95 | Written by the server | Server CPU, 60 s watched |
| --- | --- | --- | --- | --- | --- |
| 1080p H.264 AAC, MP4 | today, direct | 52 ms | 106 / 154 ms | 0 | not measured |
| 1080p H.264 AAC, MKV | today, repacked | 269 ms | 722 / 812 ms | 271 MB | 4.8 s |
| | AetherEngine | 136 ms | 86 / 188 ms | 0 | 2.1 s |
| 4K HDR10 E-AC-3, MKV | today, repacked | 206 ms | 684 / 901 ms | 1028 MB | 14.5 s |
| | AetherEngine | 77 ms | 147 / 368 ms | 0 | 3.0 s |
| 4K HDR10 DTS, MKV | today, repacked, sound encoded | 262 ms | 716 / 860 ms | 1012 MB | 29.3 s |
| | AetherEngine | 89 ms | 155 / 389 ms | 0 | 3.6 s |

- 400 ms of every move on today's route is the app's own wait for further presses, which a
  repacked film needs because each move restarts FFmpeg.
- The server writes the film about three times as fast as it is watched and keeps it until the end:
  the watched minute wrote all three minutes of the clip. With two viewers of the DTS clip for 40 s it was 1.8 GB and 33 s of CPU, against
  nothing and 3.6 s.
- The candidate sent 12 to 35 % more bytes to the player in that minute, because it reads further ahead.
- No route missed a frame in a watched minute. With two viewers, one on today's route missed two.
- Memory of the client after closing did not grow over 180 rapid cycles, and no engine stayed alive.

## Against the thresholds of the brief

| Threshold | Result |
| --- | --- |
| No protected film reaches the candidate | Met, by the rules and by spy tests |
| No crash, no second owner | Met |
| No wrong place | **Not met.** In 1 of 324 rapid cycles the last of ten moves was lost and the film seems to have gone on from the move before it ([trace](results/traces/lost-move.txt)). 255 later cycles did not repeat it, and the cause is unknown |
| Fallback within 1 s of the place | Met: 0.02 s once it plays. The first frame can be a key frame up to 2 s earlier |
| Moves and starts within 10 % or 150 ms of the control | Met, faster than today's MKV |
| A clear benefit, for example half of the temporary writes | Met: none are left |
| Evidence from a device | **Missing** |
| Deployment floor and licence | Licence fits. **Floor not solved**: 17.4 against 17.0 |

## What failed on purpose

A read was stopped, cut, answered with 429, answered with 401, and redirected to another server.
Each time the film went on by today's route at the place asked for, without a message. That a paused
film stays paused is covered by a unit test only. A refused session took 0.4 s. A silent line took 15 s, which is the patience set in
`TrialEngine`, not a limit of the engine. The foreign server never received the cookie, also when
only the port differed. Traces are in [results/traces](results/traces).

Looking at the app itself found two faults that no timing showed, both fixed: a black picture while
the clock ran, and a conversion asked for during play (a height, burned-in subtitles) that would have
used what the candidate can play instead of what AVPlayer can.

## Costs

- The download of the app grows from 5.2 to 17.0 MB (zipped, unsigned release builds).
- Nine more frameworks, FFmpeg among them, whose security fixes would become ours to follow.
- One main author, first commit in April 2026, a release every few days.
- LGPL-3.0 with an App Store exception, FFmpeg LGPL-2.1 as dynamic frameworks. The notices would
  have to be added to the app.
- AV1 and VP9 keep today's route. AV1 would be decoded in software on every Apple TV.

## Not verified

HDR10 and Dolby Vision output, switching of the display, Atmos and multichannel sound over HDMI,
hardware decoding, heat, power, picture and sound in step, a whole film, sleep and wake, a watch
party on this route, image subtitles, a real NAS and Wi-Fi. A simulator or a Mac cannot answer these.

## What would change the decision

[The runbook](README.md#on-a-real-apple-tv) on one Apple TV 4K: a whole 4K HDR10 film with DTS or
TrueHD sound without a lost move, a crash or a lost frame more than today, and the display in HDR.
Then the lost move has to be explained, and the floor raised to 17.4 or the engine left out below it.

## Why AVPlayer with libmpv was not measured

The owner chose AetherEngine. MPVKit's own page calls the package suitable only for learning libmpv
and names AetherEngine for production, and its Metal output is not official. It would come back if
AetherEngine fails on the device or stops being maintained.

An iPhone version is not proposed, as there is no result from a television to support it.

## A fault in today's playback, found on the way

Repacked films asked to start at 0 sometimes start later: 7 of 18 starts in these runs, at 2 to 24 s. It is
in unchanged `main`. The list of a conversion is already partly written, AVPlayer stands at its end,
and the exact seek to zero in `SystemEngine.begin` reports success without moving. A seek to 0.01 s
moved it in all of 12 tries on the Mac. It is not fixed here and has not been checked on a device.
