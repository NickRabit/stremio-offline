# iPhone and iPad app

Status: written on 2026-12-27 and chosen as the next feature. Nothing is built, and the trials in
step 0 may still change it. It answers two wishes of the owner: an app that first does everything
the web app on the Home Screen does and looks the same, and then an offline mode worked out better than in other apps, as a library that lives in the device.

## Outcome

1. **First version:** the app replaces the Home Screen web app. Same pages, words, colours
   and functions, a system player, and no function lost.
2. **Second version:** *This iPhone* and *This iPad* are libraries like any other. What is
   in them has the same page, the same buttons and the same position as on the server, and
   works on a plane, in a cellar and with the server switched off.

## What the first version is built from

| Way | For | Against |
| --- | --- | --- |
| **A. The web page in a shell**, with a native player | Quick, looks the same by itself | The page comes from the server. Offline would need a second application beside it, which is the part that matters most |
| **B. Everything native** | One application, online and offline, one look | Administration (accounts, addons, servers, rules) is large, so the first version takes longer |
| **C. Native for watching, the web for administration** | One application for everything done offline, no function lost | Two looks to keep the same; the web part needs the server |

**Decided by the owner on 2026-12-27: B.** They administer the server from the phone a lot, so
administration is native too and gets the same care as the rest.

It is built after the pages for watching, section by section. Until a section is native, its
item in the settings opens the web page inside the app, already signed in. No function is
missing on the way, and the first version is finished only when no such page is left. The
owner also decided that the offline part waits for that: the whole administration comes first.

The rules exist. `apple-tv/Core` (sources, resume, episodes, saving, search, party, phone
control) is a Swift package without any page, tested on a Mac. It gains iOS as a platform
and moves to a folder both apps share. The pages are new: the television has a rail and
focus, the phone has touch. Their model is **the web on a phone and a tablet**, not the TV app.

Minimum: iOS and iPadOS 17, which the package already needs in its tvOS form.

### Parity with the web

**The first version is a copy, as close to 1:1 as the platform allows** (the owner, 2026-12-27).
Only then is a missing thing easy to spot: whatever differs from the web is a mistake or is
written down here with its reason. The same pages, order, words, icons, colours, dialogs, empty
and failed states. Nothing is redesigned or added on the way; ideas go to the list below.

Before a page is built, its elements, states and actions are listed from the web's code. When it
is done, both are walked side by side on an iPhone and an iPad, with pictures, for an
administrator, an ordinary account and a child. The app gets its own column in
[What each client can do](tv-clients.md).

Every row of the web in [What each client can do](tv-clients.md) has to end as one of these:

| Kind | What |
| --- | --- |
| Native, the same | Home and its layout, catalogues, libraries, search with history, people, title page, sources and filters, resume, marks, favourites, lists, status, follow, save to the library, queue of downloads, Trakt, profiles and PIN, child accounts, Play on TV as the remote, watching together, ten languages |
| The same function, done by the system | Playing the picture and sound, full screen, picture in picture, AirPlay, Back by a swipe. The player's buttons and menus stay those of the web |
| Only after the copy is finished | Lock screen controls beyond the web's, sharing a title, opening a link to a title in the app, a second screen, everything offline |
| Native, laid out for a phone | Administration: accounts and rights, addons, media servers, libraries, download and source rules, backup, statistics, diagnostics, identifying, renaming, moving and deleting files |
| Changed | Notifications: Web Push belongs to the web app, so the app needs Apple's push with the same events and choices. The paid account allows it. The server signs it with a key of that account, which is stored like other secrets and never in the repository. How other people's servers could send it is open; ntfy works for everybody |
| To decide in the trial | Styled ASS subtitles: the web draws them itself, the system player does not |

The iPad has the web's wide layout and its keyboard shortcuts.

### What is laid down at once

Putting things off must not mean doing them twice. These parts nobody sees are therefore built
for the offline part from the first page:

- Pages read from the app's own data, which the server refreshes, never straight from an answer.
- A title has a list of copies and a copy knows where it is, so the device is one more place.
- Positions, marks and list changes go through one queue, each with its identifier and time.
- The player takes a file from an address or from the device, and its engine can be exchanged.
- Everything kept is kept per account and server.

Sharing a title, links into the app and a second screen need no such preparation. They can
wait at no cost.

## What others do offline

From a short search on 2026-12-27. These are mostly reports of users, not our own tests.

