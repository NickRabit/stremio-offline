# Apple TV app

New in 0.9.13. The app for Apple TV connects to the server you already have and looks and
works like the [Android TV app](android-tv.md): the same menu, Home, libraries, lists and
title pages, and a film goes on from where you left it on the phone or computer.

It is not in the App Store, and Apple does not let an Apple TV install an app from a
file. You build it on a Mac and send it to the Apple TV yourself. That is free, but it is
more work than on Android.

## What you need

- An Apple TV with tvOS 17.4 or newer, so any Apple TV HD or 4K that is up to date. It has
  run on one Apple TV 4K (2nd generation); other models have not been tried.
- A Mac with [Xcode](https://apps.apple.com/app/xcode/id497799835), including its tvOS
  part, and an Apple ID. A paid developer account is not needed.
- [Node.js](https://nodejs.org) on the Mac, for one of the commands below.
- Stremio Offline 0.9.13 or newer on the server. With an older one the television cannot
  match the frame rate of films the server converts, and before 0.9.14 their DTS and
  TrueHD sound comes in stereo.
- The Mac, the Apple TV and the server in the same network.

## Installing it

### 1. Add your Apple ID to Xcode

Open **Xcode → Settings → Accounts**, choose the plus and sign in. Xcode makes a
*Personal Team* for you.

### 2. Pair the Apple TV

1. On the Apple TV open **Settings → Remotes and Devices → Remote App and Devices** and
   stay on that screen.
2. In Xcode open **Window → Devices and Simulators**, choose the Apple TV, then **Pair**,
   and type the code from the television.
3. If the Apple TV asks for it, turn on **Settings → Privacy & Security → Developer
   Mode**. It restarts.

### 3. Get the source

```bash
git clone --branch v0.9.16 https://github.com/NickRabit/stremio-offline.git
```

Use the tag of the version your server runs.

### 4. Build and install

The easiest way is Xcode itself:

1. Open `apple-tv/StremioOffline.xcodeproj`.
2. Choose the project on the left, the target **StremioOffline**, then **Signing &
   Capabilities**, and pick your team. If Xcode says that the bundle identifier is taken,
   change it to one of your own.
3. Choose your Apple TV at the top of the window and press **Run**.

The same from the command line is in the
[specification](apple-tv-spec.md#with-a-free-apple-id).

### 5. Sign in

Start **Stremio Offline** on the Apple TV and type the server's address, for example
`http://192.168.1.20:8090`. Allow access to the local network when tvOS asks. Then
either scan the code with a phone that can open the server and
[approve it there](users.md#signing-a-tv-in-with-a-code), or type your name and password.

## Updates

The app cannot update itself. After you update the server, get the new source and
repeat step 4. Your sign-in stays.

Apple limits how long an app installed with a free Apple ID runs, by its own words to
7 days. When it stops opening, repeat step 4. With a paid developer account it lasts
about a year, or you can put it on TestFlight for your own devices.

## Using it

| Remote | What it does |
| --- | --- |
| **Click** | Opens or chooses |
| **Hold the click** | Opens the actions of a card: mark as watched, play a folder at random |
| **Back** | One step back, then to the menu on the left, then out of the app |
| **Play/Pause** | Plays the title or episode in focus, pauses the film |
| **Left**, **Right** | Ten seconds back or forward in a film, more when held |

During a film a click shows the controls. Go up to the time bar and press left or right
to move through the film, or down to the buttons for audio, subtitles, sources, quality,
picture size and the sleep timer.

The controls of the system work too: the player in Control Centre and the remote in an
iPhone pause and move the film.

To have the television switch to the frame rate and dynamic range of the film, turn on
**Match Content** on the Apple TV, in **Settings → Video and Audio**. It is a setting of
tvOS, so the app has none of its own.

## With a phone and with others

The Apple TV can be the television a [phone plays on](playback.md#playing-on-a-television),
with the phone as its remote. The app has to be open on it. **Settings → This television →
Play from the phone** turns it off. Both the app and the server have to be 0.9.16 or newer.

It can also join others in [watching together](playback.md#watching-together), or invite them
with a code on the screen.

## Idle screen

When nobody touches the remote, the app shows pictures from your libraries. A click opens the
title on the screen, anything else returns. **Settings → This television → Idle screen** sets
the delay to 5, 10, 15 or 30 minutes, or turns it off; it starts after 10. If the screen saver
of tvOS is set to come sooner, you see that one instead.

## Picture and sound

The app plays MP4, MKV and most other files with an H.264 or HEVC picture as they are. The server
only sends them, so it converts nothing and writes nothing to its disk. That needs 0.9.76 or newer
in both the app and the server.

If a film does not play well this way, turn off **Settings → Playback → Open files on
this device**. MKV films then go through the server again, as they do when the app cannot open one, when you choose a
lower quality, with an AV1 or VP9 picture, and with films from Jellyfin, Emby and Plex.

With a film that the server repacks

- DTS and TrueHD sound is converted to 5.1, so it loses Atmos and the extra speakers of 7.1,
- Dolby Digital Plus keeps its Atmos only when the film starts from the beginning; after a
  resume it is 5.1,
- Dolby Vision plays as HDR10,
- styled subtitles are shown as plain text.

If you have many files with TrueHD Atmos or DTS-HD and a receiver or soundbar for them,
the Android TV app suits them better, because it hands them the original sound.

### Protected online sources

An administrator can turn on **Settings → Addons → Play protected sources (experimental)**.
Apple TV needs a FairPlay version of the film. If the service offers only another protection,
the source list explains why the film is unavailable.

From 0.9.63, update both the app and the server to play [supported FairPlay DASH
sources](online-sources.md#where-it-plays). The server creates an HLS playlist for the
same encrypted pieces. It skips the introduction and keeps the available audio tracks and
WebVTT subtitles. These films stream only.

## What it does not do

- Louder dialogue and evened out loudness.
- Moving subtitles that are inside the file. Those from an addon or beside the file can be moved.
- Continue watching on the home screen of the Apple TV.
- Voice search of its own. The keyboard of tvOS has dictation.
- A trailer opens in the YouTube app and is not offered without it.

## When something goes wrong

| What you see | What to do |
| --- | --- |
| Xcode does not list the Apple TV | Open **Remote App and Devices** on it again and check that both are in the same network |
| The app no longer opens | Its signature has run out. Repeat step 4 |
| The server cannot be reached | Enter the address with the port. In **Settings → Privacy & Security → Local Network** on the Apple TV the app has to be allowed |
| A film does not start or stutters | Choose another source, or **Convert on the server** in the quality panel |
| Something else | **Settings → This television → Send diagnostics** sends the app's log to your server, without the names of titles |

[What each client can do](tv-clients.md) compares it with the other apps function by function.
How it is built and tested, and every difference from the Android TV app, is in the
[specification](apple-tv-spec.md).
