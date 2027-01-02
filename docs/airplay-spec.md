# AirPlay from the apps for iPhone, iPad and Mac

The player in the app's pages can hand its film to a television over AirPlay and take it back at the
same place. It is off until the viewer turns it on in **Settings → Playback**, because it has been
tried on one Apple TV, one Samsung television and HomePods only. The [Mac app](#the-mac-app) has not been tried on any.

## Two players, one job each

The web player stays the player of the app. Subtitles of addons, the choice of sources, watching
together, chapters and the next episode live there.

WebKit cannot send that player to a television: its `<video>` plays from a source made by scripts, or from
an address only the phone can open. So the film is handed over to Apple's own player for as long as it
plays on the television. `disableRemotePlayback` and `x-webkit-airplay="deny"` stay on the page's
element, so that nobody sends the wrong one.

## The button

There is no new icon in the bar of the player, where a narrow phone has no room for one. The button
**Play on TV** serves both ways:

- With a television that runs our app, it opens the list of televisions. AirPlay is its last row. Our
  app on the television is the better way: it has the subtitles and the next episode.
- Without one, it goes straight to AirPlay.

Apple lets nobody but the viewer open the list of AirPlay receivers, so the app's screen starts with
Apple's own button, and choosing the television costs one more tap.

## The hand-over

1. The page pauses. For a film from the server it saves the place and ends its playback, because some
   sources allow one reader.
2. It sends the film to the handler `stremioAirPlay`: an id, the place, the sound, the language of the
   subtitles and what the saved place is kept under. It never sends the path of a file in the phone.
3. The app covers the page with its own screen (`TelevisionPage`) and plays the film with `PlayerModel`, the same
   one Apple TV uses. That one talks to the server and saves the place, also while the phone is locked and
   the scripts of the page sleep.
4. **Continue here** ends it, also while the server still prepares the film. The page gets the place and the
   sound and goes on, or stays paused if the film was paused.

The server forgets a source after a while. For a file of a library the app asks for it again. Only the page
can look up the source of an addon, so the app says at once that it did not work and **Continue here** lets the page go on.

| | Kept in the phone | From the server |
| --- | --- | --- |
| What the player opens | The MP4 file itself. No port is opened in the phone | A playback of its own, started with `airplay: true` |
| How the television reads it | iOS carries it | From the server, with a key in the address ([`airplay-access.ts`](../server/src/airplay-access.ts)). The key works for that playback only and ends with it |
| Works without the server | Yes | No, and the television must reach the server's address |
| Sounds | Those in the file | The server sends the chosen one |
| Subtitles | Those inside the file, the shown language chosen by itself | Those inside the file and those of addons, with the delay and the correction set in the player. They go inside the stream, see below |

Protected films, watching together and live television are not offered.

## Speakers such as a HomePod

Apple's list offers televisions and speakers together and does not say which is which. A television shows the
picture at once when the film starts to play; speakers play the sound and never show any. So when the film has moved on by three seconds
without a picture there, the output counts as speakers:

- Chosen on this screen, they get the sound and the film goes back to the page from where it stood. The output is
  kept, so the picture is in the phone and the sound in the speakers.
- If the phone had them before, the screen says that only the sound goes there and waits for a television to be chosen.

A film that stands still there is a failure, as before.

The output the phone had before is tried without a sound, because nobody asked for it on this screen. Nothing is
remembered about a name: the next hand-over tries the output again.

A television may take the picture, drop it and take it again while it connects, above all when it is chosen in place of
speakers. If it stays away for two seconds and is still the chosen output, the film is tried on it once more, and the
screen says that it is connecting. Every hand-over leaves one line in the server's log with the times of these steps and
letters in place of device names.

## The sound on the way back

Back in the phone the web player plays again, and it plays to whatever output the phone has. iOS has no way for an app to
leave an AirPlay output by itself. The app closes its player and lets its audio session go, which is often enough, but a
Samsung television kept the sound: the phone named its own speaker for a moment and the television came back.

- The app uses the same route sharing policy as the web player (`longFormAudio`), so both see the same output.
- The way back waits until the phone has been the output for a whole second. If it is not within two, the film stays
  paused and the screen asks to choose this phone in Apple's list. It goes back by itself once that is done.
- The line in the server's log goes on until then: `sound stays` and `back`.

`ATV_TELEVISION=speakers` in the simulator stands for a HomePod, `ATV_TELEVISION=1` for a television.

## What a television does

Measured on an iPhone (iOS 27.3.1) with an Apple TV 4K (tvOS 27.2.1) in a trial app:

- The first start after connecting can fail with AVFoundation -11870. The same film opened again plays.
- A changed sound makes the television start the film over. The app moves it back.
- Once the clock stood still while the player claimed to play. The app nudges it, then opens the film again.
- Apple's list can mark the iPhone while the film plays on the television. The app's screen therefore goes by
  `isExternalPlaybackActive` and never by the list.

`SteadyEngine` holds the three repairs, apart from `SystemEngine`, which Apple TV depends on.

Since this version the server marks the languages of sounds and subtitles in a saved film the way MP4 wants them, with three
letters. In films saved earlier the subtitles have no language, so the app names them from its own record of the film.

When the television is lost, the film pauses. It never goes on from the phone's speaker by itself.

## The length of the film and moving in it

A converted film used to reach the television as a list that grew while it was made. The television took it for a live
broadcast: it wrote "Live", showed no length and could not move. The app says `wholeList` in its capabilities, and the
server then sends one finished list of the whole film before any of it is made (`whole-film.ts`).

- A copied picture can be cut only at its keyframes. Their times are in the index of an MKV or MP4 film, which takes a
  few small reads (`keyframes.ts`). A converted picture is cut every four seconds.
- The conversion keeps the film's own time, so pieces made from different places fit one list. FFmpeg writes into the
  header how much is skipped before the first picture, and that differs from run to run. The player has the first
  header for good, so the server moves the times of later pieces to fit it.
- The television asks for a piece. If the conversion is about to come to it, the answer waits. If not, the server starts
  the conversion at that piece. Only the last piece asked for does that, and only when the player stays with it. A piece
  somebody waits for is made at full speed.
- After three pieces in a row that could not be made the playback ends and the app opens the film again.
- A change of sound or quality makes a new list. So does a conversion that comes back from another encoder with a
  different header: the app then opens the film again.
- Films that do not say where their keyframes are (AVI, TS, an index that cannot be read, a source that is a list of its
  own) and films with a keyframe less often than every 30 seconds keep the list that grows.

A file the television plays as it is moves by itself. In case a television plays on where it was, the app notices within
three seconds and asks the server for a stream, which starts at the place wanted.

## Subtitles of a film from the server

The page that draws subtitles is not on the television, and Apple's player takes them from the stream alone. So the
server puts them there.

- The page says which subtitles it offers, which one is shown, the delay and the correction. The app adds that as `texts`
  to every start of the playback. The server leaves out what is gone and what is a picture (PGS, VobSub).
- The stream then has a list of its own, `texts.m3u8`. It names the picture and every subtitle. A subtitle has a list cut
  at the same places as the picture, so changing it on the television needs nothing from the server.
- Text inside the file is written by the FFmpeg run that makes the picture, into `cues-<n>.vtt`. The source is read once.
  Subtitles of addons are read when the television first asks for them.
- A file the television plays as it is stays that way while no subtitles are shown. Choosing some prepares the film again
  at the same place.
- HDR has to be announced in such a list, and Apple's player then refuses it on a screen without HDR. An Apple TV says
  nothing of it: the phone only sees that the film never starts to move. After 8 seconds (15 while it is not ready and
  fewer than 5 seconds of the film were taken from the server) the app asks the server to start again with
  `ordinaryPicture`: 1080p H.264 with its colours converted, which can have subtitles. The television is remembered
  for a day, and for 30 days once it refuses again. One that plays such a film in between starts anew. Until then the refused list is not offered to it, because a second
  try made the Apple TV let go of AirPlay. With subtitles off the film goes in HDR, as the list of the picture alone.
  That list is also used when the server cannot convert: it needs FFmpeg 9 and does not do it on full VAAPI. No way is
  known to show subtitles over the HDR picture itself on such a screen. A progressive MP4 with its own text track
  might, which nobody has tried; a real SDR variant beside the HDR one would save the wait, for two conversions.
- FFmpeg reports the progress of the slowest output, here a subtitle with few lines, and its own brake follows it too.
  The server therefore counts the picture itself, brakes such a run instead of FFmpeg and keeps it about 120 seconds
  ahead. It never stops one with a growing list for good: Apple's player takes a list that has not grown for a while as
  broken and the film ends, so one more piece comes every few seconds even during a pause. Windows cannot pause a process, so there FFmpeg's
  own brake stays and a film with few lines of subtitles is converted at once.

Coming back to the phone keeps the subtitle chosen on the television.

## The Mac app

The native Mac app hands a film over the same way, with the same screen and the same player. macOS differs in one thing that matters:
it tells an app neither which output was chosen nor what it is called. The only sign of a television is its picture
(`isExternalPlaybackActive`).

- **Nothing sounds from the Mac** before a television shows the film, because the Mac would play it itself.
- A television takes only a film that plays. So the film starts without a sound when Apple's list opens, and goes back to
  where it stood when a television takes it. Twelve seconds after the list was closed without one, the film goes back too, stops, and the
  screen says that no television took it.
- **Speakers are not recognised.** They are chosen in the sound settings of the Mac, and the film stays in the page.
- A television that goes away is waited for in silence, then the screen says that it did not come back. There is no sound to
  wait for on the way back, so **Continue here** answers at once.
- On a screen without HDR macOS refuses an HDR film with subtitles at once. The app then asks for `ordinaryPicture` from the start.

A film from the **server inside the app** is read by the television itself, so it needs **Share with the home network**. When it is off,
the app says so and leads to the setting, and the film goes on in the page. The television is given an address of the home network, never
one of a VPN. A film kept in the Mac needs neither sharing nor the server.

The button is not offered on the page of a server behind Cloudflare Access, which no television can sign in to.

In a debug build `ATV_TELEVISION=1` stands for a television that takes the film four seconds after the list was opened.

## Not done yet

- **Subtitles of addons** beside a saved film. A file cannot bring them along. It would need another copy with them inside.
- **The next episode** while the phone is locked.

## Before it can be on by default

On a real iPhone and Apple TV: a saved film and one from the server, each from the middle, with a move, a change
of sound and the way back; ten minutes with the phone locked; the Apple TV switched off during a film; a saved film without the
internet; 4K HDR and 5.1. Then the same from an iPad, and a television of another make.