| What people run into | Where | What it means for us |
| --- | --- | --- |
| Downloads wait in a queue and nobody says why | [Plex](https://forums.plex.tv/t/downloads-on-ipad-stuck-queued-state/915281) | Every waiting item names its reason |
| "Complete", but the film does not play offline | [Plex](https://forums.plex.tv/t/all-downloads-fail/913500) | "Ready" is said only after the file was opened on the device |
| The app hangs on a black screen without a network | [Plex](https://forums.plex.tv/t/offline-access-to-downloads-plex-ios-app-crashes/933533) | The app starts from its own data and never waits for the server |
| Only the first of several episodes downloads | [Infuse](https://community.firecore.com/t/native-background-download-doesn-t-support-multiple-items/60518) | A season is one order with its own queue |
| Keeping the next episodes on the device is a request | [Infuse](https://community.firecore.com/t/background-sync-download-last-unseen/18622) | Rules that keep content on the device are the heart of the design |
| The position from the server overwrote the one from the plane | [Infuse with Jellyfin](https://community.firecore.com/t/sync-offline-watch-progress-of-downloaded-content-to-jellyfin/51353) | What happened later wins, not what arrived later |

Some newer apps for Jellyfin advertise positions that sync after a trip and whole seasons at
once, so those two are the minimum, not an advantage.

## The device as a library

*This iPhone* stands in Library beside the libraries of the server.

- **One title, more copies.** A copy in the device is one more source of the title. The title
  page, the marks and the position are the same; the sources panel lists the copy as *In this
  iPhone*. *Play* prefers it whenever it is there, also at home.
- **A small sign on the card** says that a title is in the device, whole or partly (*3 of 8*).
- **The library itself** is browsed like the others: films, series, seasons, sorting, search,
  Play random, and what takes how much space.
- **Without the server** the app keeps its shape. Home shows Continue watching, what comes
  next, new in the device, and those of the account's lists that have something here. Titles
  that are not here stay visible in lists, greyed out, with *Get it when online*.
- **Search** offline looks through the device and says so.

### What travels with a film

Everything its page and the player need: names and descriptions in the account's language,
pictures, people, ratings, episodes of the season, chapters, intro and credits, all wanted
subtitles as separate files, and the position. Related titles and trailers do not.

## Getting content into the device

### 1. By hand

*To this iPhone* on a film, an episode, a season, a series, a folder or a list. A panel asks
only when it has to: quality, languages of sound and subtitles, and how much space it takes and
leaves. The answers are remembered.

### 2. Keep offline

A rule instead of a list of files. The app fills it on Wi-Fi and cleans up after itself.

| Rule | Example |
| --- | --- |
| Next episodes of a series | Always the next 3 unwatched; a watched one goes away and another comes |
| Continue watching | What was started, up to 5 titles |
| A list or Favourites | Everything in the list *For the train*, new titles too |
| A folder or a library | The folder *Fairy tales* on the children's iPad |

A list is the simplest way to **make chosen content available offline**: put a title on it on
any device, the phone fetches it by itself.

### 3. A trip

*I leave on Friday, 9 hours, at most 40 GB.* The app offers a mix from Continue watching, next
episodes and lists, shows hours and gigabytes, and lets the person change it. The server
prepares smaller copies ahead, the phone fetches them at night on a charger and says **Ready
for the trip**, or what is missing and why. The trip can be removed whole after the return.

### 4. From elsewhere

*Send to iPhone* on the web or the TV puts the title into the phone's queue. A parent can do the
same for a child's device on their server. The phone fetches it when it next wakes the app.

### Quality

| Choice | What the server does |
| --- | --- |
| **Original** | Hands over the file as it is. No conversion and nothing written to the NAS |
| **For this device** (default) | The original when the device can play it; otherwise repacked to MP4 without touching the picture, with sound it cannot play converted |
| **Smaller** | 1080p or 720p with a size told in advance |

The system player cannot open MKV, so with it most of a library has to be repacked first. An
engine that opens MKV itself, [tried on a Mac for Apple TV](apple-tv-spec.md#an-embedded-engine),
would make *Original* the default: the server would have nothing to prepare.
**That trial comes before the design of the server part.**

### Where it comes from

The library of the server and media servers, when the account may save to a device. A source of
an addon passes through the server like today. A source that is only a playlist has no size
and cannot be resumed, so it is saved to the library first, or not offered.

## Downloading that can be trusted

- The system does the transfer (a background `URLSession`), so it goes on with the app closed or
  the phone locked. It stops when a person throws the app out of the app switcher; the app then
  picks it up on the next start.
- A break never starts from zero. The rest is asked for by range and the version is compared.
- States: *Waiting* (for Wi-Fi, a charger, space, the server, or its turn), *Preparing on the
  server*, *Downloading*, *Checking*, *Ready*, *Failed*, always with the reason and one button.
- *Checking* compares the size and opens the file with the player, including the chosen sound and
  subtitles. Only then it is *Ready*.
- Mobile data only when allowed, with a limit; Low Data Mode is respected.
- Episodes come in order, so an unfinished season is already good for watching.

### Space

- One limit for the device, for example 50 GB, and always some space left for the system.
- Watched items go away at once, after a day, or never. Kept by hand means kept.
- Nothing half watched is removed without asking, and nothing before its position reached the server.
- Files are left out of the iCloud backup.

## What happened offline is not lost

The device writes down each event with the time it happened: a position, finished, a mark, a
favourite, a list, a status. When the server answers, they are sent together.

- Each event has an identifier, so sending it twice changes nothing.
- For a position, the later time of watching wins. A film finished on the plane stays finished
  even when the TV at home was at an earlier place.
- A mark taken away by hand wins over an older finished one.
- A device with a wrong clock is corrected by the difference from the server's clock; an event
  is never from the future.
- When both places moved a lot, the page offers both: *Go on at 0:42 (this iPhone)* or *1:10 (TV)*.
- Trakt gets the real time of watching.

## Accounts, children and rights

- The app opens offline with the account used last. Another account needs to have been here
  and to have something in the device. A PIN is checked in the device, with growing pauses
  after wrong tries.
- Each account sees its own content. The same file used by two accounts is stored once.
- A child sees only what is meant for the child, also offline. A parent's downloads do not show.
- The existing right *save to a device* decides who may do it. Taking it away, or closing a
  library, removes the content at the next contact with the server. A device that never connects
  cannot be reached. An administrator may set that content of a library expires after some days
  without contact; at first there is no limit.
- A title deleted on the server stays in the device, and its page says so.
- Files are encrypted by the system until the phone is unlocked for the first time after a restart, so
  a night's download can go on with the screen locked. Signing out asks whether to remove them.

## Without a server

- The app draws its first page from its own data within two seconds, whatever the network does.
  The server is asked behind it.
- *Offline* is a quiet line, not an error. It tells *no network* from *the server does not answer*.
- Two addresses, at home and away. The app tries both, and makes sure it talks to its own server,
  not to the sign-in page of a hotel.
- Coming back online changes nothing under the finger: the film goes on from the device.
- Skip intro, next episode, sleep timer, speed and subtitles work. When the next episode is not
  here, the player says so and offers the next one that is.
- Not offline: catalogues, sources of addons, watching together, Play on TV, administration.

## What the server needs

What is there today: `POST /api/device-download` gives a link that the transfer can resume by
range, the right to save to a device is checked with every use, and transfers are listed.

What is missing:

| Need | Why |
| --- | --- |
| **An order that lasts.** Bound to the device, valid for days, surviving a restart of the server | Today's link lasts a day at most, lives in memory and belongs to one sign-in. A restart of the server ends it |
| **Preparation in advance**, one at a time, with progress, a size and an end | Today a conversion exists only while somebody watches |
| **Everything of a title in one answer**: descriptions, pictures, segments, subtitles as files | The page has to work without another question |
| **A version of a file** (size and time, or a checksum) | So that two halves of different files are never joined |
| **Events with the time they happened**, many at once, safe to repeat | `POST /api/progress` stamps the time it arrived, so a week-old position would beat yesterday's |
| **Rules and orders of a device** stored with the account | *Send to iPhone*, a trip prepared ahead, an overview in Downloads |

Originals are read straight from the library. Only prepared copies take space on the NAS: they
have a limit and are deleted once the device has them. Older servers simply do not offer it.
The contract is not for Apple only; an Android phone or tablet could use the same one.

## Installing it

The owner counts on a paid developer account (99 USD a year) and TestFlight (2026-12-27). They
open the account themselves. It serves the Apple TV app as well.

- **TestFlight** delivers updates by itself. A build stops opening 90 days after it was uploaded, so
  a new one has to come in time, and the app warns before a trip when its build would end during it.
- People with a role in the account get builds at once. Others can be invited too, but Apple
  reviews the first build for them.
- **An installation straight from the Mac** with the paid account lasts up to a year. It is the
  fallback for a long time without a connection.

The App Store is a question of its own and is not planned here.

## Steps

0. **Trials on a real iPhone, nothing kept:** a 10 GB file fetched at night with the phone locked and
   the Wi-Fi cut; the MKV engine with the battery watched; the look of one page beside the web.
   They decide the engine, the default quality and the server part.
1. **The app as the web, 1:1:** shared package, sign-in, Home, title, player; then the remaining
   pages; then administration, the sections used most on a phone first. Done when no web page is
   left inside, the comparison with the web has no unexplained gap and the owner deletes the
   Home Screen icon.
2. **The device library:** download by hand, start without a server, playing, events sent after
   the return. The smallest offline that is already better than the others.
3. **It fills itself:** Keep offline, space, Send to iPhone.
4. **Trips** and preparation on the server ahead of time.
5. **Later, if wanted:** films from the Files app or a USB disk as part of the device library,
   sending a film from one device to another without a server, widgets, Android.

## How offline is proven

Each has to pass on a real iPhone and an iPad, not only in the simulator:

1. Airplane mode, the app killed, a cold start: Home within two seconds, a film plays.
2. A season ordered in the evening, the phone locked, the Wi-Fi off for ten minutes: complete in the
   morning, nothing fetched twice.
3. The server restarted during a download and during a preparation.
4. An episode finished on a plane while the TV at home moved the same series; both orders of return.
5. The space runs out in the middle of a download.
6. A right taken away while the device is offline, then online again.
7. A child account offline finds nothing of the parent's.
8. The network of a hotel that answers everything with its own page.
9. Every item called *Ready* plays, with its sound and subtitles, in airplane mode.

## Open for the owner

| Question | Proposed answer |
| --- | --- |
| Which parts of administration are used most on the phone? They come first | Downloads and rules, addons, files, accounts |
| Default quality | For this device, never a smaller picture by itself |
| May an ordinary account save to a device? | As today, by the right an administrator gives |
| What happens to watched items | They go away after a day, except those kept by hand |
