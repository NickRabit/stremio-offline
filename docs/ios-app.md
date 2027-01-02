# App for iPhone and iPad

The app connects to your server and shows the same pages as the web. Save films and
episodes on your iPhone or iPad to watch them on a plane or with the NAS switched off.

It is not in the App Store. For now you build it on a Mac and send it to the device yourself.
Offline it has been tried on one iPhone. On an iPad it has only run in the simulator.

If you don't need films offline, the web on the Home Screen does the job without a Mac. See
[Phones and tablets](mobile.md).

## What you need

- An iPhone or iPad with iOS or iPadOS 17.4 or newer.
- A Mac with [Xcode](https://apps.apple.com/app/xcode/id497799835) and an Apple ID. A paid
  developer account is not needed.
- [Node.js](https://nodejs.org) on the Mac. The app carries a copy of the web pages, and
  Node.js builds them.
- Stremio Offline 0.9.21 or newer on the server. With an older one saving into the app does
  not work properly.

## Installing it

### 1. Add your Apple ID to Xcode

Open **Xcode → Settings → Accounts**, choose the plus and sign in.

### 2. Get the source and build the pages

```bash
git clone https://github.com/NickRabit/stremio-offline.git
cd stremio-offline
npm ci
npm run build
```

For a released server, check out its matching tag before running `npm ci`. The default branch may include changes that have yet to ship.

### 3. Prepare the device

Connect the iPhone or iPad with a cable and confirm that you trust the computer. Then turn on
**Settings → Privacy & Security → Developer Mode** on it. It restarts. Xcode has to see the
device once before the switch appears.

### 4. Build and install

1. Open `ios/StremioOffline.xcodeproj`.
2. Choose the project on the left, the target **StremioOffline**, then **Signing &
   Capabilities**, and pick your team. If Xcode says that the bundle identifier is taken,
   change it to one of your own.
3. Choose your device at the top of the window and press **Run**.

With a free Apple ID the device may ask you to trust the developer first, in **Settings →
General → VPN & Device Management**.

### 5. Sign in

Start **Stremio Offline** and type the server's address, for example
`http://192.168.1.20:8090`. Allow access to the local network when it asks. Then sign in with
your name and password, or with the code of another device.

## Updates

The app cannot update itself. After you update the server, get the new source and repeat steps
2 and 4. Your sign-in and the saved films stay.

An app installed with a free Apple ID stops opening after about 7 days, by Apple's own words,
and has to be installed again. **Think of it before a trip.** With a paid developer account it
lasts up to a year, or you can send it to your devices through [TestFlight](apple-testflight.md).

## Saving films

Choose **To device** on the page of a film or an episode. In the library you can also pick more
items or a whole folder, and from a catalogue a season, a whole show or the episodes you pick.
Libraries of Jellyfin, Emby and Plex offer the same: a title, a whole show, or more titles at once
after **Select items**. What you select stays selected when you search or sort meanwhile. Episodes the
server gives no number are left out of a whole show; save them one by one.

A small phone on a poster marks what is already in the device. **Downloads** and the window for a
whole show say how much room is left for films.

- It is the same right as saving a file to a device on the web. An administrator gives it to an
  account, and child accounts can't save.
- What the iPhone can't open as it is, an MKV for example, the server repacks on the way. The
  picture stays the same and the sound is converted when needed. Such a copy has the
  sound in your language, in your second language and in English, whichever the film has. You switch
  between them in the player. The other languages stay on the server.
- Films are saved over Wi-Fi only. **Save over mobile data too** in **Downloads** or in **Settings → General** changes that.
- A broken connection does not matter: the film goes on where it stopped, repacked ones too. It
  starts again when the source changed in the meantime or can't say how long it is, and when the film
  is put together from an online stream.
- Saving goes on with the phone locked or in another app, one film after another. The first thirty
  in the queue are ready at once. When there are more, iOS decides when the rest gets its turn, so with a whole
  long show open the app now and then. If you throw the app out of the app switcher, it stops
  and goes on when you open the app again.
- If you would rather watch it, **Keep the display on while saving** in **Settings → General** stops the display
  from turning off by itself. New in 0.9.30.
- A torrent has to be downloaded into the server's library first.

**Downloads** shows only what is still on its way. **Remove unfinished** clears that and leaves
the films you already have.

### The next episodes by themselves

New in 0.9.22. On the page of a show choose **Download show**, then **Next episodes by
themselves**, and say how many you want ahead. The app then keeps those episodes in the device:

- It starts after the place you have got to, wherever you watched. An episode seen on the
  television counts too.
- When you finish one, the next one comes. The watched one goes a day later, in case you only
  fell asleep over it.
- An episode your library has is taken from it. Anything else is found by the rules you picked.
- What you saved by hand is never removed. An episode you take out yourself does not come back.
- It looks when you open the app and every few minutes while it is open. With the app closed iOS
  lets it look now and then, at a time iOS picks, so before you leave **open the app at home**.

It is offered only for a show the catalogue knows. **Downloads** lists the shows kept this way and
turns each of them off. Episodes that are already in the device then stay. Taking out all the
unwatched episodes of a show turns it off too.

### A whole list

New in 0.9.23. Open a list, choose **Keep in this device** and say how many episodes of each show
you want ahead. Then put a film on the list on the television or on the computer, and the phone
brings it when you next open the app.

- Films come whole, shows by their next episodes. Of a long list come the first 50 films you have
  not seen and the first 20 shows, the rest as you watch.
- A film you finished or took off the list goes a day later. One you saved by hand stays.
- A film you take out of the device does not come back while it is on the list.
- **Downloads** and the page of the list turn it off. What is already in the device then stays.

### Favourites and Continue watching

New in 0.9.30. Both pages have a button with a phone, next to the one that changes the shape of the pictures.

- **Favourites** behave like a list: star a film on the television and the phone brings it.
- **Continue watching** brings the five titles you started last. What you finish, or what newer titles
  push out, goes a day later.
- A home video no catalogue knows does not come by itself. Save it by hand.
- While a media server is away, nothing goes. The phone only adds what it learns.

### A trip

New in 0.9.30. Open **Downloads** and choose **Pack for a trip**. Say how many hours you will be away and how much space
the films may take, and the app offers what you have begun, your favourites and your lists until the hours are full.

- If the planner has nothing to offer for a new trip, choose **Catalog**. Add a film to
  Favourites or a list and return to **Downloads** in the same session. The planner opens
  again with your hours, space limit and return date.
- Tick or untick any title before you confirm. What is in the device already counts, too.
- **Downloads** then shows how much of the trip is ready. Say the day of your return, and it also checks that the app
  itself will open until then.
- Nothing goes by itself. After you return, **Remove the trip** clears it in one step, or **Keep in this device** leaves
  it. What you saved by hand stays either way.

## Films the iPhone can't open by itself

New in 0.9.76. The app opens MKV and most other files with an H.264 or HEVC picture itself, so the
server only sends them. It converts nothing and writes nothing to its disk. Both the app and the
server have to be 0.9.76 or newer.

- The server still converts a film when you choose a lower quality, turn on **Boost dialogue** or
  **Even out loudness**, or when the picture is AV1 or VP9. Films from Jellyfin, Emby and Plex go
  through it too.
- When the app can't open a film, the server takes over from the same place.
- If films play badly, turn off **Settings → Playback → Open files on this device**.

Saving into the device works as before.

## Playing on a television

The app can send a film to an Apple TV or another television with AirPlay. This is new and has been tried on
one Apple TV, one Samsung television and HomePods, so it is off at first.

1. Turn on **Settings → Playback → AirPlay to a television (trial)**.
2. Start a film and tap the television in the bar of the player. If you also use our app on a
   television, AirPlay is the last row of the list.
3. Tap Apple's button and choose the television.

The phone now works as the remote: pause, moving, sound and subtitles. You can lock it. **Continue here** brings the
film back to the phone at the same place.

- A HomePod or another speaker takes only the sound. Choose it in the same list and the film goes back to the phone by
  itself, with the sound in the speaker.
- A film saved in the device plays without the server. It brings along the subtitles that are inside it.
- A film from the server brings its subtitles too, also those of addons. Subtitles that are pictures, as on a Blu-ray,
  stay behind. On a television without HDR, an HDR film with subtitles comes in ordinary colours and at most 1080p, if
  your server can convert it. The television has to reach the server.
- Protected films, live television and watching together stay in the phone.
- The next episode doesn't start by itself.

If you have our app on the television, **Play on TV** there is the better way. It has every kind of subtitles and the next episode.

## Watching without the server

What you saved is a library called **In this device**. It is the first one in **Library**, it
has a row on Home, the search finds it, and **Play** uses the copy in the device whenever there
is one. Home videos keep their folders.

- Start the app without the server and it opens the saved films by itself.
- When the server stops answering while the app is open, **Watch offline** appears under the top
  bar. After 30 seconds without the server, the app opens the saved films by itself. Without a
  network connection, it opens them after 2 seconds.
- On the saved films the app keeps checking the server. When the server answers again, it goes
  back by itself. If you chose **Watch offline** by hand, **Back to the server** appears in the top
  bar instead and waits for you.
- Both actions are also in the account menu, so you can open the saved films before a flight or go
  back when you are ready.
- A film is never interrupted by either change. Before replacing the page, the app asks it to
  finish its last save, for up to 5 seconds. If the page is busy, the app waits and asks again.
- The title, folder or list you had open stays open, if it is saved in the device.
- When the same library folder opens on both sides, you keep the search text, sort
  order and choice of tiles or rows. If the folder is missing, the filter stays behind.
- The text you typed in Search stays, and Favourites, Continue watching and Lists stay scrolled to where
  you were. New in 0.9.53.

Changing the pages by itself is new in 0.9.50.

### One server, two addresses

You may reach your server by its number at home and by its name from outside. Sign in once at
each address with the same account, and both show the same saved films, online and offline. If you
already saved films under both, they come together. A film saved twice stays once.

Switching between the addresses is still up to you, in **Settings → Account → Server address**,
and the app asks you to sign in. New in 0.9.88, and the server needs that version too.

**Continue watching** shows films and episodes you can play on this device. Changing
ratings or settings needs the server. The app remembers where you stopped.
When it reconnects, it sends your changes and checks for newer positions from other
devices. With the app from 0.9.65 and a server from 0.9.67, all accounts can check several
positions in one request. From 0.9.70 on both the app and server, the phone checks
the watched status of up to 100 titles at a time. From 0.9.71 the app reuses a complete check
when it switches back online automatically. Older servers still work.
If the server cannot confirm a status,
the phone keeps the previous mark and the time of the last complete sync.
**Remove watched** checks each title again before removing it.

**Favourites**, **Continue watching** and **Lists** still open without the server. Favourites
and Lists show the last complete copy from the server, or say that the page will be filled in
next time the app connects. A title saved in the device opens from there. Anything else stays
visible on Favourites and Lists, dimmed and marked **Not saved in this device**.

With app and server 0.9.79 or later, connect once to refresh these pages. Then open a
catalogue film or series menu in **Favourites** or **Lists** and choose **Favourites and lists**.
You can change its star or add it to or remove it from your own local lists. The phone keeps
up to 100 pending title changes per list. Child accounts and lists linked to another service
stay read-only offline.

If someone changes the same list before you reconnect, the server's copy wins for that
whole list. The next time you open the menu, the phone tells you if it dropped changes.
Favourites count as a separate list.

For downloads linked to Plex or Jellyfin, the phone also syncs your place with your
Stremio Offline account. This does not update the position in the Plex or Jellyfin app.

For a dimmed film, open the menu on its poster and choose **Download when the server is back**. The
film then waits in **Downloads** and comes by itself once the server answers and the app is open.
A film from the catalogue uses your own rules for downloads, and its card says so when no source fits them. **Downloads** also say when the device was
last matched with the server. New in 0.9.52, and the server needs that version too.

From 0.9.72, saving an episode also keeps the catalogue’s episode numbers on this device.
In **Favourites** or **Lists**, open the series menu and tap **Choose episode**. Pick a season
and one missing episode, then tap **Add to queue**. The app checks the
episode again before looking for a source. You can cancel the request in **Downloads**.

The menu appears only for catalogue series with known episodes outside the device and queue.
The phone remembers up to 1,500 entries for each of the last 24 series. Older downloads may
need another episode saved before the menu appears.

A title you match on the server only after you saved it stays dimmed in a list until the app talks to
the server again. It learns about the match within an hour, since 0.9.53.

### Checking space and removing watched films

**Downloads** shows the total playing time of the files ready on this device. A file with
two episodes counts once. Files of unknown length are counted separately. The hours in
the trip planner are an estimate of what you plan to take.

**Remove watched** checks the latest watched status for titles the server knows.
Since 0.9.64, if the check fails, the app keeps the copy and tells you how many titles
it kept. For a file with several known episodes, all must be watched. Try again when
the server is back.

To remove a copy yourself, choose **Remove from this device** on the title or select
several in **In this device**. This leaves the originals on the server.

## Before a flight

1. Open **Downloads** and check that nothing is waiting.
2. Turn on airplane mode, open the app and start one of the films.
3. If you use a free Apple ID, install the app again shortly before you leave.

## What it does not do yet

- Save a smaller version of a film.
- Notifications. The [web on the Home Screen](notifications.md) has them.
- Styled subtitles and switching quality in a saved film. It plays the way it was saved.

## When something goes wrong

| What you see | What to do |
| --- | --- |
| The app no longer opens | Its signature has run out. Repeat step 4 |
| The server cannot be reached | Enter the address with the port. In **Settings → Privacy & Security → Local Network** the app has to be allowed |
| The television shows nothing | Tap **Continue here**, then send the film again. The first try right after connecting sometimes fails |
| A film waits in Downloads | It waits for Wi-Fi, or for free space in the device |
| Without the server the app shows no films | Only the account you used last opens offline. Check online that something is in **In this device** |

[What each client can do](tv-clients.md) compares the apps function by function. How the app is
built and why is in the [specification](ios-app-spec.md).
