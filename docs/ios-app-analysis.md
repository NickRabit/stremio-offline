# iPhone and iPad technical analysis

The [product specification](ios-app-spec.md) sets the order. The first release replaces
the Home Screen app, including administration. The first offline release proves one round
trip from a local library to the device and back. The contracts below are proposals.
The hardware trials are pending. Forum reports in the specification suggest failure cases
to reproduce. They do not establish how often other apps fail.

## Measured so far

On 2026-12-27, on a Mac with Xcode 27.3, against main at `55b0263fe`. None of it was run on a
phone.

| Question | Result | What follows |
| --- | --- | --- |
| Does the shared Swift package build for iOS? | Yes. `.iOS(.v17)` in its manifest was the only change. Both targets built for the simulator | The rules for watching carry over. Nothing in them has to be rewritten first |
| Does the system resume a file of our own library today? | Yes. A 120 MB file sent the way the server sends one was cancelled after 20 MB. The system asked for the rest with `If-Range` and our weak ETag, got 206, and the joined file had the right SHA-256 | Downloading a library file needs no new server work for resume inside the life of its link |
| Does it resume a file that comes through the proxy? | No. Without an ETag or Last-Modified the system gives no resume data at all | The proxy has to pass both on, and send `If-Range` to the source. Until then a break means starting again |
| Does the candidate engine support the proposed minimum? | AetherEngine 7.87.0 asks for iOS 17.4 | Make 17.4 the minimum if it is chosen. Every device with iOS 17 can have it |
| How much of the web is there to copy? | About 54,000 lines without tests and texts, about 280 server addresses, 3,972 texts, 121 icons | See [the inventory](#inventory-of-the-web) |
| How much of it does the shared package know? | 11,900 lines for watching and for the settings the TV has. 886 of the texts. Nothing of administration | Administration is new work, not a port |

The resume test used a small server with the same `res.download` call, and a foreground session on
macOS. A background session on a locked phone is still the first trial.

## Decisions before the first screen

| Decision | Cost if deferred | Smallest useful step now |
| --- | --- | --- |
| Who owns the data? | A late response can populate another account's Home | Give each signed-in context its own store and generation. Drop stale results |
| What identifies a play? | A rename can orphan a position, or two cuts can share the wrong time | Carry the title or episode key, copy identity, edition and play session through the player |
| Where do writes go? | A failed request can lose the last position on exit | Commit the local change and its pending operation together. Enable replay only with server support |
| Which files can play? | A container name can select a file whose video or subtitles fail | Probe tracks and test both engines on both devices before choosing defaults |
| How does the app know the server? | A new address can create a second library or receive the wrong credentials | Bind approved addresses to one installation during sign-in. Scope credentials to each origin and prove the server before sending them |

Leave the rule scheduler, trip planner and conversion queue until manual downloads work.
A prototype can measure a local file transfer without committing the server to a conversion format.

## Code to reuse and gaps to close

Baseline for this review is main at `55b0263fe`. Recheck the web inventory before each section ships.

| Existing implementation | Consequence for iOS |
| --- | --- |
| [Swift package](../apple-core/Package.swift) and [TV project](../apple-tv/StremioOffline.xcodeproj/project.pbxproj) | Moved to `apple-core` with iOS 17 added, so that both apps use it. Run the TV app's tests after each change to it |
| [Client](../apple-core/Sources/OfflineCore/Client.swift) and [Address](../apple-core/Sources/OfflineCore/Address.swift) | Reuse cookie handling, account changes and proxy paths. A base URL keys cookie storage today. Keep that boundary when home and away share content |
| [PlayKeeper](../apple-core/Sources/OfflineCore/PlayKeeper.swift) | Preserve the distinction between a known title and a server item. Keep live heartbeats online. Record durable viewing events separately so replay cannot manufacture an active viewer |
| [Device routes](../server/src/routes/device.ts) and [ticket store](../server/src/index.ts) | The in-memory map has a 24-hour lifetime and a 500-ticket cap. GET checks the session. A season cannot depend on minting all its tickets days ahead |
| [Progress writes](../server/src/routes/personal.ts) and [Trakt history](../server/src/trackers/trakt-client.ts) | Progress uses server receipt time and can trigger a live scrobble. The history writer already accepts watched_at. Feed accepted offline completions to history once |
| [Account roles](../server/src/account-roles.ts), [child policy](../web/src/child-policy.ts) and [account guide](users.md) | Child mode overrides download rights. A remote order must pass the receiving account's policy even when an administrator sent it |

### Layers

| Layer | Holds | Rule |
| --- | --- | --- |
| Shared package, moved to a folder both apps use | Server calls, accounts, titles, sources, resume, search, party, player rules, and the local store with its queue | No page, no platform check. The store asks the app where files may lie. A change has to pass the TV app's tests |
| Shared engine | The player behind one interface, AVPlayer first | The page never learns which engine plays |
| Phone model, a new target tested on a Mac | State of each page, administration, drafts | No SwiftUI. This is where the cases of `Page.test.tsx` go |
| Pages | SwiftUI for iPhone and iPad | Draws the model and passes on touches |

`HeldArrow`, `Idle`, `LiveReceiver` and `CardGrid` are for a television. They can stay in the shared
package unused; moving them out is not worth touching the TV app for.

Three things must not come from the TV app:

- **Texts.** The TV gets its texts through the list of the Android app. The phone needs nearly all
  of the web's, so its own generator reads `web/src/i18n` directly and leaves out only `desktop.*`.
  The `tv.*` texts stay, because the shared package uses many of them, for example for errors of
  signing in. Where such a text speaks of a television, the phone needs its own. A test looks up
  every key the shared package names. The set includes every `err.*`, because the server sends keys no page mentions. Keep the
  naming of `scripts/android-strings.mjs`; the shared package already looks texts up by it, so the
  larger set can take the place of the smaller one. A check fails when the output is stale.
- **Colours and icons.** Those are the TV's. Take the phone's from `web/src/style.css` and the icons
  the web imports from Lucide, and generate them too. A few models of the shared package return the TV's
  `Tone` and `Glyph`, so `Look.swift` cannot simply be replaced: let the models say what a thing means
  and each app choose its colour and icon. The [licences](licensing.md) name Lucide for the web; add
  the app.
- **Layout.** The web changes at a width of 700 and 980 points and at a height of 500. Use these numbers,
  not Apple's size classes: an iPad in split view then gets what the web shows in a window
  of that size.

## Inventory of the web

Lines are without tests and only say how large a part is. *Shared* says what the Swift package
already does for it.

| Area | Main files, lines | Shared | Watch out for |
| --- | --- | --- | --- |
| Frame of the app, catalogue, dialogs around a title | `App.tsx` 6,037 | Catalogue and its paging | One component holds the state of eleven pages. List it page by page, not as one file |
| Library | `RemoteLibraryBrowser` 2,632, `LocalLibraryDetail` 645 | Browsing, favourites, Play random | Selecting many titles at once and every change to files are new |
| Player | `Player` 3,523, sound, HLS and subtitle helpers about 1,200 | Sources, resume, segments, subtitles, conversion | HLS and browser workarounds have no place here. The menus and their order do |
| Title | `CatalogueTitleDetail` 740, `LibraryTitleDetail` 783, extras, episodes and sources about 1,200 | Nearly all | The gallery, trailers and dialogs for files are new |
| Home, search, people | about 2,800 | Nearly all, moving and hiding rows of Home too | Adding rows to Home and changing their filters is new |
| Lists, following, downloads | about 2,400 | Reading, adding, following | Importing, ordering and linked lists, the calendar, decisions waiting for a person, ordering the queue |
| Sign-in, profiles, second factor | about 2,100 | Sign-in, profiles, PIN | Turning on the second factor, changing a password, first start of a new server |
| Phone as a remote, watching together | about 1,500 | Watching together. The remote is known only from the receiving side | Sending to a television and joining what plays there |
| Personal settings | `SettingsPage` 1,047, notifications 534, devices 556 | Languages, start page, playback, look of subtitles, skipping, order of sources at home and away, name of the device, search history, Trakt | Appearance, notifications, the list of devices, own addons, access for other apps |
| Administration | about 6,700 in some twenty files | Nothing | See [the order of work](#order-of-work) |

What the web remembers in the browser is part of the copy. More than twenty keys hold the start page, tile
sizes, where to save, volume, zoom and speed, the order of sources on this device, folded
panels and dismissed hints. For each, write down whether it belongs to the device or to the
account, and keep it the same way. After the move from the web app the person sets
these again, once; the app cannot read them from Safari.

### Proving web parity

Use [the client comparison](tv-clients.md) for coverage and the running web build for behaviour.
The comparison groups all administration into one row and still marks the unified title page
in progress. Record the web commit, route, entry action, visible controls, keyboard and touch
actions, loading, empty, refused and failed states for each comparison. Link each difference
to an owner decision or an open issue. A temporary web screen counts as unfinished.

| Work in order | Reference | Failure to exercise on phone and tablet |
| --- | --- | --- |
| Sign-in, second factor, remembered profiles, PIN, child mode | [Login](../web/src/Login.tsx), [profile switcher](../web/src/ProfileSwitcher.tsx) | Change account while the old Home request is in flight. End the child session and try to leave without adult approval |
| Home, shelves, catalogues, library, search, people, lists | [Home](../web/src/Home.tsx), [search](../web/src/SearchEverywhere.tsx), [lists](../web/src/ListsPage.tsx) | Return from a result after a refresh. Preserve scroll, filters and account-specific history |
| Detail, episodes, sources, follow, save, downloads | [Title actions](../web/src/title-actions.ts), [source chooser](../web/src/SourceChooser.tsx), [downloads](../web/src/DownloadsPage.tsx) | Lose a source or a library right while the chooser is open. Recheck before saving |
| Player, remote control and parties | [Player](../web/src/Player.tsx), [TV control](../web/src/LiveTv.tsx), [party](../web/src/Party.tsx) | Fail a source switch. Restore position, track choices and prior source. Check host and guest reconnect separately |
| Personal settings and server administration | [Section registry](../web/src/settings-sections.ts), [settings](../web/src/SettingsPage.tsx), [file actions](../web/src/LibraryTitleDetail.tsx) | Lose admin rights during an edit. Disconnect after a move or restore. Read the resulting state before offering another attempt |

Track all eight personal sections (general, appearance, home, playback, sources, privacy,
notify, account) and ten server sections (libraries, addons, rules, downloads, remote,
users, security, services, backup, diagnostics). Include actions outside Settings such as
statistics, file identification, bulk changes and deletion. Check restricted mode, custom
roles and a viewer without save permission as well as admin and child accounts. Test all
web languages for missing keys, long labels and plural forms. Check iPad split view,
hardware keys, VoiceOver focus, larger text and dismissal with unsaved edits against
[the UI conventions](ui-conventions.md).

During migration, open only the requested server page in an isolated web view. Establish
the current session for its configured origin, with no credential in the URL. Clear its
state on switch or sign-out. Reconcile native data on return. Never queue administration
for offline replay. Remove the bridge before declaring parity.

### Server discovery and notifications

The current status response reports health and build information. Two healthy installations
can give the same answer. The server already keeps the name of a device
and knows phones, but it recognises a client by its User-Agent (`deviceDescription` in
`server/src/sign-in-history.ts`) and lists one it does not know as *Unknown*. The app needs a line there. It must
not use the Apple TV's, or other phones would offer to play on it. Pair each address explicitly: the person signs in to it once, and
the app keeps its proxy path and a session of its own. No credential moves between origins.
Use normal certificate validation for HTTPS.

Many home servers run on plain HTTP at a private address, and entering such an address stays
as simple as on the web. The same address can belong to a stranger's device in a hotel, so
**the app has to recognise its server before it sends the session cookie**. An ID read from
an authenticated response comes too late, and an ID alone can be copied. Let the server keep a
key pair and give the app its public key when signing in. After every change of network the app sends a
random challenge without credentials and continues only with a valid signature. This is new
work on the server. It does not protect plain HTTP from somebody who relays the traffic; away
from home the guide keeps recommending HTTPS or a VPN. Older servers without the challenge get
the cookie at a private address only after the person confirms the network.

Stop on a captive portal, unexpected redirect or mismatched installation.
Test the first local connection in the foreground with permission granted and denied
([Apple local network privacy](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)).

For the owner's deployment, keep the [APNs provider key](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)
on the trusted provider. Bind each registration to the installation, account, app environment
and current token. Unregister on sign-out. Hide titles on shared devices by default.
Other self-hosters cannot be given the owner's private key. Before promising the same push
experience to them, choose between a separately operated relay with consent and their own
signed deployment. Measure the remaining gap with ntfy. A [background notification](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app)
can be delayed or dropped. Fetch pending orders on launch and reconnect even if no push came.

A free Apple ID has no push at all. The section of notifications can be built and tried with ntfy, but its
part on the phone is finished only after the paid membership is renewed.

## Order of work

Each slice ends in something the owner can use on the phone. Until a page is native, its item opens the
web page inside the app, so nothing is missing from the first slice on. The same holds for a single
button: a native page shows it in its place, and it opens the web at that title or section. Within a
slice, server changes go first, in a pull request of their own, because clients update later than the
server.

The web cannot be opened that way yet. `App.tsx` takes only `?open=following` and `?open=downloads`; every
other page, title and section is a state without an address. Slice 1 therefore starts on the web, with a
fixed list of what may be asked for: each page, each section of the settings, a title by kind and ID and
an item of a library. An unknown value opens the start page. Links from notifications can use it too.

| Slice | Contents | Done when |
| --- | --- | --- |
| 1. Ground | Package moved, texts, colours and icons generated, the bottom bar with *More* and the wide layout, first start of a new server, sign-in, second factor, profiles, PIN, child accounts, addresses inside the web and the web page inside the app | Three accounts switch without a trace of each other. The TV app's tests still pass. GitHub checks that the generated files are current |
| 2. Watching | The local store and its queue, Home, title page, episodes, sources, a player with every menu of the web. Favourite, list, status, follow and save on both, because the shared package can do them. Actions with files open the web until slice 9 | A series can be watched for a week without the web app |
| 3. Finding | Catalogues, libraries, search with history, people. Actions with files open the web until slice 9 | Back returns to the same place with the same filters, as the web's tests describe |
| 4. My things | The numbers at Following and Downloads in the bar, favourites, continue watching, lists, following with its calendar, the page of downloads with what an administrator may do there | Every action of those pages works for an administrator and an ordinary account, also on many items at once |
| 5. With others | Phone as a remote, watching together | Tried against a real television and against the web as the other side |
| 6. My settings | The eight personal sections. Own addons under *Sources* open the web until slice 8 | A change shows on the web and the other way round |
| 7. Administration: downloads and rules | Settings of downloads, rules, network at home and away | Read back on the web after each saved change |
| 8. Administration: addons and services | Addons and their order for the server and for an account, keys of services, delivery of notifications | As above. Secrets never reach a log |
| 9. Administration: files | Libraries, media servers, identifying, renaming, moving, splitting, deleting, scanning | A connection lost in the middle shows the real state, never a guess |
| 10. Administration: people | Accounts, roles, access, devices, sign-in rules and attempts | An administrator with fewer rights sees what the web shows them |
| 11. Administration: the rest | Backup and restore, statistics, diagnostics and logs | A backup made and restored on the demo server |
| 12. Proof | Both walked side by side, the list of differences closed, the web page inside the app removed | The owner deletes the Home Screen icon |

The store and its queue wait for slice 2, because nothing in the first one writes to them. The numbers in
the bar come with the pages that know them.

Until slice 12 the queue on the device only holds what waits to be shown or tried again while the app
runs. `POST /api/progress` stamps the time of arrival, so a position left over from yesterday must not be
sent by itself later. Each waiting change already carries its identifier and time, and sending after a
return is switched on together with the server's events.

Slices 7 to 11 follow the proposed order in the specification. The owner may change it without touching
the rest. Notifications of slice 6 wait for the paid membership; the others do not.

### Keeping the copy true

- The web keeps changing meanwhile. From slice 1 a script compares the texts of the web with those
  the app uses, page by page, with a file of reasons for the rest. It starts as a report and
  becomes a required check at slice 12.
- GitHub does not build the TV app today, only its generated files are checked, and Mac runners are
  scarce. Do the same for the phone: generated files and texts on GitHub, building and tests
  by a script on a Mac before every merge. The tests of the phone model run without a simulator.
- A change on the web after a page was copied goes to the app in the same pull request, as for
  the other clients.

### Server work and when it is needed

| Change | For | Needed by |
| --- | --- | --- |
| Recognising the app by its User-Agent | Signed-in devices, signing one out | Slice 1 |
| A proof of identity of the server | Two addresses, networks away from home | Before the second address is offered |
| Sending through Apple's push | Notifications | End of slice 6 |
| Passing ETag and Last-Modified through the proxy, sending `If-Range` to the source, refusing a part of another version | Resuming a download from an addon or a media server | Offline, useful to browsers today |
| Orders that survive a restart, events with their time, everything of a title in one answer | Offline | After slice 12 |
| Preparing smaller copies ahead | Offline, trips | After the manual round trip works |

Each new address also needs its rule for ordinary accounts and a decision for child
accounts (`USER_ALLOWED` and `CHILD_ALLOWED` in `server/src/roles.ts`), or it answers 403.
`web/src/child-policy.ts` only keeps the web from asking.

## First offline round trip

### Proposed records and operations

Scope every record below by installation and account. The server derives the account from
the session and checks device ownership. A device identifier alone grants no access.

| Record | Durable identity and contents | Lifetime |
| --- | --- | --- |
| Library entry | Title or episode ID, edition, source ID, library, localized page snapshot and asset references | Refresh independently of video. Preserve an explicit mapping across moves and identification changes |
| Order | Client request ID, target device, entry, quality, selected tracks, state, expiry and reason | Retrying creation returns the same order. Changing the selection creates a new revision |
| Representation | Immutable byte version, length, strong ETag, track manifest, optional digest | A different encode gets a new version even for the same title |
| Local copy | Representation, staged or verified path, system task ID, bytes, access grant, retention reasons | Publish only after verification. Remove bytes after the last entitled reference is gone |
| Pending event | Event ID, device sequence, play ID, target, base revision, operation, value and time evidence | Keep until the server returns a durable outcome |

1. Negotiate capabilities for orders, events and access refresh independently. On older
   servers keep the existing online behaviour. Explain which feature needs an upgrade.
   Never send a delayed position to the legacy progress endpoint.
2. Create an order. Authorize the requested source and device, reserve capacity and persist
   the order before acknowledging it. Return its ID, state, revision and any waiting reason.
   Poll changes by cursor, with a full refresh if the cursor expired. Preserve local edits.
3. When ready, return a manifest with the immutable representation, required assets and
   expiration. Issue renewable, narrowly scoped transfer credentials. Recheck session,
   device, library and save rights on renewal and every range request. After a server
   restart resume the order or explain what must be prepared again.
4. Save the verified result locally and acknowledge that exact revision. Retry a lost
   acknowledgement safely. Cancellation invalidates outstanding transfers. A late completion
   cannot resurrect a cancelled order. Reclaim expired server copies after the last lease.
5. On reconnect verify the endpoint and refresh access first. Apply revocations before
   showing refreshed data, then exchange events and reconcile orders. A timeout leaves the
   last valid offline grant intact until its expiry. An explicit denial locks it immediately.

### Transfer and storage failures

The [remote proxy](../server/src/routes/device.ts) forwards length and range headers but
drops ETag and Last-Modified, and then [the system cannot resume at all](#measured-so-far). An assembled HLS
response starts at HTTP 200. Local files leave with a weak ETag made of size and time, which the system
accepts for its own resume. An order that lasts for days needs a strong one: a file replaced by
another of the same size and time would pass unnoticed. Start with a stable local file. Advertise resumable remote delivery only for a verified
upstream representation or a prepared snapshot. A rotating URL is insufficient evidence.

Use a persistent [background session](https://developer.apple.com/documentation/foundation/urlsessionconfiguration/background%28withidentifier%3A%29)
and reconcile its tasks with stored orders on launch. Schedule eligible episodes in advance
within the space budget. Prioritize earlier episodes and show actual availability. iOS controls
completion order. After a force quit, explain the interruption on next launch.

| Observation | Required behaviour |
| --- | --- |
| Resume data available | Use [system resume](https://developer.apple.com/documentation/foundation/urlsessiondownloadtask/cancel%28byproducingresumedata%3A%29) while valid. iOS can discard temporary files under pressure |
| Explicit range from retained bytes | Send If-Range with the strong validator. Append only a matching 206 with the expected start, total and version. Treat 200 as a fresh body. On 416 check for an already complete file or refresh the manifest |
| Expired session, HTML login page or changed version | Pause for sign-in, reject the body or discard incompatible partial bytes respectively. Show the reason before spending more mobile data |
| System download finished | [Move the temporary file](https://developer.apple.com/documentation/foundation/urlsessiondownloaddelegate/urlsession%28_%3Adownloadtask%3Adidfinishdownloadingto%3A%29) into staging before returning. Verify length, supplied digest, local assets, decoding and seeking. Defer expensive checks until foreground if necessary |
| Crash between move and database commit | Reconcile staging and published paths at launch. Recheck orphaned staged files. Withdraw Ready for a missing file and offer repair |
| Insufficient space | Reserve remaining bytes plus sidecars and working space against both the app limit and actual free space. Pause before evicting protected copies. Recheck on write failure |

Keep verified media outside purgeable caches and exclude it from backups. Protect files
through first unlock. Test a reboot before and after the first unlock. Keep credentials in
Keychain. Begin with account-isolated copies. Enable shared storage only with independent
grants and reference counts for identical representations. Never share page data, artwork
indexes, history or account-specific subtitles across profiles.

### Ordering changes from two devices

Use a revision per account, target and field. Save an operation and its local effect in
one transaction. On the server persist the resulting state, event receipt and required
outbox entries together. Return one result per ID with the canonical revision. Retry only
unacknowledged or transient failures. Repeating an ID with a different payload is an error.
Retain deduplication evidence across restarts and the full supported offline interval.
If a device falls outside that window, reconcile its snapshot before accepting old writes.

| Case | Expected outcome |
| --- | --- |
| Same play sends 42 minutes after 50 because of retry | Device sequence wins. A deliberate later seek to 42 still works |
| TV stopped at 20 before departure, phone finished later | Finish wins in both delivery orders. No stale TV heartbeat recreates Continue watching |
| TV starts a new viewing while the phone finishes offline | Keep the completion in history and preserve the new viewing. For competing unresolved positions offer both. Save the choice against both revisions |
| User clears a mark while an older completion waits | Keep the explicit removal as a revision even when the mark is absent. Separate watch history from the manual mark |
| List changed on both devices | Send add or remove per member. Preserve unrelated edits. A deleted list stays deleted. Offer to recover unsent additions to another list |
| Clock changed during flight or device restarted | Compare server time samples and elapsed time within one boot. Use causal revisions first. If ordering is uncertain retain both candidates and avoid inventing a watch time |
| Server commits and the response is lost | Replay returns the stored receipt. One history entry and one queued Trakt operation. Reconcile ambiguous provider responses before retrying |

Use explicit desired values for favourites and status. Resolve conflicting concurrent
values against the latest known revision and show unresolved changes. Bind a position to
its edition. Ask before applying it to a different cut. For two episodes of one show,
merge per episode first and then recompute the next episode using the normal server rules.

### Access, retention and trips

A remembered account needs an enrolled local unlock method to switch offline. Persist
failed-attempt delays across restarts. A child session stays restricted across sign-out,
server changes and relaunch. Check search, thumbnails, notifications, playback controls
and recent items for leaks. If an adult becomes a child, withdraw old grants on contact.
A future parent grant would need an explicit child allow-list, expiry, revocation and
separate audit trail. Keep that route disabled pending the owner's decision.

Distinguish a missing title, a closed library and a revoked device in access refresh.
Lock retained files after sign-out until the same account authenticates again. On removal
purge its snapshots, tasks and references. Explain any unsent changes before a voluntary
wipe. Never send them under the next account.

One copy can have a manual pin, several rules and a trip. Removing a trip drops only its
reference. Recompute the union before cleanup. Skip pinned, playing, partially watched and
unsynced items. When capacity is tight, show the uncovered hours and bytes. For example,
a 40 GB trip with 12 GB already verified and 35 GB of new selections needs 7 GB removed
from the selection even when the phone has ample free space. Count shared bytes once.
Show estimates until preparation yields exact lengths. Recheck build validity, grants,
tracks and files before departure. A missed overnight run must leave an actionable list.

## Boxes that travel

The owner takes a box to hotels and would like films with them on Apple TV and Android TV as well
(2026-12-27). It comes after the iPhone. Nothing here was tried on a box; it is what the documentation
and other people say.

| | Android TV | Apple TV |
| --- | --- | --- |
| Where | Internal storage, or the app's folder on a USB disk. [No permission is needed](https://developer.android.com/training/data-storage/app-specific) | Only internal storage, and there [only the folder for caches](https://github.com/OpenTubeX/OpenTubeX/pull/3964): on a real box the system refuses the usual folder for an app's data. The simulator allows it, so it proves nothing |
| Does it stay? | Until the app is uninstalled or the disk is taken out | Not promised, see below |
| What plays | Originals, MKV included | What AVPlayer opens, or MKV with the embedded engine |
| Who else does it | Common | We found nobody. [Apple's own TV app](https://support.apple.com/en-ca/118239) cannot download on a box, and in Infuse people have [asked for it](https://community.firecore.com/t/download-support-on-apple-tv/39314) since 2022 |
| To watch for | FAT32 ends at 4 GB a file. exFAT and NTFS depend on the box: [Google TV Streamer](https://aftvnews.com/google-tv-streamer-supports-external-exfat-usb-drives-and-app-storage-but-not-ntfs-drives) reads exFAT and not NTFS. A disk pulled out during a film | The iOS question for *how much space can I have* does not exist on tvOS |

### Will Apple TV keep the files?

Apple's [guide for tvOS](https://developer.apple.com/library/archive/documentation/General/Conceptual/AppleTV_PG/index.html),
last updated in 2017, promises an app 500 KB. Everything else may be deleted when space is low and
the app is not running, never while it runs. The release notes of tvOS 26 and 27 name no change.

A box with 64 GB makes that less likely and does not rule it out. The reports disagree:

- The owner of a 64 GB model saw Infuse lose its data [almost every day](https://community.firecore.com/t/frequently-getting-metadata-cache-cleared-message/17669)
  in 2019, with 40 to 50 GB shown as free. Its makers answered that this is how the box works. Nobody
  explained why free space did not help.
- Another in 2022 lost it on [a 64 GB model](https://community.firecore.com/t/infuse-deleted-its-cache-due-to-low-space-apple-tv-4k-64gb-2021-tvos16/39475)
  shown as full, although the apps took less than 1 GB. The system uses space of its own.
- Someone with 32 GB models says their small downloads [were never deleted](https://community.firecore.com/t/download-support-on-apple-tv/39314).

These are about small files of one app, not about 20 GB of films. So measure it on the owner's box:
a small app keeps 1, 5 and 15 GB in separate files, and on every start writes down what is left, the
free space and the time. Let it lie for two weeks of ordinary use, with other apps streaming, a night
unplugged and a restart. **If everything is there, offer downloads with a warning. If anything is lost, do
not offer them**, and leave the box to play what the phone has.

Even when it passes, the app checks its files on start and before a trip, never calls a film safe, and keeps
positions waiting to be sent among the 500 KB that stay, not beside the films.

### The way through the phone

A film in the iPhone can reach a hotel's television without any storage in the box:

1. **AirPlay.** iPhone and Apple TV [find each other without a common network](https://support.apple.com/guide/deployment/dep9151c4ace/web).
   It should work as soon as the phone has films. Try it with our player, with subtitles and 5.1.
2. **The phone as the source.** The app on Apple TV plays straight from the app in the phone. The picture is the
   original and the phone is only a remote, but its app has to stay open. Worth doing only if AirPlay
   disappoints.

### What can be shared

| Part | iPhone and iPad with Apple TV | Android TV |
| --- | --- | --- |
| Server: orders, copies, events, access | The same | The same |
| Store of copies, queue, checking, cleanup, sending events | The same Swift code | Written again in Kotlin |
| Cases that prove it: two devices, lost answers, a changed clock, a revoked right | The same files of inputs and expected results, read by the tests of both | The same |
| Pages | The TV's own | The TV's own |

Three things to keep now, so that nothing has to be redone:

- The server's records speak of a device and its kind, never of an iPhone.
- The store is in the shared package and learns from the app where files may lie and whether the
  system may delete them.
- A copy can be *missing* at any time, with a way to get it again. A phone needs it too, a disk that was
  pulled out and Apple TV need it all the time.

Android TV comes first: the storage is dependable, it plays originals, and the app already brings
the player. A television box is always on power, so it can download whenever it is at home.

## Trial matrix and release evidence

Record device model, OS, build, engine, source, selected tracks, network, power state,
elapsed time, bytes requested and repeated, free space and observed outcome for each run.
Use the same fixtures on iPhone and iPad. Include the oldest supported OS and a current OS.
No device results have been recorded yet.

### Step 0 in detail

A small app that is thrown away afterwards, installed from the Mac. A free Apple ID is enough. The owner
is needed to connect the phone, turn on Developer Mode, trust the certificate and leave the phone overnight.

| Order | Trial | Prepared without the phone | Decides |
| --- | --- | --- | --- |
| 1 | Three files with the original, repacked and MKV picture and sound, played by both engines for 30 minutes each | Freely licensed files, both engines behind one switch, a log of start, seek and dropped frames, battery at the start and the end | The engine and whether *For this device* can mean the original |
| 2 | 10 GB overnight, the phone locked, Wi-Fi off for ten minutes | Checked first with 1 GB in the simulator: cancel, server restart, full disk. A log on the phone of each start, stop, offset and final SHA-256 | Whether a night is enough for a season and what has to be said about it |
| 3 | The title page with real data beside the web, on a phone and an iPad | The page drawn from the demo server, pictures joined into one sheet | Whether 1:1 in SwiftUI is good enough before ten other pages copy the approach |

Trial 3 comes last because it can grow into slice 1, while the first two are thrown away. If trial 2 fails, version 1
is not affected; only the offline part changes. If trial 1 finds MKV too costly, version 1 plays it as
the web and the Apple TV app do, repacked by the server.

| Trial | Pass condition or decision |
| --- | --- |
| 10 GB local file, locked overnight, Wi-Fi absent for ten minutes | Verify the final bytes and offline seek. Record repeated ranges. Repeat with server restart, force quit and low disk. Each interruption has a visible recovery path |
| MP4 H.264/AAC, MKV HEVC HDR with DTS or TrueHD, AV1, multiple tracks, ASS and external subtitles | Compare AVPlayer with the [embedded candidate](apple-tv-spec.md#an-embedded-engine) on identical scenes. Record startup, seeking, dropped frames, energy and heat, PiP and AirPlay. Check redistribution terms before adoption. Keep a server fallback for failed combinations |
| One representative title and settings page | Compare with the same web account and content at phone, tablet and narrow tablet widths. Record every difference before scaling up native work |
| Cold launch with no network, an unreachable server and a captive portal | Measure from launch to usable local Home within two seconds after device unlock. Open and seek through a verified item without network access |
| Two devices, opposite reconnect orders, lost acknowledgement and clock jump | Obtain the same final state or the same explicit conflict. Inspect history and tracker queue for duplicates |
| Shared iPad, revoke one account during transfer and after verification | Block its playback on contact, leave the other authorized copy playable and reveal no parent metadata to the child |

Choose the engine after the first two trials. If neither meets the playback requirements,
limit the initial offline selection to proven combinations and move the necessary server
preparation ahead of wider format support. Close online parity only after every web flow
has evidence or an agreed exception. Enable automatic rules after the manual round trip
passes recovery, access and sync tests. Enable trip readiness after proving expiry and
space checks on the installed build.
