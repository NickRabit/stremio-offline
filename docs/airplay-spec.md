# AirPlay from the app for iPhone and iPad

The player in the app's pages can hand its film to a television over AirPlay and take it back at the
same place. It is off until the viewer turns it on in **Settings → Playback**, because it has been
tried on one Apple TV only.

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
| Subtitles | Those inside the file, the shown language chosen by itself | None. The server reads them beside the picture, and Apple's player only takes them from the stream |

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

## Not done yet

- **Subtitles of films from the server.** The server would have to put them into the stream it makes for a television.
- **Subtitles of addons** beside a saved film. A file cannot bring them along. It would need another copy with them inside.
- **The next episode** while the phone is locked.

## Before it can be on by default

On a real iPhone and Apple TV: a saved film and one from the server, each from the middle, with a move, a change
of sound and the way back; ten minutes with the phone locked; the Apple TV switched off during a film; a saved film without the
internet; 4K HDR and 5.1. Then the same from an iPad, and a television of another make.
