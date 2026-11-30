# Notifications

Status: proposed, not implemented; revised after a fresh-context review on
2026-11-29 and a second review (DeepSeek, checked against 0.7.176) on
2026-11-30. Roadmap entry: [Notifications](roadmap.md#notifications), first in
the owner's order of 2026-11-29.

A new episode, a finished or failed download, a drained queue and a stopped
queue reach the household outside the open app. The first version ships
**ntfy** and **browser notifications** (Web Push); **Telegram** and desktop
system notifications follow on the same core.

The design goal that outranks every other one: **a notification never names a
title, a library, a path or an account that the device's current viewer may not
see** — above all a child — and nothing it showed earlier stays on screen for
the next profile.

## What exists today

Read these before changing anything; the design leans on each of them.

| Piece | Where | What matters for notifications |
| --- | --- | --- |
| Queue-finished notice | `DownloadManager.trackRun`, `drainFor` in `server/src/downloads.ts`; `queueDrainNotice` in `web/src/App.tsx` | A run ends when the queue goes idle; the drain is kept **in memory** for 24 h per owner and for administrators, counts filtered by owner. The web shows it once per drain id (remembered in `localStorage`). The only notice today, inside an open tab only. |
| Queue halt | `haltForStorage`, `checkSpace`, `releaseStorageHalt` in `server/src/downloads.ts` | ENOSPC, EDQUOT **and** EIO, ESTALE, ENODEV, EROFS (`download-policy.ts`) halt the whole queue with `halt.reason = "storage"`; a timer releases it when every affected disk has room. The halt is **rebuilt at boot** from jobs paused for storage (`downloads.ts` ~1280), so it is not a new event after a restart. No title in it. |
| Job owner | `DownloadJob.ownerUserId`, `DownloadQueue.ownerOf(job)` (returns `string \| undefined`) | A job without `ownerUserId` resolves through `legacyOwnerId`, wired to `migratedAdminId()` in `server/src/index.ts`: the **oldest enabled administrator at the time of the call**, not a fixed id. With no enabled administrator the owner is `undefined` and nothing is sent. |
| Job state writes | `DownloadQueue.persist`, `save`, the `persisted` map (last written JSON per job) in `server/src/downloads.ts` | `job.status = "failed"` is assigned in more than fifteen places; `"completed"` in two, each followed by `onCompleted`. The row writer is the one place every transition passes. |
| Followed episodes | `FollowStore`, `FollowService.newEpisodes()`, `FollowService.tick` / `runTick` / `runCheck` in `server/src/follows.ts` | A follow is `notify` or `download` (`autoDownload`). `newEpisodes()` is a **view**: not ambiguous, released after the follow was created, released before now, within the last 30 days, after the watched marker, at most 50. It records nothing, so it cannot detect an event on its own. `firstSeenAt` is **not** "released": episodes are listed weeks ahead. `tick` runs every `DEFAULT_TICK_MS` but `runCheck` only reaches follows that are `due` (metadata refresh). A follow-queued job carries `follow: { followId, episodeKey, intent }`. |
| Follow download states | `EpisodeDownloadState` (`reserved`, `queued`, `waiting`, `completed`, `skipped`, `attention`) with `reasonKey`; `setWaiting`, `downloadLadderMs` | A failed follow job goes back to `waiting` with a retry ladder (1 h, 6 h, then daily, then weekly) that **never ends**. `attention` is set with a `reasonKey`: `err.followEpisodeAmbiguous`, `err.followNoReleaseDate`, a source-admission rejection, `err.followJobMissing`. A library the owner may no longer use is `autoDownload.blockedKey = "err.downloadLibraryNotAllowed"`. |
| Child accounts | `CHILD_ALLOWED`, `CHILD_CATALOGUE_ALLOWED` (`roles.ts`), [users.md](users.md#child-accounts) | A child cannot download, see the queue or change settings. **A child with Catalogue browsing may follow a series** (`POST /follows`, `/follows/new-episodes`), without automatic downloads. A child may read `GET /settings`. |
| Who may see what | `addonAllowed` / `allowedAddons` (`addons.ts`), library grants (`library-grants.ts`), `ownerSeesLibrary` (queue hook), `USER_ALLOWED` | An ordinary account sees only its own jobs and follows. `allowedAddons` checks the grant **only, not `addon.enabled`**. No route today hides a follow when its addon grant is removed; Home filters follows only by the addon's `showOnHome`. |
| Request gate | `OPEN_PATHS`, `roleMiddleware` (`roles.ts`), session middleware (`index.ts`) | A request without a valid session gets 401 before any handler, unless its path is in `OPEN_PATHS`. |
| Sign-out | `POST /api/auth/logout` (`routes/auth.ts`) | The body carries only `{ everywhere }`. |
| Profile switching | `POST /api/profiles/switch` (`routes/profiles.ts`) | Revokes the caller's session id and issues a new cookie for the target (~167–186). One browser moves between household accounts — the core of the shared-device problem. |
| Outbound requests | `safeFetch` (`security.ts`) refuses private addresses unless `ALLOW_PRIVATE_ADDONS` / `ALLOW_ADDON_HOSTS` (env only); `OutboundGuard` (`outbound.ts`) is a per-host rate limiter and circuit breaker that counts timeouts as failures | There is no per-host LAN exception an administrator sets in the interface, except the media-server connection's own `allowLan`. |
| Secrets | `realDebridToken`, `tmdbApiKey` in `state.json` (carried in the settings backup); the encrypted vault `media-server-secrets.ts` (`media-server.key`) | Two existing patterns. |
| Same-origin guard | `browserIntent` in `routes/pairing.ts` | Refuses a `Sec-Fetch-Site` other than `same-origin`, **and also requires `x-pairing-intent: approve`**, so it cannot be reused as is. Session cookie is `SameSite=Lax` (`auth.ts`), so another app on the same host name is same-site. |
| Instance settings | `PATCH /api/settings` (`routes/settings.ts`), `InstanceSettings` (`store.ts`) | The settings route is `PATCH`, not `PUT`. |
| Schema | `MIGRATIONS` in `server/src/storage/migrations.ts` | Last version is 12 at 0.7.176; the next free number is taken when the PR is written. |
| Translations | `web/src/i18n/*.ts` (ten catalogues); `scripts/android-strings.mjs` | The server has no catalogue; the TV's strings are generated from the web catalogues by a key list. |
| Web app shell | `web/public/manifest.webmanifest` | Installable, but **no service worker yet**. |
| Storage engine | SQLite (`adr/0001-sqlite-storage.md`); first run may fall back to JSON (`storage/storage-mode.ts`) | Row-level writes; the owner wants no write without a change on the NAS. Notifications need SQLite (decision 3). |

## Decisions

Proposed; the [open questions](#open-questions) need the owner's answer
before implementation.

### 1. Recipients: adult accounts only in the first version

A child account has no notification settings and receives nothing, including
for series it follows itself (Catalogue browsing). Its follows stay as they are
and keep showing in its app. Notification routes stay out of both child
allow-lists, except `pending` (decision 4). Whether a catalogue child should
later get its own follows' notices is open question 1.

### 2. An event names only what the recipient may see now

Checked at **delivery**, against the account as it is then; text is rendered at
delivery, never stored rendered.

| Event | Default | Recipient | Check at delivery | Title |
| --- | --- | --- | --- | --- |
| `episode.released` — an episode of a follow passes its release time | on | follow owner | owner adult and enabled; follow exists; owner may use the follow's addon (new rule, see below) | yes |
| `episode.downloaded` — a follow-queued job completed | on | follow owner | as above, plus the job's library still visible to the owner | yes |
| `download.completed` — any other job completed | off | job owner | owner adult and enabled; the job's library still visible to the owner (`ownerSeesLibrary`) | yes |
| `download.failed` — a job ended `failed` (not paused, not removed by the user) | on | job owner | as `download.completed` | yes |
| `follow.attention` — an automatic download of a follow needs the owner (rules below) | on | follow owner | as `episode.released` | yes |
| `queue.finished` — the existing drain | off | as `drainFor` | — | counts only |
| `queue.halted` / `queue.resumed` | on for administrators | administrators | role still admin | no |

- **"May use the addon"** means `addonAllowed(addon, owner)` **and**
  `addon.enabled`; an addon that no longer exists counts as not allowed. A
  follow with no recorded addon is kept, as on Home.
- **Where the events are raised** (one place each, so no path is missed or
  doubled):
  - Job events: in `DownloadQueue`'s row writer (`save` / `persist`), when a
    job's written `status` becomes `completed` or `failed` and the previously
    written row (`persisted` map) had another status. Not in `onCompleted`
    and not at the fifteen-odd `job.status = "failed"` assignments. A job that
    is removed in the same write raises nothing.
  - `queue.halted` / `queue.resumed`: in `haltForStorage` and
    `releaseStorageHalt`, guarded by the stored halt row (decision 3).
  - `queue.finished`: in `trackRun`, where the drain record is created.
  - `episode.released`: a new **release sweep** on every `FollowService.tick`
    over the stored episodes of every follow, with no metadata request (see
    below), not in `runCheck`, which only reaches follows that are `due`.
  - `follow.attention`: in `FollowService.setDownload`, on a transition into
    `attention`, and in `setWaiting` for the third failed attempt.
- **`episode.released` needs a watermark**, because `newEpisodes()` records
  nothing. Each follow gets `releaseNotifiedThrough` (ISO time), stored on the
  follow row. It is set to *now* when the follow is created, when the feature
  is first switched on (migration), and when the owner first turns on any
  notification. The sweep raises an episode when its `released` lies in
  `(releaseNotifiedThrough, now]` and it passes the rest of the `newEpisodes()`
  rule (not ambiguous, after the follow's creation, after the watched marker),
  then moves the watermark to *now* — **one write per follow only when an
  episode crossed it**, none otherwise. An episode released more than
  **7 days** before the sweep (after a long downtime) is skipped silently; it
  still shows on Home. Turning notifications off and on again sets the
  watermark to *now*, so nothing old is replayed.
- `episode.released` fires for `notify` and `download` follows alike; the
  owner's preferences decide whether they want both it and
  `episode.downloaded`.
- A completed follow job raises `episode.downloaded`, never also
  `download.completed`. A failed follow job never raises `download.failed`.
- **`follow.attention`** is raised once per episode `intent`:
  - on a transition into `attention` whose `reasonKey` is a source-admission
    rejection or `err.followJobMissing`;
  - when `autoDownload.blockedKey` becomes `err.downloadLibraryNotAllowed`
    (once per follow until it clears);
  - when `setWaiting` records the **third** failed attempt of an episode (about
    seven hours after the first failure; the ladder itself never ends).
  - Not for `err.followEpisodeAmbiguous` or `err.followNoReleaseDate`: those
    describe the listing, appear in bulk when a series is followed, and the app
    already shows them.
- **`download.failed` once per failure kind:** a manual `retry` keeps the job
  id. A failure raises an event unless the job's last failure event carried
  the same error key (`setError`'s key); a retry that fails differently is a
  new event. The last key is looked up in the outbox (decision 3), so nothing
  is written when nobody wants failures.
- **New rule:** a follow whose addon the owner may no longer use sends
  nothing. Nothing else in the app hides such a follow today; this rule is
  notification-only and does not change other routes.
- **Administrators and other accounts' jobs:** an administrator may turn on
  "downloads of all accounts". The administrator is then the recipient and the
  owner of the outbox row; the source account is kept as a non-rendered id.
  Titles are allowed, because the administrator sees every job in the queue
  anyway; the text never names the other account. The flag is read from the
  administrator's stored preferences only, never from a request body.
- **Titles are the owner's own data.** A manual job's title comes from the
  request (`req.body.title`) and a follow's name from the client; both belong
  to the account that typed them and are only ever shown to that account (or
  an administrator under the flag above), so this is not a leak. They are
  still cleaned before rendering: control characters and line breaks removed,
  at most 120 characters, and sent as plain text (ntfy without
  `Markdown: yes`).
- **Never in any text:** a file path, a library root, a source or addon URL, an
  addon name, another account's name, an error message from a source. A
  failure carries a category ("no source", "disk", "permission").
- `queue.halted` says "The download queue stopped: a disk is full or not
  available" — the halt also covers I/O errors, so it does not claim a full
  disk. No path, no library name.

### 3. Durable outbox, written only when someone wants the event

The tables are an **outbox for delivery**, not an inbox a person reads: the
first version has no in-app list of notifications, and the in-app drain
notice stays as it is (`drainFor` in memory, `localStorage` per drain id).
Notifications **require SQLite**. On the JSON fallback the settings page says
that notifications are not available, and no event is raised.

Schema (one migration, the next free `MIGRATIONS` version):

```sql
CREATE TABLE notification_prefs (       -- one row per adult account that saved settings
  owner TEXT PRIMARY KEY,
  events TEXT NOT NULL,                 -- JSON: { "episode.released": true, ... }
  all_accounts INTEGER NOT NULL DEFAULT 0,  -- administrators only
  quiet_from TEXT, quiet_to TEXT,       -- "22:00", "07:00" in the instance time zone
  updated_at TEXT NOT NULL
);
CREATE TABLE notification_destinations (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- 'ntfy' | 'push'
  detail TEXT NOT NULL,                 -- 'titles' | 'plain'
  topic TEXT,                           -- ntfy, server-generated
  endpoint TEXT UNIQUE,                 -- push; globally unique
  p256dh TEXT, auth TEXT,               -- push keys (unused by payload-free push, kept for later)
  vapid_key_id TEXT,                    -- which VAPID public key it was made with
  disabled_reason TEXT,                 -- set on 401/403/404/410
  created_at TEXT NOT NULL
);
CREATE INDEX notification_destinations_owner ON notification_destinations(owner);
CREATE TABLE notification_events (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,                  -- the recipient
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,                -- JSON, see below
  dedupe_key TEXT NOT NULL UNIQUE,      -- e.g. 'released:<followId>:<episodeKey>', 'failed:<jobId>:<errorKey>'
  created_at TEXT NOT NULL
);
CREATE INDEX notification_events_owner ON notification_events(owner, created_at);
CREATE TABLE notification_deliveries (  -- one row per destination and folded message
  id TEXT PRIMARY KEY,
  destination TEXT NOT NULL REFERENCES notification_destinations(id) ON DELETE CASCADE,
  event_ids TEXT NOT NULL,              -- JSON array, the events folded into this message
  due_at TEXT NOT NULL,                 -- end of the folding window or of quiet hours
  attempts INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,                  -- 'waiting' | 'sent' | 'dropped'
  updated_at TEXT NOT NULL
);
CREATE INDEX notification_deliveries_due ON notification_deliveries(state, due_at);
CREATE TABLE notification_halt (id INTEGER PRIMARY KEY CHECK (id = 1), started_at TEXT NOT NULL);
```

- `subject` holds ids (follow id and episode key, job id, a non-rendered
  `sourceOwner` under the administrator flag), the **access facts** needed to
  repeat the delivery check after the job or follow is gone (`addonKey`,
  `libraryId`), and a **snapshot of the owner's own title** (series name,
  S/E, episode title or the job title). When the follow or job is gone, the
  check uses these facts and the owner's current role: the addon must still
  exist, be enabled and allowed; the library must still be visible. Without
  access facts (none recorded) the title-free text is used.
- The event is matched against the owner's preferences first; **no row is
  written when no destination wants it.** The watermark of decision 2 is the
  only write in that case, and only when an episode crossed it.
- Preferences and destinations are row-level SQLite, never `state.json`;
  saving unchanged settings writes nothing.
- Account deletion and demotion to child delete the account's rows in all four
  tables (`deleteUserAccess`, `permissionsChanged` in `index.ts`).
- Rows older than 30 days (events, `sent` and `dropped` deliveries) are pruned
  by the existing maintenance pass (`createMaintenance` in `index.ts`).
- `notification_halt` holds the running halt, so a restart with the halt
  rebuilt from paused jobs does not send `queue.halted` again;
  `queue.resumed` deletes it.
- After a restart, a `waiting` delivery younger than 24 h is sent; older ones
  become `dropped` and are logged once.
- **One instance per data folder.** The sender, the release sweep and the
  queue already assume one process; the specification states it rather than
  adding leases. The desktop's local backend has its own data folder and its
  own notifications.

### 4. Browser notifications carry no content through the push service

The server sends a **payload-free** Web Push (VAPID-signed request, no message
encryption). The service worker then calls `POST /api/notifications/pending`
with its own endpoint, using the cookie of **whoever is signed in in that
browser now**.

- **Subscriptions belong to an account and an endpoint, not to a session.**
  Profile switching revokes the session id, so binding to the session would
  delete the parent's subscription the moment the tablet is switched to the
  child. A subscription is deleted only on explicit sign-out in that browser,
  on "sign out everywhere", on account deletion, on the account becoming a
  child, or on a 401/403/404/410 from the push service.
- **One endpoint, one owner.** `endpoint` is unique across the instance.
  Registering an endpoint that another account holds moves it to the caller in
  one statement (the previous owner's undelivered deliveries for it are
  dropped), so two accounts never share one browser's subscription.
- **Sign-out in this browser** sends the endpoint along: the web adds
  `pushEndpoint` to the `POST /api/auth/logout` body (beside `everywhere`),
  read from `registration.pushManager.getSubscription()`. Cleanup is
  idempotent and also runs from `deleteUserAccess` and `permissionsChanged`.
- `pending` answers:
  - when the subscription's owner **is** the current viewer: that owner's
    undelivered messages **for this subscription**, rendered in the viewer's
    language with the detail level chosen for this browser;
  - otherwise (another profile, a child): one fixed text with no title and
    no link target ("Something new in Stremio Offline for another profile");
  - signed out or expired session: the session middleware answers 401 before
    the handler (`pending` is **not** in `OPEN_PATHS`), and the worker shows
    the fixed "… sign in to see it" text for **any** answer that is not a
    200 same-origin JSON response;
  - a child gets an empty list for its own account and the fixed text for a
    subscription it does not own. This is why `pending` is the one
    notification route in `CHILD_ALLOWED`.
- Every push shows **something**: browsers require a visible notification per
  push (`userVisibleOnly`), and Safari revokes a subscription after a few
  silent pushes. A failed fetch (server unreachable, Cloudflare Access cookie
  gone) shows the fixed text.
- Delivery is marked **per subscription** by the same `pending` call (a POST,
  because it writes). One device reading its messages does not empty another
  device's.
- **Detail level per browser:** "with titles" or "without titles" (decision 5)
  is chosen for each browser subscription too, so a family tablet signed in as
  the parent does not put titles on its lock screen.
- **Nothing stays on screen for the next profile.** On profile switch and
  sign-out the page closes every notification of this origin
  (`registration.getNotifications()` → `close()`) before the switch completes,
  and again after it succeeds.
- **No late notification from the previous profile.** A `pending` fetch that
  started with the old cookie can finish after that close. The page keeps a
  **viewer epoch** in IndexedDB (a counter) and increments it before a switch
  or sign-out; the worker reads the epoch before its fetch and again
  immediately before `showNotification`, and shows the fixed title-free text
  instead when it changed.
- **A changed viewer closes them too.** When `GET /api/auth/me` returns
  another account, a child flag, a disabled account or 401 (an administrator
  demoted or disabled the account, or a sign-out elsewhere), the page bumps
  the epoch and closes every notification before drawing anything.
- **The service worker has no `fetch` handler and caches nothing.** It handles
  `push` and `notificationclick` only; a click opens the app's start page for a
  title-free notification and the relevant page (Following, Downloads) for a
  titled one, never a URL with ids in a title-free one.
- **Endpoint allow-list (SSRF):** `POST /api/notifications/push` accepts only
  `https:` endpoints on the known push services — `fcm.googleapis.com`,
  `updates.push.services.mozilla.com`, `*.push.apple.com`,
  `*.notify.windows.com` — and refuses everything else, so an ordinary account
  cannot make the server send requests to an address of its choice.
- **VAPID:** the key pair is generated on first use and stored in the data
  folder beside `media-server.key`. The `sub` claim is a fixed
  `mailto:` address of the project or the instance's own `https:` origin, never
  an account's email. A new key pair (restore onto a fresh data folder)
  invalidates every subscription. Browsers do **not** renew on their own: on
  every app start the page compares the subscription's
  `options.applicationServerKey` with the server's current public key, and
  when they differ it unsubscribes, subscribes again and replaces the stored
  endpoint (keeping its detail level). The old endpoint may answer 401/403
  rather than 404/410; every one of those deletes it.
- Each push is sent with `TTL: 86400` and `Urgency: normal` (`high` for
  `queue.halted`).
- iOS delivers Web Push only to a home-screen app (iOS 16.4+); the page says so
  in Safari. **Payload-free push with a credentialed worker fetch has not been
  tested on an iPhone or behind Cloudflare Access: prototype it on a real
  device before the Web Push PR** (owner's iPhone, home-screen app, through the
  tunnel).

### 5. ntfy and Telegram carry text, so the recipient chooses the detail

Each destination has a detail level:

- **With titles**: "Severance S02E05 is downloaded".
- **Without titles**: "A new episode is downloaded".

Text is rendered in the recipient's interface language. The settings page
says plainly that ntfy and Telegram can read what they carry, that every device
subscribed to the topic or present in the chat reads it, and that a topic or
chat a child also sees must use "without titles".

The server cannot know who else reads an ntfy topic, and a profile switch in
the app cannot close a notification on another device. So a new ntfy
destination starts **without titles whenever the instance has a child
account**, and the account switches titles on after reading that warning
(open question 2 asks the owner for the default otherwise).

### 6. Who configures what

- **Administrator** (Settings → Services → Notifications): turns each channel
  on or off.
  - *ntfy*: the server URL and an optional access token. A LAN address
    (self-hosted ntfy on the NAS) needs an explicit "this server is on my
    network" switch beside the URL, modelled on the media-server connection's
    `allowLan`; it applies to that one host only, never through
    `ALLOW_PRIVATE_ADDONS`.
  - *Web Push*: nothing to configure.
  - *Telegram* (later PR): the bot token.
- **Each adult account** (Settings → Account → Notifications): events,
  destinations, detail level per destination, quiet hours.
  - *ntfy*: **the server generates the topic** (unique per account, 26
    random base32 characters); the account can regenerate it but never type
    one. Otherwise any account could publish, with the administrator's token,
    to any topic that token reaches — another account's, or a NAS alarm topic.
  - *Browser*: **Turn on in this browser**, with its detail level.
- **Quiet hours** use the instance time zone already used by the download
  window. They hold `episode.*`, `download.*`, `follow.*` and `queue.finished`
  until they end; `queue.halted` and `queue.resumed` are never held.

### 7. Folding

Events are folded per **destination and kind** in a tumbling window:

- The first event with no `waiting` delivery for that destination and kind
  creates one, `due_at = now + 2 minutes` (or the end of quiet hours, if
  later). Further events of the same kind are appended to its `event_ids`
  until it is sent; they do not move `due_at`.
- At send time the message says "3 episodes are downloaded: …" with at most
  five titles, then "and 4 more". A season of 40 completing within the window
  is **one** message per destination; one completing over twenty minutes is
  at most ten.
- Preferences, the destination and every event's delivery check are evaluated
  again **at send time**; events that no longer pass are left out, and a
  message left empty is `dropped`.
- Quiet hours (decision 6) only set `due_at`; folding continues while held, so
  a night's events arrive as one message per kind in the morning.

### 8. Delivery

One in-process sender polls `notification_deliveries` for `waiting` rows
whose `due_at` has passed (an index lookup, every 15 s; no write when nothing
is due).

- ntfy and Web Push requests use `safeFetch` (the address policy) and **their
  own `OutboundGuard` instance**, so a failing addon cannot open the circuit
  for notifications and the reverse.
- Attempts: the first send plus up to three retries (1 min, 5 min, 30 min) on
  network errors, 5xx and 429. `Retry-After` and ntfy's `RateLimit` headers
  push `due_at` later and do not count as an attempt. After the last attempt
  the row is `dropped` and logged once.
- A response that means "gone": Web Push 401/403/404/410 **deletes** the
  subscription (the browser makes a new one on its next visit); ntfy 401/403
  (token changed or revoked) sets `disabled_reason` on the destination and
  shows it in the account's settings. Either way its waiting rows are dropped. A disabled destination gets no
  new rows; turning it on again does not replay anything.
- **Cap:** at most 20 *messages* (sent deliveries, not attempts) an hour per
  destination; further messages wait for the next hour. `queue.halted` is
  never capped. The public ntfy.sh server also has its own daily limit for
  anonymous senders (check its current documentation at implementation);
  folding keeps a household well below it.
- Nothing is sent in restricted mode; rows stay `waiting` and the 24 h rule of
  decision 3 applies.

### 9. Translations without a second catalogue

Texts live in the ten web catalogues under `notify.*` keys, written by hand into
all ten. A build step modelled on `scripts/android-strings.mjs` extracts them
into `server/src/notify-strings.generated.ts`; a test fails when a key is
missing in any language. English is the fallback.

### 10. Secrets and requests

- The ntfy access token (and later the Telegram bot token) is stored in the
  encrypted vault (`media-server-secrets.ts`), written only by an
  administrator, never returned by an API ("set" / "not set"), never logged.
  Whether it is carried in the settings backup is open question 4.
- Push endpoints and keys and ntfy topics are per-account data, never returned
  to another account, never logged in full.
- Every new state-changing route is guarded by a **new shared middleware**
  `sameOriginOnly` (refuses a present `Sec-Fetch-Site` other than
  `same-origin`), because the cookie is only `SameSite=Lax`. `browserIntent`
  cannot be reused: it also requires `x-pairing-intent: approve`. It may be
  rewritten on top of `sameOriginOnly`.
- `POST /api/notifications/test`: one per destination per 30 s, and it counts
  towards the hourly limit.

### 11. Clients

- **Web and the iPhone home-screen app**: settings page, service worker, the
  close-on-switch rule and the viewer epoch. The in-app drain notice is
  unchanged.
- **Desktop apps** (later PR): Electron has no push service; while the app runs
  it reads `pending` and shows system notifications, and clears them on profile
  switch and sign-out, as the web does. The browser option is hidden there.
- **Android TV**: nothing. A television is shared by definition.

## Server contract

All under `USER_ALLOWED` for adult accounts unless noted.

| Route | Who | What |
| --- | --- | --- |
| `GET /api/notifications/settings` | adult | Own preferences, destinations (masked), offered channels, the VAPID public key. |
| `PATCH /api/notifications/settings` | adult | Events, detail levels, quiet hours; administrators also "all accounts". A child or an ordinary account sending `allAccounts` is refused. |
| `POST /api/notifications/ntfy/topic` | adult | Create or regenerate the own topic; `DELETE` removes it. |
| `POST /api/notifications/push` | adult | Store this browser's subscription (allow-listed endpoint, keys, detail level); `DELETE` removes it. |
| `POST /api/notifications/test` | adult | Test message to one own destination. |
| `POST /api/notifications/pending` | adult **and child** (both child lists) | Body: the worker's endpoint. Answer as decision 4. Marks what it returns as delivered for that subscription. Not in `OPEN_PATHS`: signed out is a 401 the worker handles. |
| `POST /api/auth/logout` (new optional field) | everyone | `pushEndpoint`: deletes that subscription if the caller owns it. |
| `PATCH /api/settings` (new fields) | admin | Channel switches, ntfy server, LAN switch, token. |

Every route above goes into `USER_ALLOWED` (and `pending` into both child
lists) in the same PR; a route left out is a 403 for every non-administrator.

## Acceptance scenarios

Each needs a test that fails without the change. The starred ones guard the
child and shared-device boundary and must exist before any channel ships.

1. ★ A parent subscribed on the family tablet switches to the child profile.
   The subscription is still there. A parent's follow finds a new episode; the
   worker's `pending` runs as the child and shows the fixed title-free text;
   the parent's message is still undelivered for that subscription and for the
   parent's phone.
2. ★ A titled notification is on screen; the parent switches to the child: it
   is closed before the switch completes (web) and on the desktop.
3. ★ A child (with and without Catalogue browsing) calls every notification
   route except `pending`: 403. `pending` gives the fixed text for a parent's
   subscription and an empty list for its own account. A child's own follow
   produces no notification row.
4. ★ An account loses the addon of a follow between the event and the delivery:
   nothing with a title is sent; the title-free variant is sent only if the
   destination's detail level is "without titles".
5. ★ An account becomes a child account with undelivered messages: nothing is
   delivered, its destinations and subscriptions are deleted.
6. Adult B signed in on adult A's browser: A's subscription shows B the fixed
   text, not B's messages and not A's.
7. An ordinary account never receives another account's job, even with the
   administrator's "all accounts" flag sent in the request body.
8. A legacy job without `ownerUserId` goes to the migrated administrator.
9. Queue halt: one `queue.halted` per halt, one `queue.resumed`; a restart
   during a halt sends nothing new; the text has no path and does not say
   "full" for an EIO halt.
10. `episode.released` does not fire for an episode listed ahead of its release,
    fires once when the release time passes, and not for an episode the
    watched marker covers.
11. A season of 40 episodes completed inside one two-minute window: exactly
    one message per destination, five titles and "and 35 more", one delivery
    row. Completed over twenty minutes: at most ten.
12. ntfy 500 twice then 200: delivered once. Web Push 410: subscription
    deleted. ntfy 403: destination disabled and shown.
13. Restart with an undelivered message younger than 24 h whose job was
    removed: delivered from the snapshot; older: dropped and logged once.
14. Restricted mode: nothing is sent.
15. `POST /api/notifications/push` with an endpoint outside the allow-list, an
    `http:` endpoint or a private address: refused.
16. A cross-site POST (`Sec-Fetch-Site: same-site` or `cross-site`) to any new
    route: 403.
17. No rendered text contains a path, an addon URL, an addon name, another
    account's name or a source error message (render every kind with hostile
    data in those fields).
18. A Czech account receives Czech text; a key missing in a catalogue fails the
    string test.
19. No SQLite write for an event nobody wants (count writes).
20. Account deletion removes its destinations, subscriptions and messages.
21. ★ A `pending` fetch is in flight with the parent's cookie when the page
    switches to the child: the worker sees the changed viewer epoch and shows
    the fixed title-free text, not the parent's title.
22. ★ An administrator demotes or disables an account while its titled
    notification is on screen: the next `auth/me` on that device closes it.
23. The addon of a follow is disabled (`enabled: false`) but still granted:
    nothing with a title is sent. The job's library is withdrawn from the
    owner between completion and delivery: the same. Both also after the job
    or follow was removed (checked from the subject's access facts).
24. First release sweep after upgrading, and after a 10-day downtime: no
    notification for episodes released before the watermark or more than
    7 days ago; one for an episode released an hour after the watermark.
    Turning notifications off and on does not replay old episodes.
25. A follow job fails: nothing on the first and second failure, one
    `follow.attention` on the third, none on the fourth. A follow created for a
    series with ten episodes without a date: no notification.
26. A manual retry that fails with the same error key: no second
    `download.failed`; with a different key: one.
27. Quiet hours 22:00–07:00: three episodes at 23:00 arrive as one message at
    07:00; `queue.halted` at 23:00 arrives at once.
28. The 21st message in an hour to one destination waits for the next hour;
    retries of one message count once.
29. A browser registers an endpoint that another account holds: the endpoint
    now belongs to the caller only, and the previous owner's waiting rows for
    it are dropped. Sign-out in that browser with `pushEndpoint` deletes it.
30. The VAPID key pair changes: the page re-subscribes on the next start and
    the stored endpoint is replaced; the old one answering 403 is deleted.
31. JSON storage mode: the settings page says notifications are unavailable,
    no event is raised and no route writes anything.
32. A new ntfy destination on an instance with a child account starts
    "without titles".

## Suggested PR boundaries

One feature, one PR chain, screenshots once at the end:

1. **Core**: the migration, events from `downloads.ts` and `follows.ts` (row
   writer, halt, drain, release sweep with its watermark, attention), the
   delivery check, folding and the sender loop with a test transport, the
   preferences routes and settings page section, the string generator,
   `sameOriginOnly`. No outside channel; the in-app drain notice is untouched.
2. **ntfy** and the administrator settings (smallest channel; fits the NAS).
3. **Web Push**: after the iPhone prototype — VAPID, service worker,
   subscription lifecycle, close-on-switch, scenarios 1, 2, 6.
4. **Later**: Telegram (below), desktop system notifications.

## Later: Telegram

Kept out of the first version; the notes here are for when it is picked up.

- Linking: `https://t.me/<bot>?start=<code>` for a private chat,
  `?startgroup=<code>` for a household group, answering both `/start <code>`
  and `/start@<bot> <code>`. Codes are 128-bit, single-use, in memory, ten
  minutes.
- The NAS is usually behind NAT, so no webhook: `getUpdates` long-polls only
  while a link code is pending, one poller per instance, acknowledging with
  `offset`. The long poll runs **outside the outbound circuit breaker** (a 30 s
  wait counts as a timeout there and would trip the breaker for
  `api.telegram.org`, blocking `sendMessage`). A 409 means the token is used by
  a webhook or another instance (a restored backup, the desktop's local
  backend): the settings say "this bot is used elsewhere".
- Telegram 403 (bot blocked or removed from the group) disables the chat.

## Non-goals

- Notifications on Android TV, email, Discord, Pushover, Apprise, generic
  webhooks.
- Images in notifications (an image URL would leak through the service).
- Actions in the notification ("retry", "download now").
- Sign-in alerts; they belong to [Sign-in security](roadmap.md#sign-in-security)
  and will reuse this core.

## Open questions

For the owner:

1. A child with Catalogue browsing may follow series "for new-episode notices".
   First version: no notifications for children at all (proposed). Later, a
   parent could turn on browser notifications of the child's own follows only.
   Agree?
2. Default detail level for ntfy on an instance **without** a child account:
   with titles (proposed) or without? (With a child account it always starts
   without titles, decision 5.)
3. Is `https://ntfy.sh` an acceptable default server, or should ntfy stay off
   until an administrator enters one?
4. Should the ntfy token (and later the Telegram bot token) be carried in the
   settings backup like the Real-Debrid token, or left out?
5. First version without Telegram and without desktop system notifications
   (proposed), so it ships sooner?
6. Should `episode.released` be on by default for `download` follows too, or
   only `episode.downloaded` (proposed: both on, the owner can turn one off)?
7. `follow.attention` after the third failed attempt (about seven hours):
   is that the right moment, or should it wait for a full day?
