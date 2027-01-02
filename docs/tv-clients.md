# What each client can do

The one list of functions across the clients: the web (also in the desktop apps and on a
phone), Android TV, Apple TV and Kodi. The app for iPhone and iPad has [its own list](#iphone-and-ipad). The [native Mac app](mac-app-spec.md#what-is-built), a preview, shows the web and keeps films like the phone. The Android TV app is the model for the other two, so
a difference from it needs a reason, and the reason is here.

- **Yes**: it is there.
- **System**: the platform or Kodi itself does it, so the app has nothing of its own.
- **Not yet**: it could be there and is not.
- **No**: left out on purpose, or impossible. The number leads to the reason below.

## Finding something to watch

| Function | Web | Android TV | Apple TV | Kodi |
| --- | --- | --- | --- | --- |
| Home with the account's rows, moved and hidden | Yes | Yes | Yes | Yes |
| Adding rows to Home and editing their filters | Yes | No [1] | No [1] | No [1] |
| Catalogues of addons with genres | Yes | Yes | Yes | Yes |
| Libraries of own files, Jellyfin, Emby and Plex | Yes | Yes | Yes | Yes |
| Folders with the covers of what is inside | Yes | Yes | Yes | Yes |
| One search in catalogues, libraries and servers, with its history | Yes | Yes. When a title has several sources, the remote selects the first and Back returns to the title. | Yes | Yes |
| Searching by voice | No [2] | Yes | System [3] | Not yet |
| People and everything they made | Yes | Yes | Yes | Yes |
| Play random from a library or a folder | Yes | Yes | Yes | Yes |
| Continue watching, Favourites, Lists | Yes | Yes | Yes | Yes |
| A way to the catalogue from an empty Continue watching, Favourites or list | No [16] | Yes | Yes | Not yet |
| Continue watching on the home screen of the television | – | Yes | Not yet [4] | No [5] |

## A title

| Function | Web | Android TV | Apple TV | Kodi |
| --- | --- | --- | --- | --- |
| One page for a title from anywhere | In progress | Yes | Yes | Yes |
| Ratings, age rating, people, related titles, film series | Yes | Yes | Yes | Yes |
| Seasons with posters, ratings of episodes | Yes | Yes | Yes | Yes |
| Hiding pictures of episodes not seen yet | Yes | Yes | Yes | Yes |
| Trailers | Yes | Yes | YouTube app only [6] | Yes |
| Sources with sorting and filters, and why one breaks the rules | Yes | Yes. The loading indicator fits inside the Sources button without moving its neighbours. | Yes | Yes |
| Resume, from the beginning | Yes | Yes | Yes | Yes |
| Watched marks for an episode, a season and a series | Yes | Yes | Yes | Yes |
| Favourite, add to a list, status | Yes | Yes | Yes | Yes |
| Follow a series, with downloads by itself | Yes | Yes | Yes | Yes |
| Save to the library or a media server, a whole season too | Yes | Yes | Yes | Yes |
| Queue of downloads | Yes | Yes | Yes | Yes |
| Managing files: identify, rename, move, delete | Yes | No [1] | No [1] | No [1] |

## The player

| Function | Web | Android TV | Apple TV | Kodi |
| --- | --- | --- | --- | --- |
| Plays the original file | What the browser can | Yes. If a library file ends unexpectedly, the server tries repacking it. | Yes since 0.9.76, with a second engine [7] and a switch | Yes |
| Sound handed to an amplifier unchanged | No | Yes. Switching to the TV speakers restores decoded audio at the same place. | No [8] | System |
| Recovery when playback stops advancing | Yes | Repack, then convert if needed | Repack, then convert if needed | Try server conversion once |
| Missing sound that the server found in the file | Depends on the browser | Convert on the server | Ask the server for the missing track | Convert if Kodi lists no sound |
| DTS and TrueHD | Converted | Yes | Converted to 5.1, in the device or on the server [7] | Yes |
| HDR | Yes | Yes | Yes; Dolby Vision as HDR10 when the server converts [7] | System |
| Screen at the frame rate of the film | No [2] | Yes, off at first | System, *Match Content* | System |
| [Protected films](online-sources.md) that play only online | Yes | Yes [13] | Yes [13] | No [14] |
| Audio, subtitles, their look, size and position | Yes | Yes | Yes | System |
| Moving subtitles by hand | Yes | Yes | Yes, except those inside the file [9] | System |
| Saying that you understand a sound nothing names, so its subtitles stay off | Yes | Yes | Yes | Not yet [15] |
| Being asked about such a sound, off until turned on in the settings | Yes | Yes | Yes | Not yet [15] |
| Timing of subtitles by itself | Yes | Yes | Yes | Not yet |
| Subtitles for the seconds replayed after a skip back | Yes | Yes | Yes | Not yet |
| ASS subtitles with their own look | Yes, off at first | Not yet [10] | Not yet [10] | System |
| Chapters | Yes | Yes | Yes | System |
| Speed | Yes | Yes | Yes | System |
| Fill screen and zoom | Yes | Yes | Yes | System |
| Another source or quality during the film | Yes | Yes | Yes | Not yet |
| Back to the source before, when the new one fails | Yes | Yes | Yes | Not yet |
| A similar source when the one played is gone | Yes | Yes | Yes | Not yet |
| Louder dialogue, evened out loudness | Yes | Yes | No [8] | Not yet |
| Skip intro, recap and credits, also by itself | Yes | Yes | Yes | Yes |
| Next episode, *Still watching?* | Yes | Yes | Yes | Yes |
| Sleep timer | Yes | Yes | Yes | System |
| What is playing: picture, sound, buffer | Yes | Yes | Yes | System |
| Keys and controls of the system | Yes | Yes | Yes | System |
| Picture in picture | Yes | No [11] | No [11] | No [11] |

## Together with other devices

| Function | Web | Android TV | Apple TV | Kodi |
| --- | --- | --- | --- | --- |
| One position everywhere | Yes | Yes | Yes | Yes |
| Being the television a phone plays on | – | Yes | Yes | Not yet |
| Being the remote for a television | Yes | No [1] | No [1] | No [1] |
| Watching together: join, invite, host | Yes | Yes | Yes | Not yet |

## Account and device

| Function | Web | Android TV | Apple TV | Kodi |
| --- | --- | --- | --- | --- |
| Signing in with a code from the phone | Yes | Yes | Yes | Yes |
| Signing in with a name, a password and a second factor | Yes | Yes | Yes | Yes |
| Several accounts on one device, a PIN, a picture | Yes | Yes | Yes | Yes |
| Child accounts | Yes | Yes | Yes | Yes |
| Languages, start page, next episode, source order at home and away | Yes | Yes | Yes | Yes |
| The server address in Settings | Yes | Yes | Yes | Yes |
| Changing the server without signing anybody out | No [2] | Yes | Yes | Yes |
| Trakt | Yes | Yes | Yes | Yes |
| Name of the device, order of sources only for it | Yes | Yes | Yes | Yes |
| Preferring conversion on the server | – | Yes | Yes | Not yet |
| Idle screen with pictures from the libraries | No [2] | Yes | Yes | System |
| Sending the log to the server, a word about a crash | – | Yes | Yes | Not yet |
| Updating itself | With the server | Yes | No [12] | System |
| Ten languages | Yes | Yes | Yes | Yes |
| Administration: accounts, addons, servers, rules | Yes | No [1] | No [1] | No [1] |

## iPhone and iPad

The app shows the web's own pages between native bars, so it can do what the column of the web
says. It gets a column of its own once its pages are native. Until then these are the differences:

| Function | In the app |
| --- | --- |
| Sign-in, second factor, accounts and PIN, bars and menus | Native, copied from the web |
| Changing the server | Yes, next to the server address in Settings → Account. Nobody is signed out, and going back returns to the account that was active |
| Playing MKV and similar files as they are | Yes since 0.9.76, with a switch in Settings → Playback. If the file never opens, stops advancing or has no expected audio in WebKit, the app asks the server to take over. |
| A film on a television over AirPlay | Yes, here and in the preview of the Mac app, once turned on in Settings → Playback. Subtitles of films from the server, and those inside films saved in the device. See [AirPlay](airplay-spec.md) |
| Notifications from the server | Not yet. Web Push does not work inside an app, and Apple's push needs a paid developer account. The web on the Home Screen has them |
| Saving a film or a backup to the device | Through the share sheet of the system |
| Films without the server | Films, episodes, seasons and whole shows from the library, media servers and the catalogue, more at once, with a mark on the posters of what is in the device, on the same pages as online, and a library of their own in Library, on Home, in search and among the sources. Next episodes and lists that keep themselves, a choice for a trip, and what was watched removed in one step. Continue watching, Favourites and Lists open without the server too, for reading only (0.9.51), and a single film can be asked for there to come when the server is back (0.9.52). Tried on one iPhone, not yet on a real iPad. See [the pocket](ios-app-spec.md#the-pocket) |
| The next episodes of a show, or a whole list, by themselves | Yes, only here. The other clients have the server's own automatic downloads, which fill a library |
| Updating itself | No [12] |

## Reasons

1. It needs a keyboard and a larger table than a remote can handle. The web is the place for it.
2. The browser or the phone has its own way, or does not allow it.
3. tvOS dictates into every text field with the button on the remote.
4. Top Shelf needs an extension with its own identifier in an Apple developer account.
5. Kodi's own home screen belongs to its skin.
6. tvOS has no web page view, so a trailer is offered only when the YouTube app is there.
7. The player of tvOS opens neither MKV nor DTS and TrueHD. See the
   [Apple TV specification](apple-tv-spec.md#an-embedded-engine) for the second engine that does.
8. The player of tvOS decodes the sound itself and lets nobody change it.
9. The player of tvOS draws subtitles inside the file itself.
10. Waits for a stable library on Android. On Apple TV the engine from [7] could draw them, but does not yet.
11. A film on a television is watched on the whole screen.
12. Apple allows it only through the App Store or TestFlight. The app is built from the source.
13. The television plays them with its own protection: Widevine on Android TV, FairPlay on Apple
    TV. They cannot be saved, the player picks their quality and the screen does not switch to
    their frame rate. A television that cannot play one says so in the list of sources.
14. Kodi plays them only through an extra component with a separately downloaded Widevine
    library, which nobody has tried with this add-on.
15. Kodi does not ask itself. The web, Android TV and Apple TV keep the answer on the server, for
    the account, the file and the sound. Kodi hands the subtitles it found to its own player
    whatever the sound is.
16. The menu of the web is always in sight, with the catalogue one click away.

## Keeping it true

- Whoever adds, changes or removes a function changes its row in the same pull request. A
  row that would say **Not yet** or **No** for a client gets a reason, and the pull request
  says so.
- The Android TV app has a new text whenever it learns something new. `python3
  apple-tv/parity.py` finds the texts the Apple TV app does not use; each has to be either
  used or named with a reason in `apple-tv/left-out.txt`. GitHub runs it with every pull
  request. It finds a missing function, not one that behaves differently.
- Nothing checks the columns of the web and Kodi by itself.
- How the pages of Apple TV and Kodi differ in detail is in the
  [Apple TV](apple-tv-spec.md#differences-from-the-android-tv-app) and
  [Kodi](kodi-client-spec.md#compared-with-the-tv-app) specifications.
