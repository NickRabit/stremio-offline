# iPhone and iPad app

Status: written on 2026-12-27 and chosen as the next feature. The first of twelve slices is built:
the app signs in by itself and shows the web's pages between its own bars. It has been tried in the
simulator only, and the trials in step 0 may still change the rest. It answers two wishes of the owner: an app that first does everything
the web app on the Home Screen does and looks the same, and then an offline mode worked out
better than in other apps, as a library that lives in the device.

On 2026-12-28 the owner changed the order: the offline part comes first, built from as much shared
code as possible, and pages that need the server anyway may stay the web's. How it is built is in
[The pocket](#the-pocket); it replaces what the older sections say about native pages.

See the [technical analysis](ios-app-analysis.md) for what the current clients and server
can do, the proposed contracts and the tests that decide the open questions.

See the [native playback trial](ios-native-player-spec.md) for what a native player would bring on iPhone and iPad,
what was measured and why the web player stays.

## Outcome

1. **First version:** the app replaces the Home Screen web app. Same pages, words, colours
   and functions, a player with system integration, and no function lost.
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

The rules for watching exist. `apple-core` (sources, resume, episodes, saving, search, party, phone
control) is a Swift package without any page, tested on a Mac. It gains iOS as a platform
and moves to a folder both apps share. The pages are new: the television has a rail and
focus, the phone has touch. Their model is **the web on a phone and a tablet**, not the TV app.

The minimum is iOS and iPadOS 17.4, because of the engine that opens MKV. The TV app needs tvOS 17.4
for the same reason.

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
| Changed | Notifications: Web Push belongs to the web app, so the app needs Apple's push with the same events and choices. The owner's server can send through APNs. Other installations need their own delivery plan. Keep ntfy available and record any gap in notification parity |
| To decide in the trial | Styled ASS subtitles: the web draws them itself, the system player does not |

The iPad has the web's wide layout and its keyboard shortcuts.

### The web page inside the app

Until a page is native, one web view shows the web's own. The web knows the app by
`StremioOfflinePhone/` or `StremioOfflinePad/` in the User-Agent. It then hides its bars but keeps
their room, and the app draws its own in the same place with the same measures. When you change
the size of a bar on the web, change it in `ios/App/Pages/Frame.swift` too.

The web says what the bars should show through the message handler `stremioOffline`. The messages are in
`web/src/embedded.ts`:

| Message | Says |
| --- | --- |
| `session` | The account, its picture or its rights changed, or it signed out |
| `language` | The person chose another language |
| `frame` | The lit destination, the numbers beside downloads and following, the size of the interface |
| `fold` | The top bar slid away or came back with the scrolling |
| `unreachable` | A request found no server. The app asks for the server at once instead of at its next round, and offers what is in the device within a few seconds |
| `cover` | A player, a dialog or a question lies over the page, so the bars give way |

The app opens a page with `?open=…` when the web starts and with the event `stremio-offline-open` when it
runs. `web/src/open-address.ts` lists the addresses. An address can only open a page, never do
anything on it.
The page takes the event for a tap of the viewer and adds a step to go Back to, so the app
sends it only after a tap on its bars or menus.

Known gap: the app sends its session to the saved address without checking first that the server
there is still the same one, as the web on the Home Screen does too. In a foreign network another
device can have that address. The check needs [work on the server](ios-app-analysis.md) and belongs
before the first version is used away from home over plain HTTP.

### What is laid down at once

Putting things off must not mean doing them twice. These parts nobody sees are therefore built
for the offline part from the first page:

- Watching pages read local data refreshed by the server. Administration needs a live session.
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
- An account with a banner on Home has it without the server too, made of what is in the device: one slide for a film and
  one for a show. It needs two titles with a wide picture.

### What travels with a film

Everything its page and the player need: names and descriptions in the account's language,
pictures, people, ratings, episodes of the season, chapters, intro and credits, all wanted
subtitles as separate files, and the position. Related titles and trailers do not.

## The pocket

What the app keeps in the device is called the pocket in the code. The rule behind it: **offline
looks the same as online, with only the saved titles in it**, not a separate list of downloads.

- The app carries the same built web client that the server serves (`ios/take_web.sh`). Without a
  server it opens that copy at `pocket://phone`. `PocketScheme` hands every request to `PocketServer`, a small server in
  Swift that answers `/api` from what is kept. There is one set of pages to maintain.
- `PocketStore` keeps the titles of one account of one server in its own folder. Another account, or another
  server, never sees them. The folder is left out of the iCloud backup.
- One server at two addresses, for example at home and from outside, has one folder (`PocketAddresses`). `GET
  /api/auth/me` names the server by `serverId`, a random value kept with its data and told only to somebody signed in.
  When the same account of the same server turns up under another address, the folder of the other one is joined to
  this one, with its films, unsent places, unsent stars and list changes, rules, lists and trip, and `addresses.json` leads both addresses there, also
  without a server. Of the same film saved twice the playable copy stays, and it is the person's own when either of them was. A transfer that began at the other address
  and stands still for two minutes, a conversion for fifteen, starts anew at this one when this one answers. Each address still has its own sign-in. A test
  instance (`TEST_INSTANCE=1`) has an identifier of its own, because it runs on a copy of another server's data.
- The session says `pocket: true`. The web then shows Home, Library, Downloads and the search, and leaves out what needs the server.
- `PocketKeeper` saves titles: what the pages show of a title, its pictures and subtitles first, then
  the file, carried by the system even with the phone locked. A title is *Ready* only after the file was opened and its
  length checked.
- A film from the library that nobody knew when it was saved is asked for again at a comparison, once an hour at most.
  When the server has matched it since, its place and mark move from the file's key to the title's (since 0.9.53).
- A film or an episode saved from a catalogue is filed as if it had been saved into the server's library, so the
  same library pages show it.
- Files the system player cannot open are repacked **on the way** by the server (`fit: "apple"` of
  `POST /api/device-download`): the picture is copied, the sound converted when needed, text subtitles
  go inside. Nothing is written on the server. The copy is promised a length a little above what it takes
  and filled up to it with a box players skip, because the system resumes only a file of a known length; the
  phone cuts the filling off. FFmpeg gives the same bytes for the same source, so a later request goes on in the
  middle: from the same process for three minutes after a cut, then from a new one that skips to that place.
  A playlist has no length to go by and starts again.
- A file that does not name the language of its sound takes the one its source's listing names, as when it is played
  from the server. Without that a film in the viewer's language would start with subtitles.
- When the listing does not name it either, the copy takes what the viewer said about that sound on the server (`said`
  on the track). Said in the app without a server, it is kept with the film in the device and not sent to the server.
- The queue goes on without a window: when files come, and now and then when iOS allows a refresh, the app opens the
  account used last, takes them in and hands over what is next. It asks not to be put to sleep until that is done.
- Films come over Wi-Fi only until mobile data are allowed under the list on the Downloads page or in the *General* settings. The system keeps the
  permission a transfer started with, so a change starts the affected ones anew.
- Some sites now and then hand out only the first minute or two of a film, with the length of the whole one in its
  header. The server counts the pictures and the sound frames of an MP4 (`isExcerpt` in `probe.ts`) and passes such a
  source over, for devices, the library and playback by rules alike. A film already in the phone is not looked at again.
- The server looks at the chosen source before it hands it to the device, and a real size outside the rule's range
  passes it over like a film the device cannot play. A playlist and a source that does not tell its size are not judged.
  The title fails with *no matching source* after five unsuitable sources, or when none is left or the time runs out.
- A switch in the *General* settings, off by default, keeps the display on while a film comes and the app is open. It
  lets go two minutes after the last piece came. The Lock button always wins, and the transfer goes on anyway. The app
  sleeps until something changes or those two minutes are over, instead of looking every few seconds.
- The size of a film on its way is what the transfer says. Until then it is the guess of the server, and one that turns out too small is not shown.
- What was watched is written down with its time and sent through `POST /api/progress/offline` when the server answers.
  The device sends its clock too, and a clock that is off by a minute or more is corrected by the difference.
- Removing a title deletes its whole folder. Every start also clears what no title owns. It works without a server too.

### A library, not a list of downloads

What is in the device is a library of its own, *In this device*, also with the server running. Downloads is only the
queue: a finished title leaves it, and *Remove unfinished* leaves what is already saved. *Remove watched* takes out, after
one question, every saved title that was played to its end here or is marked as watched on the server. The app asks the
server for the marks once more right before, so that a mark taken back keeps the film.

- It is the first library in Library, a row on Home, an answer of the search and the first source on the page of a title
  that is here, so *Play* takes the copy in the device.
- It is one library, the same with and without a server. Films and shows stand side by side whatever library or folder of
  the server they came from, and a show opens straight on its page. Home videos, which have no title in a catalogue,
  keep their folders.
- *Watch offline* in the account menu opens the saved films while the server still answers, for example before a
  flight. That is a choice by hand: the app stays on the saved films until *Back to the server* is chosen.
- *Change server* is in *Settings → Account* on the web's own page, next to the server address. The app announces it
  to the page with `window.stremioOfflineApp`, so a browser and an older app never show the button. Looking at another
  server changes nothing of the current one, and going back returns to the account that was active.
- *Back to the server* in the top bar leads back as soon as the server answers again.
- What was watched without a server is sent by itself once it answers. Nobody has to open anything, and a film that
  plays goes on.
- When the server stops answering while the app is open, the first failed check offers *Watch offline* in a strip under
  the top bar. After 30 seconds without an answer the app opens the saved films by itself. With no network path it does
  so after 2 seconds. A change of the connection, such as airplane mode, is noticed at once. A page that finds no server
  tells the app, which asks for the server itself, so the offer is there within a few seconds. A page that takes long to open offers it as well. An answer of a proxy
  without the server behind it, or the sign-in page of a hotel, counts as no server and never signs anybody out.
- On the saved films the app keeps checking the server. When an ordinary change has opened them, a verified server
  opens the server pages by itself. A refusal also ends the stay, including one chosen by hand. After a choice by hand,
  a verified server offers *Back to the server* and does not switch until it is chosen.
- A film is never interrupted by either change. Before a shown frame is replaced, the app asks its page
  `stremioOfflineLeave()`, for at most 5 seconds. A player, or an answer of `busy`, holds the change. While a page is
  busy, the app asks again whenever the cover changes and every 10 seconds until it is free and no player is open. A page
  from an older server has no such function and is held only by the player.
- A last place in a film that the server did not take, because it was already gone or did not answer within 4 seconds,
  waits in the device and is sent when the server answers. A place in a film of a connected media server is not kept
  this way.
- When the server says that the session belongs to somebody else, the saved films stay closed until it knows the account
  again, also when it falls silent meanwhile.
- A change that was being prepared when the app went to the background starts anew when it comes back. When the page of
  the saved films does not come, the app tries again after 30 seconds.
- The arriving page loads in a hidden frame with the last place as its address. It is shown only after the page names the
  right account and says `placed`; if `placed` does not come within 3 seconds after the session, that is enough. An
  arrival that does not settle within 15 seconds, or fails, leaves the shown page alone. Messages and cookies from a
  browser whose session is neither shown nor arriving are ignored.
- A start opens the saved films by itself after 2 seconds without any answer. A server that did answer and is only slow
  gets 10 seconds more. When that server answers, the automatically opened device returns to it by itself.
- The strip after an automatic change says *You are offline* or *Back on the server* and disappears after 4 seconds or
  when it is dismissed. It never covers a player.
- Pages open at their last place. Since 0.9.53, the typed Search text is carried over and the search runs with it.
  Favourites, Continue watching and Lists, also inside an open list, return to their scroll position. Other pages do
  not carry their scroll position, and nothing is carried while a detail, player or dialog is open. The open list and
  the Continue watching or Favourites filter are part of the place. Lists keep their sorting on the server, so sorting
  is not lost. Other filters are not carried over.
- Posters show a mark when the title is in the device (`HereMark`). A title is recognised by its catalogue id, and one
  from a media server also by its library and item there (`remote`, `remoteShow` in the app's list).
- A media server's title that no catalogue knows lies in the device like a home video: a folder named after it, without
  a catalogue page.
- Home keeps the room of the device's row from the last visit until the app says what it holds, and a row that turns up
  above the screen does not move what is on it.
- A star, a status and a rating belong to the title on the server, also when the title is opened in the device's library.
  They are not offered without the server, and a file nobody knows the title of has no star there.
- Its paths and ids start with `--this-device--` (`DEVICE_ROOT` in `web/src/device-library.ts`, `PocketShelf.mark` in
  Swift). `api.ts` hands a request that speaks of them to the app instead of the server, and `PocketShelf` answers it
  with the same `PocketServer` as without a server.
- Pictures and films load from `pocket://phone`. The page's security policy allows that address only to the app.
- The position and the marks belong to the title, not to the copy, and reach the server under the server's own key.
  Removing a film while it plays does not lose the place.
- A place moved on another device is read before a film becomes ready and again before it starts, for five seconds at
  most. What was watched here and not sent yet wins.
- When the server's search fails, what is in the device is still found.
- A page that changed its account gets nothing of the previous account's titles.
  Accounts are told apart by their ids. When the page brings another session, the films belong to nobody
  until the server says whose it is, so an app closed in between opens none of them.

A file added this way has no styled subtitles and no choice of quality: it plays as it was saved.

### What can be saved

More titles can be saved at once: chosen items and folders of the library, a season, a whole show or picked episodes,
chosen titles of a media server, and a season or a show from a catalogue, whose sources are then chosen by the rules, as
for the server's library. A show opened in a media server's library takes only the episodes that library has, unless the
rules are chosen instead. A torrent has to
be in the server's library first. A show from a catalogue is limited by the right to save to a device, as a film is.

Only the account used last opens without a server, and child accounts cannot save, as before.
Not in it yet: rules for folders, smaller copies, and removal
after a right was taken away.

### The next episodes of a show

The first of the rules below, for a show the catalogue knows.

- The server decides what comes next, `GET /api/device-next/<show>?count=&profile=`: the released
  episodes after the furthest watched place under any id of the show, without specials and without
  those marked as watched one by one. An episode the library has carries its path. The answer names
  the newest revision of the rules, because rules change under the same name. A listing without
  episodes is an error, so an add-on that is away never empties the device.
- The app keeps the rule in `rules.json` of the account and marks every title it brought. It asks
  when it meets the server, after something watched here was sent, and every ten minutes while it
  is open.
- A watched episode goes 24 hours after its end, or after it was last played. Only marked titles
  go. One asked for by hand loses the mark, one removed by hand is remembered and not fetched again.
- An episode is known by its show, season and number, not by its file. One that is here from another
  source, in another version or saved by hand is not fetched again, also when the show goes by more ids.
- What the person asked for is theirs whatever the rule does with it later. One taken out by hand does not
  come back, and neither does the other episode of the same file. Once it was watched it is no longer remembered:
  a show started again is brought whole.
- An episode that was opened or finished out of turn moves the place. What lies before it stays here until it is finished or marked.
- An episode no source was found for rests for six hours, one that did not fit for one hour. Other failures rest
  six hours and then twice as long each time, a week at the most, and a file this device cannot play rests for a week.
- Two episodes in one file leave together.
- The web shows it only when the app says it can do it (the event `stremio-offline-pocket-next`).

### A list

Every film of a list, and the next episodes of each of its shows. The switch is on the page of the list.

- `GET /api/device-list/<list>?profile=` names all titles the account sees on the list, with their other ids and
  whether a film was watched. It marks as wanted the first 50 films nobody watched and the first 20 shows;
  the rest comes as those are watched. A film the library has carries its path.
- The app keeps the list in `lists.json` of the account. Each show gets a rule of its own in `rules.json`
  that names the list, and from there it goes like any other show.
- A film goes a day after it was watched or taken off the list, or after it was last played. One put back in time
  stays. What is still on its way does not come. A show taken off the list leaves with its episodes after a day.
- A show the person asked for keeps its own number of episodes and rules, and the list never ends it. A title on two lists
  stays while one of them has it.
- A film taken out by hand, and a show stopped by hand, do not come back while they stay on the list,
  also when the number of episodes or the rules change. Once watched, a title is no longer remembered. To have them
  again at once, stop the list and keep it anew.
- The page asks for the list before it hands it to the app, so an account that may not save to a device is told at once.
- When the list is stopped, deleted or no longer shared, what is ready stays as if it was saved by hand.
  Any other error or an answer without titles changes nothing.
- The web shows it only when the app says it can do it (the event `stremio-offline-pocket-lists`).

### Favourites and Continue watching

They are lists with a fixed name, `favorites` and `resume`, in the same route, the same `lists.json` and by the same rules.
What differs:

- The answer has no name. The web names them in the language of the page.
- Favourites are the stars of the catalogue, of the library and of media servers. Continue watching is its first five
  titles, and a film there is wanted also when it was once watched to the end.
- A title that appears more than once, also under another id, is one. A file bound to no title is left out.
- When a media server did not answer, or not everything could be read, the answer says `partial`. The app then only adds.
  What is missing does not go, and what was taken out by hand is not forgotten.

### A trip

A choice of titles packed once, for a number of hours and at most so many gigabytes, that goes as a whole after the
return. There is one trip at a time for an account on a server. **Downloads** packs it, shows how much of it is here and removes it.

What is offered:

- `GET /api/device-trip?profile=` names what the account could take, in the order of worth: what it has begun, its
  stars, then its own lists and the shared ones it pinned. A title appears once, under the first of them, with every id it goes by. Films already
  watched are left out, except those begun once more. A show comes with its next released episodes, ten at the most.
- Each film and episode says how many minutes it takes, when that is known. One the library has carries its path and its size.
- The answer is bounded: 30 films, 12 shows, 5 lists. `partial` says that a media server did not answer. The page tells it, and nothing is
  ever removed by this answer.
- Not offered: home videos, titles no catalogue knows, and episodes before the place the account has got to.

The choice is made on the page, not by the app:

- The person says the hours and the gigabytes, and if they like the day of the return. The page goes through the titles from the top and ticks a
  film, or up to three episodes of a show. When hours are left, it goes through the shows again for the rest of their episodes. It
  skips what would not fit into the gigabytes and stops with the title that fills the hours.
- The size of what is not in the library is a guess from its minutes and the chosen rules, and the page calls it one.
  A title without known minutes counts as 100 minutes for a film and 45 for an episode, and the sum then says *about*.
- Every title can be ticked or not, and of a show any number of episodes from the next one on. The sum changes at once. Two episodes in one file count to the gigabytes once. Once the person changed
  the choice, other hours or gigabytes only change what the sum is compared with.
- What is in the device already is marked, counts to the hours and not to the gigabytes, and is a part of the trip.

Belonging to the trip and owning a title are two things:

- The message `trip` brings `{ until?, bytes, items }`. Each item has its type, all its ids, season and episode, minutes and the same request as in `keep`.
  `trip.json` of the account holds these items, not the ids of downloads: a download may be replaced, become a file of the library, or stand for
  two episodes, and is still found by the ids or the path. A second message adds items and replaces the limit and the day.
- `trip.json` is written before anything is queued. An item without a download is queued again when the app starts.
- A title the trip fetched is marked with the owner `trip`. One that was here before keeps its owner and is only counted.
- While the trip lasts nothing of it goes by itself. When a list or a show would let such a title go, or is stopped while the title is on its way,
  the trip becomes its owner. When a list or a show wants a title the trip owns, it becomes the owner. Whoever asks for it by hand owns it for good.
- A title taken out by hand leaves the trip, and the last one ends it.

Fetching:

- Titles come in the order of the page, a show from its first episode, by the usual rules for Wi-Fi, space and tries.
- The limit counts the real sizes of what the trip owns and has not failed. A title whose size becomes known and does not fit is not fetched and says
  *No longer fits into the trip*. The next one is tried at once. A size the server cannot tell counts when the file is here.
- A lower limit than what is here already deletes nothing, and nothing more comes.

What the card says:

- How many of the titles are ready, their hours and their size. It opens into the list of them with the state of each and the reason of a failure.
- *All titles are ready* needs at least one, and a ready file for every one of them.
- *Ready for the trip* needs a day of return too, and an app that opens until the end of that day. That is read from its signing
  profile, or for TestFlight counted as 90 days from the build. When the app stops opening sooner, or it is not known, the card says that instead.
- After the day of the return it says that the trip is over. Nothing goes by itself. **Remove** takes out what the trip owns, also without the server, and never touches
  what a list, a show or the person owns. **Keep** leaves what is ready as if saved by hand and drops the rest. Both end the trip.
- The event `stremio-offline-pocket-trip` tells the page `null` or `{ until?, bytes, opensUntil?, items }`, each item with its state, reason, size and the id of its
  download. A page that never hears it does not offer trips. An app with nothing in it offers one as well.
- Without the server the card is there with everything but **Add**.

Not in it: smaller copies made by the server, a day of departure, sharing a trip between devices.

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
| A folder or a library | The folder *Fairy tales* on an iPad that a parent manages |

A list is the simplest way to **make chosen content available offline**: put a title on it on
any device and the phone finds it when the app next runs. Opening the app checks at once.

### 3. A trip

*Nine hours, at most 40 GB.* The app offers a mix from Continue watching, Favourites and lists, shows hours and gigabytes, and lets the
person change it. [How it works](#a-trip). Later the server could prepare smaller copies ahead.

### 4. From elsewhere

*Send to iPhone* on the web or the TV puts the title into the phone's queue. The app checks the
queue when it next runs. Sending to a child's profile needs the separate decision below.

### Quality

| Choice | What the server does |
| --- | --- |
| **Original** | Hands over the file as it is. No conversion and nothing written to the NAS |
| **For this device** (default) | The original when the device can play it; repack compatible video to MP4 and convert unsupported audio. If video needs conversion, ask first or explain why this file is unavailable |
| **Smaller** | 1080p or 720p with a size told in advance |

With the system player, MKV files need preparation. An
engine that opens MKV itself, [tried on a Mac for Apple TV](apple-tv-spec.md#an-embedded-engine),
could let *For this device* use the original more often. Check each file and its selected tracks.
**That trial comes before the design of the server part.**

### Where it comes from

The library of the server and media servers, when the account may save to a device. A source of
an addon passes through the server like today. The current server assembles a playlist as it sends it.
Save it to the library first or leave it out of offline choices.

## Downloading that can be trusted

- The system does the transfer (a background `URLSession`), so it goes on with the app closed or
  the phone locked. It stops when a person throws the app out of the app switcher; the app then
  picks it up on the next start.
- Resume when the same bytes and local partial data are available. If either is lost, explain
  why a new transfer is needed. Count wasted bytes against the data limit. Never join versions.
- States: *Waiting* (for Wi-Fi, a charger, space, the server, or its turn), *Preparing on the
  server*, *Downloading*, *Checking*, *Ready*, *Failed*, always with the reason and one button.
- *Checking* compares the size and plays samples locally, including a seek and the chosen
  sound and subtitles. The page and the player must need no network requests. Only then it is *Ready*.
- Mobile data only when allowed, with a limit; Low Data Mode is respected.
- Request earlier episodes first. Show which episodes can already play while the rest download.

### Space

- One limit for the device, for example 50 GB, and always some space left for the system.
- Watched items go away at once, after a day, or never. Kept by hand means kept.
- Automatic cleanup skips unfinished plays and changes awaiting sync. Revocation blocks access
  immediately on receipt, even for pinned items. Keep pending events separate from media.
- Files are left out of the iCloud backup.

## What happened offline is not lost

The device writes down each event with the time it happened: a position, finished, a mark, a
favourite, a list, a status. When the server answers, they are sent together.

- Each event has an identifier, so sending it twice changes nothing.
- For comparable positions, the later time of watching wins. A film finished on the plane stays finished
  even when the TV at home was at an earlier place.
- A mark taken away by hand wins over an older finished one.
- Use server time samples and the order on each device. If the clock changed and the order
  across devices is uncertain, keep both choices. A future date cannot win by itself.
- When two sessions diverge and neither saw the other's change, offer both before overwriting
  either: *Go on at 0:42 (this iPhone)* or *1:10 (TV)*.
- Send confirmed plays to Trakt with their original watch time when known. Flag uncertain times.

## Accounts, children and rights

- The app opens offline with the account used last. Another account needs to have been here
  and to have something in the device. A PIN is checked in the device, with growing pauses
  after wrong tries.
- Each account sees its own content. Share identical files only when each account has its own access grant.
- [Child accounts](users.md) cannot save, even with the download right. They cannot inherit
  a parent's files. Until a separate parent-managed grant is approved, keep child profiles
  locked to their existing restrictions offline. Show a child-safe empty page if necessary.
- The existing right *save to a device* decides who may do it. Taking it away, or closing a
  library, removes the content at the next contact with the server. A device that never connects
  cannot be reached. An administrator may set that content of a library expires after some days
  without contact; at first there is no limit.
- A deleted title stays only if the server confirms the account may keep that copy.
  A missing title alone cannot distinguish deletion from lost access.
- Files are encrypted by the system until the phone is unlocked for the first time after a restart, so
  a night's download can go on with the screen locked. Signing out asks whether to remove them.

## Without a server

- The app draws its first page from its own data within two seconds, whatever the network does.
  The server is asked behind it.
- Continue watching, Favourites and Lists stay in the pocket. Continue watching reaches
  past the 20 cards on Home, with the same film and series filters and paging as the server.
  Favourites and lists show what the pages draw, and each title that is here says which file
  or show folder to open, and takes the device's own picture when the copy has none. A title that
  is not here keeps its place and shows the usual placeholder.
- A list opens only when its items were copied. Otherwise the place falls back to Lists. The side bar puts Continue watching, Favourites and Lists after
  Library, and More contains them. A child account keeps the server's child pages and gains
  only Downloads; it does not get Lists.
- A complete copy with a membership revision lets an adult change catalogue stars and
  membership in their own local lists. The device saves the desired state of up to 100 titles
  per collection. Undo removes a pending change. The server checks the revision under the
  write lock. A conflict keeps the whole server collection. The phone keeps local changes
  visible until it reads a fresh copy. A matching result after a lost reply needs no warning.
- A download bound to a media server carries the library, item and stable progress key.
  The phone checks up to 100 bound positions per request. A transient provider failure
  leaves the affected write queued. Newer account positions and completions win.
  Offline events do not start a provider playback session.
- The device copies Favourites and Lists after the same account has been confirmed at sign-in,
  at start, or on a return to the server. It does this behind the page and at most once every
  15 minutes. It reads complete pages, keeps at most 2,000 favourites and 1,000 items of each
  list, and replaces a copy only when the new copy is complete. A list whose items could not
  be read keeps its former items.
- A copy keeps only the fields those pages draw. It never keeps a source address, headers,
  tokens, or an image address that needs a secret. A poster is kept only when its picture is
  already in the device. A child account may have its Favourites copied when the server allows
  them, but never Lists. A lost session keeps the copies, a missing right to Lists removes
  that copy, and removing the account's device data or replacing the account removes both.
- A single film that is not in the device can be asked for on these two pages while the server is away. The wish is an
  ordinary title of the queue, stored before anything is sent, so it survives the end of the app and belongs to its
  server and account. A catalogue film carries no rules: `POST /api/device-source` without `profile` takes the
  account's own default for saving to a device at the moment its turn comes, so a wish never carries rules that have
  changed since. A show, an episode of a media server and a folder without a film are not offered. A copy that a rule
  brought stays the rule's.
- `synced` is the time of the last comparison with the server in which every question was answered and nothing watched
  was left to send. Downloads show it.
- *Offline* is a quiet line, not an error. It tells *no network* from *the server does not answer*.
- Two addresses, at home and away, each signed in to once. The app tries both, and makes sure it
  talks to its own server before it sends anything secret: not to the sign-in page of a hotel, and
  not to a stranger's device with the same private address.
- Coming back online changes nothing under the finger: the film goes on from the device.
- Skip intro, next episode, sleep timer, speed and subtitles work. When the next episode is not
  here, the player says so and offers the next one that is.
- Not offline: catalogues, sources of addons, watching together, Play on TV, administration.

## What the server needs

Today `POST /api/device-download` issues a session link. Local files support ranges, and the system
can [resume them](ios-app-analysis.md#measured-so-far).
Remote sources depend on the upstream server supporting ranges; the server names the version of the
file itself. A playlist assembled on demand is a sequential transfer. The server
checks access on each request and lists active transfers.

What is missing:

| Need | Why |
| --- | --- |
| **An order that lasts.** Bound to the device, valid for days, not only for a day | Today's link lasts a day at most and belongs to one sign-in. A server that is shut down properly hands the open links to its next start (`device-tickets.ts`), one that is killed loses them and the film starts over |
| **Preparation in advance**, one at a time, with progress, a size and an end | Today a conversion exists only while somebody watches |
| **Everything of a title in one answer**: descriptions, pictures, segments, subtitles as files | The page has to work without another question |
| **A stable representation** with a strong validator, length and range support | So that two halves of different files are never joined |
| **Events with the time they happened**, many at once, safe to repeat | `POST /api/progress` stamps the time it arrived, so a week-old position would beat yesterday's |
| **A proof of identity** the app can ask for before signing in | `GET /api/status` looks the same on every server, and a private address abroad can belong to anybody. `serverId` in `GET /api/auth/me` is no such proof: it comes only after the sign-in |
| **Rules and orders of a device** stored with the account | *Send to iPhone*, a trip prepared ahead, an overview in Downloads |

Originals are read straight from the library. Prepared copies have a separate NAS budget.
Release them after all orders acknowledge verification or their leases expire. Older servers simply
do not offer it.
The contract is not for Apple only; an Android phone or tablet could use the same one.

## Installing it

The owner counts on a paid developer account (99 USD a year) and TestFlight (2026-12-27). They
open the account themselves. It serves the Apple TV app as well.

- [TestFlight](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview/)
  builds last up to 90 days. Check the installed build before departure. Allow for processing,
  tester settings and review of the first external build. Confirm the update actually opens.
- **An installation straight from the Mac** with the paid account lasts up to a year, as long as its
  signing profile. It is the fallback for a long time away. Check the profile and launch it online
  before leaving.
  Apple requires first-launch verification for new memberships and directs developers to
  request extended support for more than 30 days offline. Its special offline profile lasts
  seven days. [Apple's provisioning rules](https://developer.apple.com/help/account/provisioning-profiles/provisioning-profile-updates/).

The App Store is a question of its own and is not planned here.

## Steps

0. **Trials on a real iPhone, nothing kept:** a 10 GB file fetched at night with the phone locked and
   the Wi-Fi cut; the MKV engine with the battery watched; the look of one page beside the web.
   Repeat on iPad before committing to the engine. Record results against the [trial matrix](ios-app-analysis.md#trial-matrix-and-release-evidence).
   They decide the engine, the default quality and the server part.
1. **The app as the web, 1:1:** shared package, sign-in, Home, title, player; then the remaining
   pages; then administration, the sections used most on a phone first. Done when no web page is
   left inside, the comparison with the web has no unexplained gap and the owner deletes the
   Home Screen icon. It is cut into [twelve slices](ios-app-analysis.md#order-of-work).
2. **The device library** (built as [the pocket](#the-pocket), tried on one real iPhone)**:** download by hand, start without a server, playing, events sent after
   the return. Start with compatible local files. Enforce space and access limits from the first save.
3. **It fills itself:** Keep offline, cleanup rules, Send to iPhone for eligible accounts.
4. **Trips** and preparation on the server ahead of time.
5. **Boxes for travelling:** the same library in Android TV, inside or on a USB disk, then in Apple TV if a
   trial shows that the system leaves the files alone. Until then a film goes from the phone to Apple
   TV by AirPlay. See [Boxes that travel](ios-app-analysis.md#boxes-that-travel).
6. **Later, if wanted:** films from the Files app or a USB disk as part of the device library,
   sending a film from one device to another without a server, widgets, Android phones and tablets.

## How offline is proven

Each has to pass on a real iPhone and an iPad, not only in the simulator:

1. Airplane mode, the app killed, a cold start: Home within two seconds, a film plays.
2. A season ordered in the evening, the phone locked, the Wi-Fi off for ten minutes: complete in the
   morning as a trial target. Measure bytes repeated and explain every restart or delay.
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
| Should a parent be able to grant offline viewing to a child? | Keep existing restrictions until a separate grant is designed and approved |
| Which parts of administration are used most on the phone? They come first | Downloads and rules, addons, files, accounts |
| Default quality | For this device, never a smaller picture by itself |
| May an ordinary account save to a device? | As today, by the right an administrator gives |
| What happens to watched items | They go away after a day, except those kept by hand |
