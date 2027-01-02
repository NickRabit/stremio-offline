# Native Mac app

Status: written on 2026-12-30 and its direction approved by the owner the same day. A first preview was built on
2027-01-02, see [What is built](#what-is-built). It is not released. The server stays inside the app, as in
today's [desktop app](../desktop/README.md). How to build it is in [mac/README.md](../mac/README.md).

## Outcome

One Mac app instead of the Electron one. It runs the server on the Mac or opens one elsewhere, as
today. When it is connected elsewhere, it can keep films on the Mac for a trip, as the
[iPhone and iPad app](ios-app-spec.md#the-pocket) does. Windows and Linux stay on Electron.

**Recommendation:** a small app in Swift of its own, in a new folder `mac/`. It shows the same web pages,
runs the same server under a plain Node, and takes the code for kept films from the packages the
iPhone app is made of. It is not sandboxed and is shipped from GitHub, signed and notarised. A throwaway
trial decides first whether the web client plays as well in Apple's web view as it does in Electron.

## How to read this

Each claim is one of these three:

- **Read:** in this repository or in current documentation, linked where it matters.
- **Measured:** tried on 2026-12-30 on a Mac with an Apple M4 Pro, macOS 26.7 and Xcode 27.3, in a
  throwaway folder. No product code was changed.
- **Assumed:** marked as such. The [trial](#order-of-work) or a later step has to confirm it.

## What is built

The preview covers steps 1, 2 and 4 of the [order of work](#order-of-work), except what is listed as missing. It was tried on one Mac
(M4 Pro, macOS 26.7) against test servers on the same Mac.

**Tried and working**

- The server inside: start, crash, restart after a restored backup, and its end when the app quits or is killed.
- Saved servers, the Server menu, moving over to this Mac when a server with nothing kept does not answer, and back.
- Keeping films from a server elsewhere, and a start with that server switched off: the kept films open and play,
  with moving in 1080p and in 4K HEVC. The position is sent when the server returns.
- A transfer goes on with the window closed, after a change of server, after the app is killed and after it quits.
- A film that began to come at one address of a server is not asked for again at its other address.
- A saved file replaces the older one only when it is whole, also when the page is left meanwhile.
- MKV played straight by the app (AetherEngine), from a server elsewhere and from the one on this Mac: 1080p H.264 and 4K HEVC,
  AC-3, E-AC-3 and DTS, changing the sound, subtitles, moving (0.14-0.28 s), and the switch in Settings that turns it off.
  4K HEVC took about 13 % of one processor core, so the picture is decoded in hardware. A smaller picture from the server was
  encoded with VideoToolbox.
- **Play on TV** and **Watch together** from the page of the server on this Mac, with a pretend TV and a second viewer.
- **AirPlay** up to the television, with a pretend one: the button in the player, Apple's list, a film that nobody takes, and the way
  back to the same place. See [AirPlay in the Mac app](airplay-spec.md#the-mac-app).
- Full screen, **Reset this Mac**, and everything that leads to another server locked for a child account.

**Decided while building**

| Question | Decision |
| --- | --- |
| Name and data | *Stremio Offline Preview* with a data folder of its own, beside the Electron app, and `Movies/Stremio Offline Preview` for its films, so that a reset of one app never deletes the films of the other |
| First start | The saved servers of the Electron app are read from its folder and the one it was on opens. Nothing is written there, and accounts and films are not taken over |
| The lock for a child | It holds until a page says that somebody else is there: closing the window, connecting again or a server that went away does not open it. Quitting the app does, until the page has said who is signed in. The child stays at the address it signed in at, also when an adult has changed it in the settings since |
| **Reset this Mac** with the servers forgotten | Every sign-in and all data of the web pages go too. Kept films stay, and show again after signing in. What could not be removed is named. Films in a folder that the Electron app uses too are left alone |
| The app is killed | Its server ends by itself within seconds. Until then nobody else starts one on the same data or resets it |
| Servers behind Cloudflare Access | They open as web pages. Films cannot be kept from them |
| MKV | The same engine, rule and switch as on the iPhone. Kept films stay repacked copies. While a film plays, the engine listens on all of the Mac's network addresses, because it was made with AirPlay in mind; its address holds a random key and ends with the film |
| Signing | Even a build for oneself has to be signed, because the sign-in lies in the keychain |

**Missing:** looking for updates and installing them, notarising and a disk image, taking over the data of the Electron app,
the choice of a system FFmpeg.

**Not tried:** a real television over AirPlay, a real NAS, Cloudflare Access, sharing with the home network, sleep and wake, a second display, battery over a whole
film, HDR, direct playback on the page of a server behind Cloudflare Access, protected films, styled subtitles without the server, opening at login, and a Mac other than that one. The comparison with Electron that the
[trial](#order-of-work) asks for was only begun: a 4K film started in 0.47 s and dropped no frames in 45 s.

## 1. What is gained and what is lost

| Gained | Why |
| --- | --- |
| Films for a trip from a server elsewhere | Electron has only **Save to this device**: a plain file that cannot be resumed and has no page, no position and no next episode |
| A smaller download | The 0.9.68 disk image is 165 MB. A native one is estimated at 60 to 70 MB ([below](#download-size)) |
| Apple's own decoding, HDR and picture in picture | The same engine as Safari, so what is fixed for Safari and the iPhone helps here too. AirPlay does not come by itself: the web's player has it [switched off everywhere](playback.md#remote-playback), so the app [hands the film to Apple's player](airplay-spec.md#the-mac-app), as on the iPhone |
| MKV without conversion, later | [AetherEngine](#5-mkv-and-other-files) runs on macOS and cannot be put into Electron's page |
| Protected films, perhaps | Safari plays them with FairPlay. Whether the web view inside another app may do it is **not known**: the question got no answer within 3 seconds in a bare test program, which is no proof either way |
| Fewer security updates to follow | WebKit is updated with macOS. Electron brings its own Chromium, and each release of ours fixes only what it carries |

| Lost or made harder | What to do about it |
| --- | --- |
| One shell for three systems | The largest cost. Every later change of the shell is made twice, in Swift for the Mac and in TypeScript for Windows and Linux |
| Chromium's playback | The server repacks MKV for every browser, so that does not change, but WebKit has limits of its own. The whole player has to be walked through again on the Mac |
| The shell's own pages | Welcome, setup, settings, errors and toasts are React pages behind `window.stremioShell`. They can be shown in the web view as they are, with the same messages answered in Swift |
| Tests | Playwright drives the Electron shell and cannot drive this one. Its 17 scenarios need a native counterpart |
| Older systems | Electron 45 runs from macOS 13, this app would need 14.4 |
| Being signed in | Cookies cannot be taken over from Electron. Everybody signs in once more |

If the owner did not need films for a trip, signing the Electron app would be the better use of time.
The trip and the engine are what justifies a second shell.

## 2. The server inside

### Who starts and stops it

The app does, with the rules of `desktop/src/local-backend.ts`, which are good and stay:

- It starts only when **This Mac** is chosen and stops on a change to another server and on quitting.
- It listens on `127.0.0.1` on a remembered port, or on a fixed port when shared with the home network.
- A start counts once the server says it is ready and `/api/status` answers.
- Stopping asks politely, waits 5 seconds and then ends it by force.
- A crash returns to the app's page with a button. A planned restart, after a restored backup, does not.

Today Electron runs the server with its own Node (`utilityProcess`) and talks to it through
`process.parentPort`, which exists only there. Under a plain Node the server finds no such port and says
nothing to its parent (read, `server/src/server-start.ts`). A small start file in the app closes the gap:
it provides `parentPort` over a pipe and then loads the server, so **the server needs no change**.

The same pipe solves a new danger. A child started by a Swift app outlives it when the app crashes. The start
file therefore ends the server when the pipe closes.

### Node and FFmpeg

- **Node:** the official build, the same version as the Docker image, pinned with its checksum. Today that
  is 26.15.1, for macOS 13.5 or newer. The server has no compiled npm packages, so nothing else is needed.
- **Node has to be signed again.** The official file carries `com.apple.security.get-task-allow`
  (measured), and [Apple refuses to notarise](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
  anything with it. Signed with the hardened runtime and only `com.apple.security.cs.allow-jit`, Node
  26.15.1 ran, with SQLite, fetch and compiled code. Without that permission it crashed at
  once (both measured, signed for this Mac only and not notarised).
- **FFmpeg:** the build of `desktop/scripts/build-ffmpeg.sh`, unchanged, with the same licence files.

### Sandbox

**None**, as today. The hardened runtime is on, because notarisation needs it.

- Apple [requires the sandbox only in the Mac App Store](https://developer.apple.com/macos/distribution/)
  and recommends it elsewhere.
- Libraries may lie anywhere: on external disks, on network drives, in a folder typed as a path. In a sandbox
  each would have to be chosen in a dialog and access to it handed on to Node.
- Apple's guide gives a [helper in a sandbox](https://developer.apple.com/documentation/xcode/embedding-a-helper-tool-in-a-sandboxed-app)
  just two entitlements. Node needs a third one, and whether that works was not tried.
- The Mac App Store would also [forbid our own updates](https://developer.apple.com/app-store/review/guidelines/)
  (2.4.5). It is not proposed.

The price is that a fault in the server can reach all files of the account. That is so today as well.

### Data folder and moving over

The new app keeps using today's folder, `~/Library/Application Support/@stremio-offline/desktop`, and does
not copy or rename it. The films stay where they are.

| Taken over as it is | Not taken over |
| --- | --- |
| `instance/` with accounts, library, positions and settings | Cookies: sign in once more |
| `media-server.key`, without which stored passwords of media servers cannot be read | What a page remembered in the browser, such as the volume |
| `connection.json`, `startup.json`, `local-settings.json`, `local-backend.json`, `download-folder.json`, `shell-prefs.json` | `window-state.json` |

To lose nothing:

1. Before its first start on existing data the app copies `instance/` aside, with the key. Films are not in it. An old install
   keeps them in `downloads` beside it, and they are left alone.
2. Two apps must never run the server on one folder. No lock on the data folder was found in the server, and Electron's
   own lock knows only Electron. The new app looks for a running old one and asks for it to be closed.
3. The finished app keeps the bundle identifier `com.stremiooffline.desktop` and the name, so it replaces the old one in
   Applications instead of standing beside it. The preview before it has a name, an identifier and a data folder of
   its own, and starts on a copy of `instance/`.
4. The way back is the copy from step 1. An older server refuses a database that a newer one has changed.

macOS will probably ask again for access to folders and to the local network, because it
[knows an app by its signature](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)
and today's app has none (assumed).

### With the window closed

As today: the app stays in the Dock, the server goes on with downloads and sharing, and a click opens the
window again. Quitting asks when something downloads or plays. The Mac is kept awake while it downloads or streams to
another device, but not with its lid closed. **Open at login** stays, through
[`SMAppService`](https://developer.apple.com/documentation/servicemanagement/smappservice).

A server that runs without the app, as a system service, is not proposed. It would need its own way to
update, to stop and to say that something is wrong. A Mac that is a server all the time can use Docker.

## 3. What can be shared with iPhone and iPad

| Way | For | Against |
| --- | --- | --- |
| **"Designed for iPad"** on Apple silicon | No work at all; Apple runs the iPad app as it is | An iPad app cannot start another program: `Process` does not exist there (measured by compiling). So no server inside. Outside the Mac App Store [Apple does not offer it](https://developer.apple.com/macos/distribution/), except for testing |
| **Mac Catalyst** | The iPad app's screens compile almost as they are; may be shipped from GitHub | `Process` is refused here too (measured: *unavailable in Mac Catalyst*). The server would need a lower-level start or a second helper app. AppKit is available only in part. AetherEngine does not list Catalyst among its platforms |
| **A Mac target in the `ios/` project** | One project, one place for changes | 10 of the 20 files in `ios/App` use UIKit. Most of the rest draws phone bars, which the Mac does not want. It ties the Mac to a project that is changing now, for little gain |
| **A small app of its own on the shared packages** | Full macOS: child processes, menus, windows, Dock, updates. Shares what is worth sharing | A third Apple project to build, sign and test |

**Recommended: the last one**, in SwiftUI, with AppKit where windows and menus need it.

What it shares is already prepared. Both packages name macOS 14 as a platform and their tests run on a
Mac in every pull request that touches them:

| Part | Lines of Swift | On the Mac |
| --- | --- | --- |
| `apple-core` | about 13,000 | As it is: talking to the server, sign-in, positions |
| `ios/Phone` (kept films, moving between server and device) | about 7,400 | Nearly as it is |
| `ios/App` (screens, web view, transfers) | about 4,600 | The web view's bridge and the transfers are adapted, the bars are not needed |
| `desktop/src` | about 5,900 of TypeScript | Its rules are written again in Swift, without what serves Windows and Linux |

The Mac window shows the **web's own wide layout with its own bars**, as Electron does. The app says who it is with
`StremioOfflineMac/` in the User-Agent. The web then offers what the app can do without hiding its bars, and the
list of devices can call it a Mac. This is a small change in `web/src/embedded.ts` and in the server.

Two pieces of `ios/App` are worth moving into a shared package when the Mac needs them, not before: the bridge
between the page and the app in `WebPage.swift`, and `PocketCarrier.swift`. `Awake.swift` stays on the
phone: `BGTaskScheduler` does not exist in a Mac app.

## 4. Films kept for a trip

The rule: **kept means that it plays on this Mac with no network.** What that takes depends on who has the film.

| Connected to | Where the film is | What *kept* means |
| --- | --- | --- |
| This Mac's own server, library on its disk | Here already | Everything is kept. Nothing to choose, no second copy. **Watch offline**, trips and *In this device* are not shown |
| This Mac's own server, library on a network or external disk | Not here, though the server reads it as its own | Not covered at first. Save it into a library on the Mac. Later the app could mark such titles as *not on this Mac* |
| This Mac's own server, a film from an addon or from Jellyfin, Emby or Plex | Elsewhere | **Save to the library**, as today. Following a show brings its next episodes the same way |
| Another server, such as a NAS | There | The pocket, as on the iPhone: *In this Mac* as a library, next episodes, lists, Favourites and a trip |

For a NAS there was a second way: the Mac's own server could fetch films from the NAS into its own
library. It is not proposed. It would be a second household with its own accounts and positions, and what was watched
on the plane would have to be carried between two servers. The pocket has solved this: it belongs to an account of the
NAS and sends the positions back.

What follows from that:

- **The two do not mix.** Films of the Mac's own server and films kept from the NAS are two places, and the Server menu
  chooses between them. The own server does not run while the NAS is chosen, as today.
- **When the NAS does not answer,** the app opens the kept films. Today it falls back to the Mac's own
  server. That stays only for an account with nothing kept.
- **Place:** the pocket lies in `Application Support`, one folder per server and account, left out of backups as on the phone.
  A MacBook has room; a choice of an external disk can come later.
- **Transfers** are handed to the system as on the phone. On a Mac they should go on after the app quits, and they stop
  while the Mac sleeps. The first was tried and is so, the second is assumed. The app keeps the Mac awake while it fetches, unless the lid is closed.
- **No mobile data**, but a phone's hotspot is the same trap. The app asks the system whether the connection is
  *expensive* instead of whether it is mobile.
- **Child accounts** cannot keep films, as on the phone.

Still to check: whether the Mac's own server starts and plays without any internet connection. Nothing found in the code
prevents it, but it was not tried. For an owner on a plane it is the first thing that has to work.

## 5. MKV and other files

Apple's web view does not open MKV or DTS (measured: it answers no to both). It says yes to HEVC 10-bit, AC-3, E-AC-3, VP9 and AV1
on this Mac. An older Mac without an AV1 decoder will differ.

| | Bundled FFmpeg | AetherEngine |
| --- | --- | --- |
| How | The server repacks the film as it is watched, the page plays it | The app opens the file itself, natively, over the page |
| State | Works today, the same for every client | In the apps for Apple TV, iPhone, iPad and in this preview |
| 4K HDR10 MKV with E-AC-3, first picture | 206 ms | 77 ms |
| Moving to another place | 684 ms | 147 ms |
| Written to disk while 60 s were watched | 1,028 MB | Nothing |
| Server's processor time for those 60 s | 14.5 s | 3.0 s |
| Styled subtitles, watching together, the player's menus | The web's player has them | Each has to be connected |
| Needs | macOS 12 | macOS 14.4, about 12 MB more to download |

The numbers come from the [trial for Apple TV](https://github.com/NickRabit/stremio-offline/blob/experiment/tvos-mkv/experiments/tvos-mkv/DECISION.md),
measured on a Mac with AetherEngine 7.87.0.

**Both are in the preview**, by the same rule and with the same code as on the iPhone. When
the server runs on the same Mac, the gain is quicker moving and less written to the SSD, and a fast Mac hides
much of that. With a NAS the gain is larger, because the NAS does no work. For kept films the original file can be
kept instead of a repacked copy.

FFmpeg stays in the app in any case. The server uses it for downloads, previews, inspecting files, and for
what AetherEngine cannot play or gives up on. Protected films always stay with Apple's player.

**Licences.** AetherEngine is LGPL-3.0, its FFmpeg LGPL-2.1 in dynamic frameworks. The App Store exception is not needed
here. [licensing.md](licensing.md) would gain Node, AetherEngine and its frameworks, and lose Electron and
Chromium for the Mac. The app would carry two FFmpegs, and security fixes of both would be ours to follow.

## 6. Shipping

### Signing and notarising

A Developer ID certificate exists since 2026-12-29. **The app for distribution is built, signed and notarised on the
owner's Mac with one command**, as the owner decided the same day:

- The main reason: GitHub often has no Mac free, about a quarter of the jobs that need one do not get it.
- The certificate stays in the keychain of that Mac. GitHub does not get it.
- There is no runner of our own, because the repository is public.
- Notarising needs an API key of its own, not the one for TestFlight.

The command is `scripts/release-mac.sh`. The workflow for signing on GitHub never ran and is gone.

**This does not have to wait for the native app.** Signing today's Electron app removes the detour through *System
Settings* on first launch now, and tries the certificate, the key and the command before the new app needs them.

For the native app every program inside is signed from the inside out with the hardened runtime and a timestamp: Node, FFmpeg,
FFprobe, the updater, the frameworks, then the app.

### Updates

Today the app announces a release and opens its page. A native app can install it with
[Sparkle](https://sparkle-project.org/documentation/) (2.11.2, macOS 12 or newer): it checks a list published with the
release, verifies a signature of our own beside Apple's, and replaces the app.

- An update waits while something downloads or plays. The server is stopped first.
- A copy of `instance/` is made before the first start of a new version whenever the database is going to change.
- The Sparkle key is one more secret to keep. Sparkle lets an update change either that key or Apple's certificate, never
  both at once.

### Which Macs

| | Proposal | Why |
| --- | --- | --- |
| Lowest macOS | **14.4** | AetherEngine needs it, Node 13.5, the shared packages 14. Every Mac with Apple silicon can run a newer one |
| Intel | **No**, as today | macOS 27 [runs on Apple silicon only](https://www.macrumors.com/2026/06/09/macos-golden-gate-marks-end-of-era/), and Node supports Intel Macs in version 26 [until early 2028](https://github.com/nodejs/node/blob/v26.x/BUILDING.md). An Intel Mac can use Docker or a server elsewhere |

### Download size

| Part | Compressed |
| --- | --- |
| Node 26.15.1, without debugging symbols | 26 MB |
| FFmpeg and FFprobe | 19 MB |
| Server, web pages and the Swift app | 5 to 10 MB, a guess |
| AetherEngine, later | about 12 MB |
| **Together** | **about 50 to 55 MB, later 60 to 70 MB**, against 165 MB today |

Node and FFmpeg were measured, FFmpeg from an older installed build. The best compression a disk image offers is
similar but not the same, so expect some megabytes more.

## 7. Windows and Linux

They stay on Electron, with the same server, the same web pages and the same shell pages. Nothing changes for them.

- `desktop/` stays. When the Mac moves out, its Mac parts go: packaging, icon, `build-ffmpeg.sh` (moved
  to `mac/`), the macOS workflows and tests. The code that differs by system stays for the two others.
- Films for a trip do not come to Windows and Linux with this. The pocket is written in Swift. If somebody asks,
  it is a task of its own.
- The Mac gets its own column or notes in [What each client can do](tv-clients.md), because it is no longer
  the same shell.
- Shared rules, such as which address may open in the window or which folder is refused for downloads, exist twice from then
  on. Tests with the same table of cases for both keep them alike.

## Order of work

Every slice ends in something that can be used or decided. Electron ships until the last one.

0. **Trial, thrown away afterwards.** The riskiest assumption is that *the web client in Apple's web view is at least as good on the
   Mac as in Electron*. If it is not, the only native way left is to draw all pages natively, which nobody wants.
   One window with a web view, Node as a child with the start file, the bundled FFmpeg, and **a copy** of a data folder on
   a port of its own. Signed, notarised, downloaded and opened as a stranger would.
   - Compared with Electron on the same Mac: ten kinds of files, start, moving, dropped frames, processor, memory and
     battery over a whole film; styled subtitles, full screen, second display, sleep and wake, media keys,
     **Save to this device**, uploading a backup; a protected film; the server with the network off.
   - **Go on** when no function of the web is lost without a known remedy, start and moving are no more than 150 ms or 10 % worse, and
     no more frames are dropped.
   - **Stop** otherwise. Then the Electron app is signed and stays, and this page says why.
1. **The server inside:** start, stop, crash, restart, sharing, sleep, quit with a question, login item, choosing
   folders, setup and settings with the shell's own pages, ten languages, **Reset this Mac**, **Recover an account**.
2. **Servers elsewhere:** saved servers, the Server menu, saving a file, sign-in through Cloudflare Access.
3. **Moving over and updating:** taking over the Electron folder, the copy aside, Sparkle, building and signing with
   one command on the owner's Mac. The first version for others, a preview beside the Electron app and on a copy of its data.
4. **Films for a trip** from another server: the pocket, transfers, *In this Mac*, moving to it when the server is away.
   This is what the owner asked for. It comes fourth because it needs the second and is worth little in an app nobody can
   install. If the trip is urgent, it can go before the third for the owner's own Mac.
5. **AetherEngine**, once it is proven on iPhone and iPad. Done in the preview.
6. **The end of Electron on the Mac**, after two releases without a serious fault. The app takes the old one's name, identifier
   and data folder.

## Decided by the owner

On 2026-12-30:

| Question | Decision |
| --- | --- |
| Pages | Those of the web in a native window, as on the iPhone |
| Which Macs | Apple silicon with macOS 14.4 or newer, no Intel |
| Films kept from the NAS and the Mac's own library | Apart; one is chosen in the Server menu |
| The NAS does not answer | The kept films open instead of the Mac's own server, when something is kept |
| Updates | Installed after a click, never during a film or a download |
| Signing today's Electron app | Now, as a task of its own, on the owner's Mac |

These follow from the approved direction and were not asked one by one. The owner may still change them:

- A second shell is worth maintaining only if the trial passes.
- One new sign-in on the Mac, because there is no safe way around it.
- No Mac App Store. Its sandbox and its ban on our own updates do not fit a server.
- Both apps are offered until two releases have passed without a serious fault.
