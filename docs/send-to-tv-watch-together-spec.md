# Send to the television, watch together

Status: approved by the owner on 2026-12-22 with every recommendation under [Decisions](#decisions).
Slices 1 to 3 shipped in 0.7.296; what differs from the first design is described as built. Slices 4 to 6 ship in 0.8.0; [As built](#as-built) lists what differs. Both features were approved as roadmap items on 2026-12-19.
Written against `main` at 0.7.295.

## Outcome

1. **Send to the television.** On the phone, a title has **Play on TV**. The Android TV app opens
   it and plays it. The phone becomes a remote: play and pause, seek, stop, next episode, audio
   and subtitles.
2. **Watch together.** Two or more signed-in devices play the same title in step. Somebody starts
   a party and shows a code or a QR; the others preview it and confirm.

The first feature builds the live channel. The second reuses it.

### Not included

- Waking a television that is off, or starting the app on it. An Android app that is not running
  cannot be started from the network without a push service, which this project does not have.
- Chromecast, AirPlay or DLNA targets, and a browser or the desktop app as a target. The protocol
  does not exclude them.
- Guests without an account on the server, chat, and voice.
- Lip-sync between two speakers in one room. See [Accuracy](#accuracy).
- Controls on the phone's lock screen. A web page gets them only while it plays sound itself.

## What exists

| Area | Today | Used here |
| --- | --- | --- |
| Live channel | None. No `EventSource`, `text/event-stream` or WebSocket in `server/src`, `web/src`, `desktop` or `android-tv/app/src` (checked 2026-12-22). Clients poll. | New, see [The channel](#the-channel) |
| Devices | `DeviceRegistry` keeps one row per device key with a random public `id`, its account, session id, name and kind; `tv` comes from the user agent. `active` means a request in the last five minutes. | Which televisions an account has, and their names. Too coarse to say one is reachable now |
| A command to a TV | *Update now* stores a request on the device row; the TV collects it with its next `/api/auth/me` in the foreground. | Not reused: it is written to SQLite and arrives late. Its rule stays: a command is bound to device, account, session and secret |
| Pairing | `PairingRegistry`: an eight-character code without I, L, O and U, five minutes, held in memory; inspect returns a nonce, approve needs it; `?pair=` in the QR link opens `PairDeviceDialog`. | The pattern for joining a party |
| Accounts on a TV | One live session per device; a profile switch issues another session and re-points the row ([remembered-accounts-spec.md](remembered-accounts-spec.md)). | A TV is a target only of the account active on it |
| Opening a title on the TV | `CatalogDetailArgs(autoPlay, episode, preferredStableKey, preferredLocalPath, preferredRemote)` opens a detail and plays it once its sources answer; `WatchNextLaunch` already feeds an outside request into `Shell`. | The receiving side of *play* |
| TV player | `PlaybackController` (`seekTo`, `selectAudio`, `selectSubtitle`, `shownPosition`) and `PlayerScreen` (`startNext`, `leave`, play/pause). | Behind one small port |
| Web player | `toggleRef`, `seekToRef`, `onNextRef`, `closePlayerRef` already serve the media keys. | The same handles, for a party |
| Source identity | `stableKey`, a short hash that names one source in every session and never contains an address. | A hint for picking the same source |
| Access | `requireAccess` / `accessLost` re-check account, session, secret and content when a resource is issued; `Revocations` stops what is in flight. | Unchanged, and still the only thing that hands out media |
| Progress | Every device reports about every ten seconds: `/api/progress`, or `PATCH …/items/:itemId/state` for a media-server item the catalogue cannot name; `…/playing` tells the media server itself. Trakt scrobbling is derived from the reports. | Unchanged for one device; see [One recorder per account](#one-recorder-per-account) |

## The rule everything rests on

**A command names a title. It never carries media.** No command, state message or party message
contains a stream address, a `sourceId`, a playback session id, a cookie or a token. The receiving
device looks the title up and starts it with its own session, through the same routes as if the
viewer had pressed Play there. So:

- the existing checks in `POST /api/library/source`, the stream listings and `POST /api/playback`
  run at the moment of playback, for the account that will watch;
- a library path or a media-server item id is sent only to an account that can open exactly that
  file or item itself, and names and posters are filled in by the server, never by another client;
- a leaked or forged command can at most ask for something that device could already play;
- `sourceId`s stay bound to the session they were minted for.

The checks described below, before a command is passed on, come on top of this. They exist so that
a title's *name* does not reach an account that may not see it, and so the sender gets a clear
answer.

## The channel

### Options

| | Server-sent events + POST | WebSocket | Long polling |
| --- | --- | --- | --- |
| Fits the server | An ordinary GET: cookie, role gate, child gate, restricted mode, two-factor and password gates, host check and rate limit all apply as written | The upgrade bypasses Express; every one of those gates has to be called again by hand, plus an `Origin` check | As SSE |
| New dependency | None on the server or in the browser; OkHttp reads the body line by line | A server package | None |
| Synology / nginx proxy | Works: `X-Accel-Buffering: no` turns buffering off for the response, and a heartbeat stays under the read timeout (60 s by default) | Needs the WebSocket headers added to the proxy entry by hand | Works |
| Cloudflare proxy and named tunnel | Works: the read timeout is 125 s | Works | Works |
| Cloudflare Quick Tunnel | **Does not work** (documented limitation) | Works | Works |
| Cloudflare Access | An expired Access cookie turns into a failed stream; the client falls back to an ordinary request, which shows the existing message. The TV app cannot sign in to Access today and this does not change it | The same, with less to read from the failure | As SSE |
| VPN | Works; a network change drops the connection and the client reconnects | The same | The same |
| Browser limits | Takes one of about six HTTP/1.1 connections to the server, shared by all tabs | Not counted there | Takes one as well |
| Idle load | One socket and a few bytes every 20 s per open client | The same | A request with all its checks every 20–30 s per client |

**Choice: server-sent events down, ordinary POST and PUT up.** Traffic is mostly one-way, commands
are rare, and every security gate keeps working without a second implementation. The only place it
fails is a Quick Tunnel, which Cloudflare offers for testing only: a television reached through one
is listed as not answering. Long polling over the same subscriptions can be added later if a real
installation needs it; it is not built up front.

Sources: [Quick Tunnels](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/),
[Cloudflare connection limits](https://developers.cloudflare.com/fundamentals/reference/connection-limits/),
[nginx proxy module](https://nginx.org/en/docs/http/ngx_http_proxy_module.html),
[EventSource on MDN](https://developer.mozilla.org/en-US/docs/Web/API/EventSource).

### The stream

`GET /api/live` answers `text/event-stream` with `cache-control: private, no-store` and
`x-accel-buffering: no`. The query says what the client wants; changing it means a new connection:

- `receiver=1`: this device can be played on (the TV app only);
- `watch=<deviceId>`: follow one television;
- `party=<id>`: take part in a party.

Rules:

- **Snapshots, not history.** The first event is `hello` (protocol version; the server time comes
  with slice 4), then the full current state of what was asked for. Later events carry full state too. A client that lost
  the connection needs nothing it missed, so there is no replay and no `Last-Event-ID`.
- **Heartbeat** every 20 s as an SSE comment. A client that hears nothing for 45 s reconnects:
  1, 2, 5, 10, then every 30 s, with jitter; the same after 429 and 5xx. 401 stops it (the ordinary
  sign-in handling takes over). 403 and 404 stop it until the next sign-in or app start, so a new
  app stays quiet against an old server.
- **The web client reads the stream with `fetch`**, not `EventSource`: `EventSource` hides the
  status code and gives up for good after any answer other than 200, so the rules above could not
  be kept with it.
- **Bounds.** One receiver stream per device (a new one replaces the old), four streams per session,
  200 in all. A client that lets 64 KB pile up is disconnected.
- **When it is open.** On the TV while the app is on screen (`STARTED`). On the phone only while
  the remote, its bar or a party is on screen and the page is visible; never as a permanent
  background connection of every tab, because of the six-connection limit.
- **Revocation.** A stream is held under the same claim as any request. It is closed by
  `stopOwnedPlayback`, `stopUserSessions`, `permissionsChanged` and account deletion, and every
  heartbeat checks `accessLost` as well. Changes that take away content but not the session (library
  visibility, a disabled addon, a media-server grant) go through `stopContentAccess` and the
  media-server invalidator; both also make the hub check every shared title again. It also ends when
  the token it was opened with expires; the reconnect uses the renewed cookie.
- **Shutdown.** `InFlight` counts every open response, so one open stream would make every restart
  wait out the full three-second drain. Streams are therefore closed first, before the drain
  starts, with a `restart` event. The listener stays open during the drain, so the closed hub also
  answers new streams with 503; a client that reconnects at once would otherwise hold the drain
  again. This needs one new step in `server-shutdown.ts` and a test.
- **Not media.** A stream is not registered with `trackMedia`: the desktop app would take it for
  playback and keep the computer awake.
- **Nothing is written to disk.** The hub, television states and parties live in memory
  (`server/src/live/`). After a server restart televisions reconnect by themselves within seconds.
  A party is gone; its players play on, each for itself.

### Is it really there

A television that loses power leaves its connection looking alive for minutes. Presence is
therefore asked for, not assumed: listing the targets sends every receiver of the account a
`probe`, and those that answer within 1.5 s are available. There is no periodic traffic for it.
The television answers through `POST /api/live/receiver/reply`, with the probe's or the command's
id, a result (`here`, `accepted`, `busy`, `refused`) and its state. A television that has connected
but not said anything yet is not offered. A command without a reply within five
seconds closes that receiver's stream, and the phone says the television is not responding.

## Send to the television

### Which televisions are listed

`GET /api/live/targets` lists the televisions **signed in to the same account as the phone**
([decision 1](#decisions)):

| State | Shown as |
| --- | --- |
| App on screen, answered the probe | Available; with the name of what is playing, if anything |
| Signed in, no answer | Listed but disabled: "Open Stremio Offline on this TV". A help line adds: if it is open, update the app and check **Play from the phone** in its settings |
| On another account or profile | Not listed. One line under the list says that a TV appears here when the same account is open on it |

The server cannot tell the reasons for silence apart (off, asleep, an old app, the setting turned
off), because a television does not always report its version. It therefore does not guess.

Only the id, name and state are returned: no address, no account name. The route is separate from
`GET /api/auth/devices`, which a child may not read; a child account may list the televisions its
own account is open on. Restricted mode refuses the whole feature, because guests share accounts
there.

The TV has **Play from the phone** in Settings, on by default, stored on the television. Off means
it opens no receiver stream.

### Sending

`POST /api/live/targets/:id/play` carries:

```ts
{
  commandId: string;              // random, new for every attempt; a repeat is not run again
  title:
    | { kind: "title"; type: "movie" | "series"; id: string; season?: number; episode?: number }
    | { kind: "file"; path: string }               // the row is a library file
    | { kind: "remote"; libraryId: string; itemId: string };
  source?: string;                // stableKey of the source chosen on the phone
  position?: number;              // seconds; absent = resume as the account would
  audio?: string;                 // language chosen in the phone's player
  subtitle?: string | null;       // null = off
  replace?: true;                 // the viewer confirmed replacing what plays
}
```

A library row is sent as its file, and the television plays that file at once, under the name of the
title it is bound to. It needs no source lookup, and it is the file the viewer chose. An account
without the catalogue cannot read title metadata or stream listings, so for it the server turns the
title into the account's own library file.

The server checks the target (same account, live receiver), works out what the account can open
([Access](#access)), passes the command on, and holds the phone's request until the television
replies, at most five seconds. The answer to the phone is `accepted`, `busy`, `refused` or
`unreachable`. The television:

1. replies `accepted`, or `busy` when something is playing and `replace` is missing;
2. leaves the running player through its own exit, so its position is saved and its session is
   deleted;
3. for a title, reads its metadata with its own session and opens the detail with `autoPlay` and the
   preferred source. If that source is not in its own list, the account's rules pick one, exactly as
   Continue watching does today;
4. reports `opening`, then `playing` or `failed`. When nothing can be chosen by itself the detail
   stays open on the television and the phone says "Choose a source on the TV". A title with no
   playable source, or one that did not open, is `failed`. A title still opening when the app leaves
   the screen is dropped.

A short line on the television names the sender: "Playing from *phone name*".

| Situation on the TV | What happens |
| --- | --- |
| Off, asleep, screensaver, app in the background | Not available. Nothing is queued: a film must not start by itself when somebody opens the app hours later |
| Browsing, or the idle screen | Opens at once; the idle screen closes as if a key had been pressed |
| Already playing | The phone asks "*Title* is playing on *TV*. Replace it?" ([decision 2](#decisions)) |
| Account switched between listing and sending | Refused: the device no longer belongs to the account |
| The TV goes to sleep while playing | The player parks as today; the phone shows that it lost the TV and picks up again when it returns within two minutes. After that the bar goes away, so that a TV switched off for the night does not keep one; **Play on TV → Remote** brings it back |

**Handing over from the phone's own player.** Some sources allow one connection, so the phone must
let go before the television opens the source:

1. the list of televisions is fresh, so the phone already knows whether to ask about replacing;
2. the phone saves its position, stops its playback session and waits for that to finish;
3. only then it sends the title with the position;
4. if the answer is anything but `accepted`, the phone stays paused at the same position and says
   why; Play opens the source again and goes on from there.

### The remote

`POST /api/live/targets/:id/command` with `commandId`, `playId` and one of:
`pause`, `resume`, `seek {position}`, `skip {seconds}`, `next`, `stop`, `audio {track}`,
`subtitle {track | null}`, `source {source}`.

- `playId` is a random id the television gives every play. A command for a play that has ended is
  dropped, so a late *Stop* never closes the next episode and a late *Next* never skips one.
- `skip` is relative and applied on the television to the position its own timeline shows, so quick
  repeated taps add up the way remote presses do.
- Commands are not kept: one that cannot be delivered now fails now, and the remote says so.
- The answer to a command is `{result}`, like the answer to *play*. The television replies with the
  state that already includes it, naming the last `commandId`.
- A command counts as viewer input for *Still watching?*, and can answer that question.

The television reports with `PUT /api/live/receiver/state`: `null` when nothing plays, otherwise
`playId`, phase (`opening`, `choosing`, `playing`, `paused`, `buffering`, `ended`, `failed`), name
and poster, position, duration, speed, the name of the next episode if there is one, and the audio
and subtitle choices as labels with opaque ids. The rows of the television's own Sources panel go
the same way: a name, a line of facts and an id (the `stableKey`, or a hash where there is none).
`moving` says that a seek is on its way and `position` is its target. The end of an episode with another one after it is
`paused`, because the countdown or *Still watching?* is on screen; `ended` means that nothing follows. It sends on every change, and every ten
seconds **only while a phone is watching**; the server tells it when the first one arrives and the
last one leaves. Between reports the phone moves the timeline by itself.

### On the phone

- **Play on TV** in the title detail's actions, the library file menu and the web player's controls.
  The catalogue's side panel is left as it is. It is offered only when the account has a television among its signed-in devices.
- The list of televisions uses the standard dialog ([ui-conventions.md](ui-conventions.md)).
- The remote is a full-screen dialog on a phone: poster, title, timeline, ten seconds back and
  forward, play/pause, next, tracks, source, stop. When it is closed a thin bar at the bottom brings it
  back while the television plays.
- The bar appears only on a phone that sent something or opened the remote, and only until the
  play ends. Other phones on the account reach the remote through **Play on TV**, where the
  television is listed with what it is playing. Nobody gets a surprise bar.
- When the page comes back from the background it reconnects and shows the current state.

It is part of the web app, so the desktop app gets it too.

### In the TV app

- `LiveReceiver` (no Android types, unit-tested): connection, reconnects, the last 32 command ids,
  probe answers, state reports.
- `LivePlayerPort`: an object a player registers while it is on screen. `PlayerScreen` gets one
  call, `BindLivePlayer(...)`, that hands over existing lambdas; its state and effects live in their
  own file. A party needs two more touches: automatic intro skipping, which is decided inside
  `PlayerScreen`, must respect a party, and one call draws the waiting message. Nothing else goes
  in there: it is large enough for the register limit that only fails on a device.
- `PlayTarget` gets one optional `startAt`, which `controller.start(at = …)` already supports.
- The stream uses its own OkHttp client built from the shared one, with a 45 s read timeout.

## Watch together

### A party

A party lives in server memory: an id, the host, the title (the same three kinds as above), the
time line, and its members. Every member is a **device** with a live session. Limits: eight
members, sixteen parties, twelve hours; a party with nobody connected ends after five minutes.

The server owns the time line:

```ts
{ revision: number; state: "waiting" | "playing" | "paused"; position: number; at: number }
```

`at` is server time. While playing, everyone's target is `position + (now - at)`. Pause, resume,
seek, skip intro and next episode change the time line on the server, which sends the new one to
all; each device then follows it. No device follows another device directly.

**A command names the `revision` it was made against.** Two people pressing *Next* at once would
otherwise skip two episodes. A seek, skip or next episode against an older revision is answered 409
with the current time line; pause and resume can be repeated without harm and are accepted.

### Starting and joining

It repeats the TV pairing pattern:

1. **Watch together** in a title's menu or in the player creates a party and shows an
   eight-character code and a QR with `?party=CODE`. The code lasts ten minutes and only admits new
   members; the invite panel issues a new one, which cancels the old.
2. The other person opens the link or types the code, signed in to their own account.
   `POST /api/parties/inspect` returns a preview (who started it, the title, how far it is) and a
   nonce, **after** the access check. It is rate-limited like the pairing routes.
3. **Join** sends the nonce, which works once and only for the account that inspected. Only then
   does the device become a member.
4. If the person also has a television available, the preview offers **Join on *TV name***. The
   phone passes its nonce to the television through the channel above, and the television redeems it
   with its own session of the same account. Nobody types a code with a remote. A TV can also start
   a party itself and show the code and QR.

Other devices of an account that is already in the party see it in the title's menu and join by the
party's id, without a code. The access check is the same.

The joining tap also matters technically: iPhone Safari lets a page start sound later only if the
viewer started that player with a touch. If the browser still refuses, the device shows "Tap to
continue" and counts as not ready.

### Each device plays its own source

The members' accounts can have different libraries and addons, so each resolves the title itself.
The host's `stableKey`, an opaque hash, travels as a hint; a member whose own list contains the same
source starts with it. Otherwise its rules choose. If the durations differ by more than five
seconds, the member is told so once over the picture and is offered its sources: it may be a
different cut, the positions then do not match and no correction can fix that.

Two devices mean two streams from the NAS and possibly two conversions. Nothing here changes that.

### Keeping in step

**Clock.** The device asks `GET /api/live/clock` five times on joining and once a minute after,
and uses the answer with the shortest round trip. The error is at most half of that round trip.

**Starting, seeking, next episode.** The time line goes to `waiting`. Each device seeks, fills its
buffer and reports ready. When all are ready the server starts 500 ms in the future, so everybody
starts on the same instant. It waits at most 15 s; a device that is not ready by then joins as a
late one.

**Correcting drift.** Checked once a second, never within five seconds of a seek or start:

| Difference | Correction |
| --- | --- |
| Under 0.3 s | None |
| 0.3 to 3 s | Play at 1.05× or 0.95× until under 0.1 s |
| Over 3 s, original file played directly | Seek |
| 3 to 10 s, stream converted by the server | Speed only |
| Over 10 s, stream converted by the server | Seek |

- A seek in a converted stream can restart FFmpeg on the NAS and take seconds, which causes the
  next drift. That is why it is the last resort, and at most one correcting seek is made in 30 s.
- With AC-3, E-AC-3 or DTS passed through to an amplifier Media3 holds the speed at 1×
  (`PlayerSpeed.effective` already shows this). Such a television, when ahead, pauses for exactly
  the difference; when behind, it accepts up to 1.5 s and then seeks (5 s in a converted stream).
- The correcting speed is set on the player only. It is not stored as the device's speed, and the
  speed badge does not show it.
- During a party the viewer's own speed is 1× and automatic intro skipping is off on every device;
  the account settings are untouched. **Skip intro** is offered and skips for everyone.

For comparison: Syncplay slows down from 1.5 s and jumps from 4 to 5 s. Jellyfin changes speed from
60 ms to 3 s and seeks from 400 ms, but ships with the correction switched off.

#### Accuracy

The aim is that people in different places see the same scene and laugh together: usually within
0.3 s, and up to 1.5 s on a television that passes surround sound through to an amplifier. In one room,
two loudspeakers a tenth of a second apart are already heard as an echo. The interface does not
promise that; for one room the answer is one television with two remotes.

How exactly the reported position matches the picture has to be **measured before the correction is
tuned**, above all in converted streams, whose start is tied to key frames. The first step of that
slice is a test film with a burned-in time code played directly and converted on the web and on
the emulator.

#### Measured on the web

Measured on 2026-12-22 in Chrome against 0.7.296, with a 25 fps film whose every frame carries its
number and whose keyframes are five seconds apart. The value is the reported film time minus the
time of the frame on screen, after a start at 103.3 s and after a seek to 403.3 s.

| Playback | From the stream's real start | From `offset`, as the web player counts today |
| --- | --- | --- |
| Original file | 0.02 to 0.04 s | the same, there is no offset |
| Copied picture (remux) | 0.01 to 0.04 s | **3.3 s**, up to one keyframe interval |
| Converted picture | no `streamStart`, not needed | 0.10 s |

So the web player has to count from `streamStart`, as the television already does. It does so in
every playback since 0.7.297. The thresholds above can then stay.

#### Measured on the television

Measured on 2026-12-22 on the Android 12 emulator against Chrome, the original file on both sides.
The television's own idea of its place came within 0.1 to 0.2 s of the browser. Its picture, read
from screenshots that take 0.35 s each, was 0.25 to 0.4 s behind, up to 0.55 s in the first seconds
after a start; the part above the television's own idea stays the same all the time and is the
emulator's display and the screenshot. After a pause the two stood 0.12 s apart. On Android 9, whose
screenshots take 0.05 s, the picture was 0.05 to 0.08 s from the browser's. A converted stream
settled within 0.1 s, after up to 0.7 s in the first seconds behind a far seek. Safari on the iPhone
simulator started with sound when somebody else pressed play, and stood within 0.1 s. A real
television and sound passed through to an amplifier have not been measured.

### When somebody stalls

A device that has been out of data for 1.5 s reports it. The party goes to `waiting` at the **time
line's** position, so nobody else is moved back, and everyone sees "Waiting for *name*". The stalled
device moves up to that position while the others wait. It goes on when the device is ready, or
after 30 s without it ([decision 4](#decisions)). Loading after a seek, a new episode or a late
join is not a stall: for ten seconds after those a report does not stop the others. A device that
has stopped the others twice in five minutes no longer does; it catches up alone, so one weak
connection cannot make the film unwatchable for the rest.

A device that disappears (closed app, sleeping television, a phone page in the background) is
dropped from waiting after 15 s and from the party after two minutes.

### Late join and leaving

- **Late:** the others play on. The new device loads its source aimed a few seconds ahead of the
  time line and starts when the time line reaches that point.
- **Leaving** keeps the film playing or closes it, the viewer's choice; the others go on.
- **The host leaves:** the longest-present adult member becomes the host. When only children
  remain, or nobody, the party ends and each device plays on for itself.
- **End of an episode:** the next episode is offered to all; anyone in control confirms it, and it
  starts by itself when the host's account has that on. *Still watching?* is asked once for the
  party, and input on any device answers it.

### Who controls

Every adult, by default: pause, resume, seek and the next episode. The host can switch to **Only I
control** ([decision 3](#decisions)). Only the host changes that switch or picks a different
title. Every change names who made it ("Petr paused"). The server enforces the switch. A member without
control who pauses pauses only their own device and returns to the time line on resume.

### One recorder per account

Each account keeps its own progress, history, Continue watching and Trakt, through the reports its
device already sends. The party writes nothing for anybody, and one member's progress never appears
in another's account. A late joiner who reaches the end is recorded as having finished, like anyone
who skips ahead today.

Two devices of **one account** in one party are a problem, though. Both would report the same title
every ten seconds. `TrackerScrobbler` reads two reports whose positions are within a second as a
pause, so Trakt would flip between pause and play, and one device leaving would send the final
report while the other still plays. So one device per account is the recorder:

- it is the longest-present device of that account that is following the time line; one that paused
  only for itself, is stalled or is catching up hands the role over while another one is in step;
- reports from the account's other party devices **for the party's title** are answered as usual but
  not recorded. This covers all three: `/api/progress`, `PATCH …/items/:itemId/state` and
  `…/playing`;
- a final report from a device whose account still has another device in the party is not recorded as
  final. The device sends that report first and leaves the party after it, so the order is known.

A device that leaves the party and plays on alone reports like any device today. Outside a party
nothing changes.

## Access

Sending to one's own television needs less than what follows: `openable` in `routes/live.ts` checks
the library or the media-server grant, and turns a title into the account's own file for a child
without the catalogue. The television then asks for the title with the same account, which is the
check for everybody else. The rest of this section is for parties.

One function decides what an account can open, `titleFor(user, title)`. It returns **that account's
own way in** (the title, its own library file, or its own media-server item) or nothing. It is built
from the checks the ordinary routes use:

- a **file**: the library is enabled and visible to the account and the path is not in a hidden
  nested library (`libraryTarget`);
- a **media-server item**: the library is granted (`remoteLibraryVisibleTo`), and the item answers
  under that account;
- a **title**, checked for the exact episode and not only for the series: an account with the
  catalogue gets the title if `/api/meta` would answer it for that account; an account without the
  catalogue gets its own visible local copy (`localCopies` for that viewer) or a copy in a granted
  media-server library, and otherwise nothing.

Name, episode name and poster come from the server's own data for the result, for each member
separately. A client that starts a party or changes its title sends only the identity, so nobody can
push their own text or an image address to other people's screens.

It runs when a title is sent, when a party is inspected, on the join itself, for **every** member
**before** a new title is sent to them, and again when permissions or content access change. What
follows a refusal:

| Where | Result |
| --- | --- |
| Sending | "This account cannot open the title." Nothing reaches the TV |
| Party preview | "Your account cannot open what this party is playing." The title is **not named**, and no poster or episode is sent |
| Next title in a party | That member leaves with the same sentence; the others see that they left |
| Access withdrawn during playback | The existing sweep stops the media; the hub drops the membership, and the stream too when the session ended |

Children: a child account can send to a television its own account is open on, and can join a party
for a title it could open itself. It cannot start a party or invite, and never controls one started
by somebody else ([decision 5](#decisions)).

Members see each other's account name and picture, and the shared title. They do not see each
other's source, library, addon names, address or device list. For a file with no known title the
name shown is the file's own, and only members who can see that library are in the party at all.

### As built

- The invite panel does not say that a stream has to be converted; it would come after the choice
  was made and changes nothing about it.
- **Invite** shows the code that is still valid and makes a new one only in its last two minutes, so
  a link already sent keeps working. **Join with a code** is in the account menu.
- On the television *Back* leaves the player and the party. On the web, closing the player leaves a
  bar with **Return** and **Leave**; meanwhile the device neither records nor holds the others up.
- A member that does not lead the party may put on an episode of the same show, or the file before
  or after the one that plays. Anything else is up to the host.
- When the host leaves, a connected adult takes over before one that is away at the moment, though
  the other one may have been there longer.
- A stream that lands short after three seeks plays from where it is, and the speed closes the gap.
- On the web the panel shows the invitation while the host is alone, and opens by itself when one
  starts from a title's page. Once somebody else is there it shows the people, with the invitation
  behind **Invite**. The television shows both at once.
- A player whose source failed counts as not watching along until it has another one, so the others do
  not wait for it at each start and seek.
- An account on several devices sees their names in the list and among those waited for; the other
  members do not.
- The name of the next episode is told only to the accounts that may open it.
- A seek somebody else makes while one's own steps are still being gathered wins; the steps are
  dropped. A stalled device does not cancel them.
- The tabs of one browser are one device. A second tab leaves the party to the tab that is in it,
  and a tab that joins takes it over.
- Whoever leaves while the picture only waits for the others plays on.
- An `http://` address has no clipboard API; the link is copied the old way, and shown to be copied
  by hand when the browser refuses that too.
- With sound that cannot change its speed the television stands still when it is ahead, up to ten
  seconds; beyond that it seeks.

### Routes

| Route | User | Child | Restricted mode |
| --- | --- | --- | --- |
| `GET /api/live`, `GET /api/live/clock` | yes | yes | refused |
| `GET /api/live/targets`, `POST …/:id/play`, `POST …/:id/command`, `POST …/:id/join` | yes | yes | refused |
| `PUT /api/live/receiver/state`, `POST /api/live/receiver/reply` | yes | yes | refused |
| `POST /api/parties`, `POST /api/parties/:id/code`, `POST /api/parties/:id/command`, `PATCH /api/parties/:id` | yes | **no** | refused |
| `GET /api/parties` (own account's), `POST /api/parties/inspect`, `POST /api/parties/join`, `PUT /api/parties/:id/member`, `DELETE /api/parties/:id/member` | yes | yes | refused |

Each goes into `USER_ALLOWED` and, where marked, `CHILD_ALLOWED`, with tests in `roles.test.ts`;
the GETs also go into `DENIED_GETS` for restricted mode. The handler, not only the path rule,
checks that the device belongs to the account and that the caller is a member.

## Slices

Each slice works on its own. Slices 1 to 3 share one pull request, 4 to 6 a second one.

| # | Slice | Done when |
| --- | --- | --- |
| 1 | **Channel and sending.** Hub, `/api/live`, targets, probe and replies, play; TV receiver, the setting, and the part of the player port that says what is playing and leaves it; **Play on TV** in the detail and the library menu | A film, an episode, an unbound file and a media-server item sent from a phone-size browser play on the emulator, also from a child account without the catalogue; asleep, busy and other account give the right message |
| 2 | **Remote.** State, commands, remote dialog and bar, handing over from the phone's player | Pause, seek, skip, next and stop work both ways; a late command never hits the next play; the remote recovers after the page was in the background and after a server restart |
| 3 | **Tracks and finish.** Audio and subtitle choice from the phone, user documentation, diagnostics lines | Tracks change in direct play and in a converted stream |
| 4 | **Party on the web.** Time code measurement first; party, code, QR, preview, join; time line, clock, drift correction; one recorder per account; a stalled device catches up alone | Two browsers on two accounts hold within 0.3 s for ten minutes; a child is refused without learning the title |
| 5 | **Party on the TV.** Starting on the TV, joining through the phone, passthrough correction | A browser and the emulator stay within 0.3 s, and within 1.5 s with speed changes unavailable |
| 6 | **Rough edges.** Waiting for a stalled device, late join, next episode, control switch, host leaving | Each case in the sections above has a test |

### Tests

- **Server:** the hub with fake responses and a fake clock (replacing, limits, slow client,
  heartbeat, expiry); every revocation path closes the stream; shutdown does not wait for an open
  stream; role, child and restricted-mode tables; `titleFor` for each kind and for a child with and
  without the catalogue, and for one episode of a series; a refusal contains no title, path or id;
  the party time line as a pure function; a stale `revision` never skips a second episode; all three
  kinds of report from a second device of one account leave Trakt and history untouched. A remote
  session and a whole party, run against counting stores, cause zero writes of their own.
- **Web:** client reconnects, state extrapolation, remote dialog, drift decision as a pure function
  shared in behaviour with the TV through one table of cases in both suites; two-page Playwright
  test for the party. Two pages on one computer share a clock, so the test gives one of them a
  shifted clock and a delayed connection; without that it could not catch a wrong offset.
- **TV:** `LiveReceiver` and the drift decision as unit tests; Robolectric for the shell opening a
  sent title and for *Back* afterwards. The built APK is started on the emulator on API 28, 31 and
  34 after every change near `PlayerScreen`; `lintDebug` before any push.
- **By hand, once:** an older real television with the phone at home, and from outside
  through the reverse proxy.

## Risks

| Risk | Answer |
| --- | --- |
| The TV player breaks on older televisions | Three small touches in `PlayerScreen` (player port, automatic skipping, waiting message), everything else outside it; APK on the emulator each time |
| Position in converted streams is less exact than the correction assumes | Measured first in slice 4; the thresholds follow from it |
| Correction loops on a weak NAS | Speed before seek, one seek in 30 s, dead zone, two waits in five minutes |
| A proxy buffers or cuts the stream | Header, heartbeat, clear message; long polling later if needed |
| More load on the NAS from two conversions | No change to conversion limits |
| Other work on the players at the same time (styled ASS/SSA) | Different files where possible; rebase before each slice |

## Decisions

The owner chose the recommendation in every row on 2026-12-22.

| # | Question | Recommendation | Alternative |
| --- | --- | --- | --- |
| 1 | Which televisions can a phone send to? | Only those where the **same account** is open. No confirmation needed, nothing to explain, and progress lands in the right account | Also another account's TV after a code shown on it is confirmed. Playback and history then belong to the TV's account. Can be added later on the party code |
| 2 | The TV is already playing | The phone asks whether to replace it | Replace at once |
| 3 | Who controls a party? | Every adult; the host can switch to *Only I control* | Only the host by default |
| 4 | Somebody's playback stalls | Everyone waits, at most 30 s, then goes on without them | Never wait; the slow one catches up |
| 5 | Child accounts | May send to their own account's TV and join a party for a title they could open; cannot start or control one | No part in parties at all |
| 6 | Order | Send to the TV first (slices 1–3), released and tried at home, then watch together (4–6) | Both in one release |
