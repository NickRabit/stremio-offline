# iPhone and iPad technical analysis

The [product specification](ios-app-spec.md) sets the order. The first release replaces
the Home Screen app, including administration. The first offline release proves one round
trip from a local library to the device and back. The contracts below are proposals.
The hardware trials are pending. Forum reports in the specification suggest failure cases
to reproduce. They do not establish how often other apps fail.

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

Baseline for this review is main at `93b8cfc67`. Recheck the web inventory before each section ships.

| Existing implementation | Consequence for iOS |
| --- | --- |
| [Swift package](../apple-tv/Core/Package.swift) and [TV project](../apple-tv/StremioOffline.xcodeproj/project.pbxproj) | The package declares macOS 14 and tvOS 17. Add iOS 17 and compile both targets before moving it. Update the relative package reference, resource generation and test commands in the same move. Run the existing TV tests after each extraction |
| [Client](../apple-tv/Core/Sources/OfflineCore/Client.swift) and [Address](../apple-tv/Core/Sources/OfflineCore/Address.swift) | Reuse cookie handling, account changes and proxy paths. A base URL keys cookie storage today. Keep that boundary when home and away share content |
| [PlayKeeper](../apple-tv/Core/Sources/OfflineCore/PlayKeeper.swift) | Preserve the distinction between a known title and a server item. Keep live heartbeats online. Record durable viewing events separately so replay cannot manufacture an active viewer |
| [Device routes](../server/src/routes/device.ts) and [ticket store](../server/src/index.ts) | The in-memory map has a 24-hour lifetime and a 500-ticket cap. GET checks the session. A season cannot depend on minting all its tickets days ahead |
| [Progress writes](../server/src/routes/personal.ts) and [Trakt history](../server/src/trackers/trakt-client.ts) | Progress uses server receipt time and can trigger a live scrobble. The history writer already accepts watched_at. Feed accepted offline completions to history once |
| [Account roles](../server/src/account-roles.ts), [child policy](../web/src/child-policy.ts) and [account guide](users.md) | Child mode overrides download rights. A remote order must pass the receiving account's policy even when an administrator sent it |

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
can give the same answer. Pair each address explicitly: the person signs in to it once, and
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
drops ETag and Last-Modified. An assembled HLS response starts at HTTP 200. Local files leave with a weak ETag made
of size and time, so they need a strong validator as well. First prove resume with a stable local
file. Advertise resumable remote delivery only for a verified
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

## Trial matrix and release evidence

Record device model, OS, build, engine, source, selected tracks, network, power state,
elapsed time, bytes requested and repeated, free space and observed outcome for each run.
Use the same fixtures on iPhone and iPad. Include the oldest supported OS and a current OS.
No device results have been recorded yet.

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
