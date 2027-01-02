# Native playback on iPhone and iPad: what was measured

Measured on 2027-01-01 with a throwaway app, which is deleted again. This replaces the first version of this document,
which went straight to putting Apple's player under the web controls.

**Keep the web player.** On a real iPhone a native player sought 0.19 s faster in a saved film, under the limit of 0.3 s set
beforehand, and HDR looked the same. Only the start of a converted copy was clearly late in the page, and that came from the copy. With longer
fragments ([#1292](https://github.com/NickRabit/stremio-offline/pull/1292), 0.9.90) the page starts in 0.47 s instead of 1.01 s.

Not measured: energy, seeks in 4K and an MP4 over Wi-Fi. The numbers are in [the results](#results-2027-01-01). Whoever opens the
question again can build the trial from [its description](#the-trial).

## What the code already answers

Checked on `main` at 847616cbc (0.9.88).

**For a saved film both routes are Apple's player.** WebKit gives a plain file to `AVPlayer` and shows it in an
`AVPlayerLayer` (`MediaPlayerPrivateAVFoundationObjC` in WebKit). The native route would change what is around it:

| | Web player | `SystemEngine` |
| --- | --- | --- |
| Where the bytes come from | [PocketScheme](../ios/App/Base/PocketScheme.swift), 512 KB at a time through the main thread of the app | The file itself |
| A seek | Exact: setting `currentTime` passes zero tolerance to the player | Up to 0.5 s to either side, unless the caller asks for an exact one |
| Controls and subtitles | The page, over the picture | The app |

So the same decoder and much of the same picture path are at work in both, and a large difference in energy or HDR is not
expected. It still has to be measured. A faster native seek may come from the tolerance alone. The page can give up exactness
too, with `fastSeek`, which may land on a key frame seconds before the place.

**The server gains almost nothing.**

| Film | Work on the server today | With a native player |
| --- | --- | --- |
| Saved | None | None |
| MP4 the page opens | Passes the bytes on | The same |
| MKV and others the app opens itself ([FileRelay](../apple-direct/Sources/OfflineDirect/FileRelay.swift)) | Passes the bytes on | The same |
| Converted by the server | FFmpeg | The same, and a seek is worse, see below |
| MP4 or TS with AC-3 or E-AC-3 from a media server | Sound converted, because the relay is off for media servers (`delete capabilities.engine` in [playback.ts](../server/src/routes/playback.ts)) | Passes the bytes on. The one real gain |

**A converted film would seek worse.** The page moves inside what is already converted, and waits up to 8 s for a place at most 20 s
ahead (`planSeek`). `PlayerModel.seek` waits 0.4 s for more presses and then always asks the server, which starts
FFmpeg again. Apple TV works this way. It would have to learn the page's rule first.

## What has been measured

None of it compares the two players on one iPhone.

| What | Seek | Where |
| --- | --- | --- |
| Web player, online MP4, home Wi-Fi | 0.8 to 1.4 s | iPhone, [audit](playback-performance-audit.md) |
| Web player, online MP4, VPN | 1.2 to 2.5 s, worst 4.2 s | iPhone, same audit |
| `AVPlayer`, small 720p saved copies, picture on a television | 0.07 to 0.13 s, once 0.22 s | iPhone with Apple TV, AirPlay trial. By the player's own word, not by the picture |
| `AVPlayer`, 1080p MP4 from a server | median 0.11 s, p95 0.15 s | Mac, direct playback trial, read from the picture |
| MKV repacked by the server, 0.4 s of it our own wait | median 0.7 s | Same |

Energy, memory and HDR on the phone have never been measured for either player.

## What a native player would cost

`apple-core` has most of the logic, because Apple TV needs it. The screens for a touch display do not exist.

| Function | Web | `apple-core` and Apple TV | For a native phone player |
| --- | --- | --- | --- |
| Addon subtitles, their delay and timing | Yes | Yes | Screen only |
| Another source during the film | Yes | Yes (`PlayerModel.change(to:)`) | Screen only |
| Watching together | Yes | Yes (`PartySeat`) | Screen, and a test of phone against web |
| Chapters, skipping the intro, next episode, speed, sleep timer | Yes | Yes | Screen only |
| Progress | Yes | Yes (`PlayKeeper`) | One writer at a time, through the saved films' own `/api/progress` |
| Lock screen | Yes | Apple TV's `NowPlaying` | Carry over |
| Picture in picture | Yes | No | New |
| ASS subtitles with their own look | Yes | No | New, or lost |
| Louder dialogue, evened out loudness | Yes | No | New, or lost |

Everything in the table would then be kept in step in one more place with every later change.

**Apple's picture under the web controls is not the cheap way.** `Player.tsx` reads `videoRef.current` in 59 places and many more
through local names. Subtitles come from the text tracks of the element, styled subtitles and the sound filters hold the element itself,
and picture in picture and the lock screen come from it too. The page also paints an opaque background under the picture. The page's scripts may be
suspended while the phone is locked, so they cannot be the only writer of progress.

If the trial says yes, build on the AirPlay hand-over instead. There the page gives the film to `PlayerModel` with `SystemEngine`
and takes it back, and the app has a screen of its own.

## Corrections to the first version

- **The film it asked for hardly exists.** It allowed H.264 with one AAC track and no subtitles. A converted copy keeps up to three sounds and every text
  subtitle of the source, and HEVC stays HEVC (`deviceCopyPlan`). The rule also left out HDR, one of the reasons to try.
- **Sound filters were missing from the rule.** Louder dialogue and evened out loudness take the sound out of the element. A native player cannot do that.
- **The seek comparison was not fair.** One route is exact, the other is not.
- **"Improves beyond variation" gave no number.** The limits are below.
- **The small interface was not small.** See above.
- **AirPlay no longer waits for this.** Sending a saved film to a television works on a real iPhone and Apple TV without a native player for
  the phone, so the hand-over does not depend on this document. The [AirPlay assignment](ios-airplay-handoff.md) was written
  before that and still refers to the first version.

## The trial

A separate small app, never shipped. No account, server, bridge, progress or change in the shipping app, the web or the server.
Start from the AirPlay trial app (its film list, player and log) and the clips of the direct playback trial, whose every frame carries its number.

One screen: choose a film, choose a route, run. The routes:

- **Page:** a bare `<video>` in `WKWebView`, the film through a copy of `PocketScheme`, set up as in `WebPage`.
- **Page, near:** the same with `fastSeek`. Note how far from the place it lands.
- **Native, exact:** `AVPlayer` with the file URL and zero tolerance.
- **Native, near:** the same with 0.5 s, as in `SystemEngine`.

Films: a 1080p H.264 clip and a 4K HEVC HDR10 clip, each as an ordinary MP4 and as a fragmented copy made by the
arguments of `deviceCopyPlan`, and one real saved film over 90 minutes long. The fragmented copies last 100 minutes: on a Mac the page read the head
of every fragment before it started, 829 requests for 20 minutes of film and 3734 for 100, so a short copy would hide a slow start. Last, the same MP4 over home Wi-Fi from a plain file server on a computer, through both players.

### What is measured

| Question | How | Yes | No |
| --- | --- | --- | --- |
| Seeks in a saved film | Twenty places, the same for each route, order of routes turned round. Screen recording, read from the frame numbers | **Native, exact** at least 0.3 s shorter than **Page** in the median, and its worst no worse | Anything less. If only the near routes gain, try `fastSeek` in the page and stop |
| Seeks in an MP4 over Wi-Fi | The same | The same limit | The same |
| First picture | Ten starts for each route, from the tap | At least 0.3 s sooner | Less |
| Energy | The real film overnight, airplane mode, fixed brightness, page, native, native, page, at least 90 minutes each and until the battery has changed three times. Battery level with time in the log, no recording. What follows a stop of the film does not count | At least 15 % less in both pairs | Less, or the pairs disagree |
| HDR | The same scene on both. `UIScreen.currentEDRHeadroom` in the log, and a person looking | The page stays in the ordinary range, or the person prefers the native picture in all four pairs without knowing which is which | Both the same |
| Faults | Frozen picture, no sound, wrong place, in all runs | The native route has none | Any that repeats |

The energy rows say nothing about the full player, whose page does more than a bare `<video>`. If the bare page loses by less than
15 %, play the same film once more in the shipping app before closing the question.

### What follows

- **No everywhere:** keep the web player and close the topic. AirPlay goes on by itself.
- **Seeks in a saved film, HDR or energy:** a native player for saved films, switched on by hand, built on the AirPlay hand-over. Specify it then.
- **First picture of a saved copy only:** look first at the copy itself. Turned into an ordinary MP4 on the phone, or given an index
  of its fragments, it may start as fast in the page.
- **Seeks over Wi-Fi only:** look first at how WebKit reads from our server. A second player is the last resort.
- **Faults or disagreeing runs:** the web player stays.

Converted films, protected films, parties and live television stay in the web player whatever the result.

The trial does not show the controls over the picture, large text, VoiceOver, the lock screen, accounts or progress. Those belong to the
specification that follows a yes. The app and its branch are deleted.

## Results, 2027-01-01

iPhone 18 Pro Max, iOS 27.3.1, one run. A 1080p saved copy of 100 minutes in about 1200 fragments, times read from the picture. Five of
the eighty seeks are left out, as a picture was misread while it changed.

| | Page | Native | Answer |
| --- | --- | --- | --- |
| Exact seek until the film moves, median (worst) | 0.55 s (0.74) | 0.36 s (0.87) | No: 0.19 s, under the limit, and a worse worst |
| Exact seek until the first picture, median | 0.25 s | 0.18 s | |
| Near seek until the film moves, median | 0.52 s | 0.31 s | `fastSeek` gains nothing in the page |
| First picture of the film, median (worst) | 1.01 s (1.20) | 0.24 s (0.28) | Yes: 0.77 s |
| HDR, four blind pairs | | | No: the same four times |

`currentEDRHeadroom` stood at 8 throughout, for both, so it told nothing. Not measured: energy, seeks in 4K, an MP4 over Wi-Fi.

The late first picture comes from the copy, not from the player. The same film in four forms on a Mac, five starts each:

| Form | Requests by the page | Page | Native |
| --- | --- | --- | --- |
| As the server makes it, a fragment for every key frame (5 s here) | 3733 | 1.4 s | 0.07 s |
| The same with an index (`global_sidx`) | 3735 | 1.5 s | 0.06 s |
| Fragments of 30 s (`-min_frag_duration 30000000`) | 622 | 0.3 s | 0.05 s |
| One piece (`+faststart`) | 131 | 0.15 s | 0.04 s |

So the next step is longer fragments in `deviceCopyPlan`, not a second player. That is [#1292](https://github.com/NickRabit/stremio-offline/pull/1292). Its fragments are about
15 s long and not 30: FFmpeg cannot write the size of a fragment whose list of samples is over 32 KB into a pipe, and the film breaks there.

The iPhone with the new copy: the page shows the first picture in 0.47 s (worst 0.69), `AVPlayer` in 0.23 s. The difference of 0.24 s is under the
limit of 0.3 s, and seeks stayed as they were, so nothing measured so far speaks for a second player. Films the server hands over unchanged are in one piece already.

Not tried yet: saving a film through the new server to the phone. The measured file was made by the same arguments on a computer.
