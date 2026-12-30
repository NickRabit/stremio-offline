# MKV trial for Apple TV

An experiment. The shipping app does not contain it. The outcome is in [DECISION.md](DECISION.md).

```
                         PlayerModel (same skin, controls, progress, party)
                                       |
                                  TrialEngine
        off, not listed, addon,        |        listed library file, server says "direct",
        media server, online,          |        H.264 or HEVC, EBML header says "matroska"
        limited, converted, WebM       |
                 +---------------------+---------------------+
                 |                                           |
            SystemEngine  <--- once, same place, ---  AetherCandidate
              AVPlayer         a new playback with      AetherEngine -> AVPlayer
                 |             AVPlayer's abilities          |
     file, or HLS that FFmpeg writes              the file itself, by ranges
```

- `Sources/MkvTrial`: which film may try, who owns the player, the way back.
- `Sources/AetherCandidate`: the engine behind our `Engine` protocol.
- `Sources/bench`: starts, moves, watching, failures and rapid cycles without a screen.
- `App/Trial.swift`: ties it to `PlayerPage`, compiled only with `MKV_TRIAL`.
- `Walk/TrialWalk.swift`: the player with the remote, with the trial off, on and failing.
- `tools/project.py`: makes the project of the trial app from the shipping one, with its own
  identifier and tvOS 17.4.

## Running it

```bash
cd experiments/tvos-mkv && swift test
```

```bash
python3 experiments/tvos-mkv/tools/project.py && xcodebuild -project experiments/tvos-mkv/app/StremioTrial.xcodeproj -scheme StremioTrial -destination 'generic/platform=tvOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

`tools/clocked.sh` makes the clips, `tools/meter.mjs` runs inside the container of a test server,
`tools/series.sh` measures, `tools/summary.mjs` counts, `tools/trouble.mjs` makes failures and
`tools/walk.sh` runs the walk. `bench` and the scripts take the address of a test server in
`ATV_SERVER` and a file with its session cookie in `ATV_COOKIES`. Use a disposable server and account.

The trial is off unless the app is started with both:

| Variable | Meaning |
| --- | --- |
| `MKV_TRIAL=1` | turns it on |
| `MKV_TRIAL_FILES=a/b.mkv\|c.mkv` | paths in the library that may try |
| `MKV_TRIAL_FAIL_AFTER=60` | fails on purpose after that many seconds |

## On a real Apple TV

Not done yet, and only with the owner's agreement. The trial app stands beside the real one.

1. Run `tools/project.py`, open `app/StremioTrial.xcodeproj`, choose the team and the Apple TV.
2. In the scheme, Run, Arguments, add the variables above with one film.
3. Sign in to a test server. Note the model, tvOS, display, receiver and network.
4. For a 1080p H.264 film, a 4K HDR10 film with DTS or TrueHD, and a Dolby Vision film, on both routes:
   five starts, twenty moves, ten quick moves in a row, pause for ten minutes, sleep and wake, the whole film.
5. Read whether the display says HDR or Dolby Vision and the receiver names the channels. Watch lips in the
   first minute, after a move and at the end.
6. In Instruments note dropped frames, memory and the thermal state; on the server run `tools/meter.mjs`.
7. Unplug the network of the server for 30 s during play. The film has to go on by itself.
8. Play a protected film between two trial ones. The log has to say `owner usual` for it.

## Taking it away

Start the app without the variables, or delete the trial app. To remove the code, delete this folder,
the `#if MKV_TRIAL` parts of `PlayerPage.swift` and `Detour` with its uses in `Player.swift`.
Without a `detour` the player asks the server exactly what it asked before: `testOff` and
`testEverythingElseKeepsItsWay` check the app and the request, and the shipping project is unchanged.
