# Android TV app

The TV app connects to the server you already have, so you find the same Home,
libraries and lists there, and you can finish on the TV what you started on the
phone. This page is about using it.
[Installing it](install-android-tv.md) is on another one. For an Apple TV there is
[an app of its own](apple-tv.md) that works the same way.

![Home on Android TV](images/v0.8/tv-home.jpg)

## Signing in

Enter the server's address, then either a username and password, or **Sign in
with phone**: scan the code with a phone that can open the server and approve it
there. An account with two-factor sign-in has to use the phone. See [Signing a TV in with a code](users.md#signing-a-tv-in-with-a-code).

Several people can share one television. The picture at the bottom of the menu
switches between their [profiles](users.md#switching-profiles), with a PIN where
one is set. **Settings** is in the same place.

## Getting around

The menu on the left has Search, Home, Catalog, Library, Continue watching,
Favourites, Lists, Downloads and the account. A child sees only Search, Home,
Library and, if allowed, Catalog. **OK** opens, **Back** goes one step
back, and holding **OK** on a card, or pressing **Menu**, opens its actions:
mark it watched, play a folder in random order, take it out of Continue
watching.

**Home** has the rows you arranged on the web, and **Settings →
Appearance and browsing → Home screen** moves and hides them here. Rows are added and filters edited on the web. See
[Home](browsing.md#home).

**Search** looks through catalogues, libraries and media servers at once. With a
TMDB key on the server, adults also find people and open their filmography.

![A film's detail on Android TV](images/v0.8/tv-detail.jpg)

The detail offers **Resume** or **Play**, the sources, and what exactly will
play. From here you can also follow a series, download a season to the server,
add the title to a list and change its status. **Downloads** in the menu shows
the queue.

## While something plays

![The player on Android TV](images/v0.8/tv-player.jpg)

| Button | What it does |
| --- | --- |
| **OK** | Shows the controls; with **Skip intro** on the screen it skips |
| **Left**, **Right** | Ten seconds back or forward, more when held. With the controls shown they move between them |
| **Back** | Hides the controls, then leaves the player |

The bottom row has audio and subtitles, **Sources**, quality with speed, **Fill
screen**, **Zoom** and the **Sleep timer**, the chapters, **Together** and information about the
stream.

The television plays the file as it is whenever it can. If the picture stutters or
there is no sound, **Convert on the server** in the quality panel has the server
re-encode it. **Settings → Playback → Prefer server conversion** makes the server
treat the television like a browser and convert everything a browser cannot play.

Films are usually shot at 24 pictures a second, and a television left at 60 shows them
with a slight jerk. **Settings → Playback → Match the film's frame rate** has the
television switch to the rate of the film and back when you leave it. It is off at
first, because the screen goes dark for a second or two at each switch. A television
with only one rate stays as it is. The option needs server 0.9.13 or newer.

Audio and subtitle settings, **Boost dialogue**, **Even out loudness** and speed are described in
[Playback](playback.md#speed-subtitle-appearance-and-sound).

## Playing from the phone

A phone or computer signed in to the same account can start a title on the
television and control it. The app has to be open on the television, with **Settings → This
television → Play from the phone** left on. See
[Playing on a television](playback.md#playing-on-a-television).

<img src="images/v0.8/mobile-remote.jpg" alt="The phone as a remote for the television" width="280">

The television can also join others in
[Watching together](playback.md#watching-together).

## On the television's own home screen

What you have started appears in the **Continue watching** row of the Android
TV launcher, up to twenty titles. Selecting one opens it in the app. A
television whose launcher has no such row shows nothing.

## Idle screen

When the television is left alone in the app, it shows pictures from your
libraries. **OK** opens the title on the screen, any other button returns.
**Settings → This television → Idle screen** sets the delay to 5, 10, 15 or 30
minutes, or turns it off; it starts after 10. The television's own sleep
settings still apply.

## Settings

| Section | What is there |
| --- | --- |
| **Account** | Profile, its picture, Trakt, the server address and changing it, sign out |
| **Appearance and browsing** | Language, start page, Home screen, what a Continue watching card opens, **Blur unwatched episode images**, search history |
| **Audio and subtitles** | Languages, how subtitles look, [automatic subtitle timing](playback.md#audio-tracks-and-subtitles) |
| **Playback** | The next episode, **Still watching?**, skipping intros, server conversion |
| **Source selection** | The order of sources, also only for this television and away from home |
| **This television** | Name, play from the phone, idle screen, updates, **Send diagnostics** |

Languages, subtitle appearance and the order of sources belong to the account
and are the same everywhere. The name, the idle screen, zoom, speed and the
two sound switches belong to the television.

**Send diagnostics** uploads the last thousand lines of the app's log to the
server, where an administrator finds them in **Settings → Diagnostics**.

## Related

- [What each client can do](tv-clients.md)
- [Installing the Android TV app](install-android-tv.md)
- [Playback](playback.md)
- [Your library in Stremio and Nuvio](tv-addon.md), for televisions without
  Android TV
