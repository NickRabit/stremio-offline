# Notifications

Status: proposed, not implemented; revised after a fresh-context review on
2026-11-29. Roadmap entry: [Notifications](roadmap.md#notifications), first in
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
| Job owner | `DownloadJob.ownerUserId`, `ownerOf(job)` | A job queued before ownership existed resolves to the administrator the single-account state migrated into (`legacyOwnerId`). Every job therefore has an owner. |
| Followed episodes | `FollowStore`, `FollowService.newEpisodes()` in `server/src/follows.ts` | A follow is `notify` or `download` (`autoDownload`). "New" means: not ambiguous, released after the follow was created, released before now, within the window, after the account's watched marker (`follows.ts` ~1385). `firstSeenAt` is **not** "released": episodes are listed weeks ahead. A follow-queued job carries `follow: { followId, episodeKey }`. |
| Child accounts | `CHILD_ALLOWED`, `CHILD_CATALOGUE_ALLOWED` (`roles.ts`), [users.md](users.md#child-accounts) | A child cannot download, see the queue or change settings. **A child with Catalogue browsing may follow a series** (`POST /follows`, `/follows/new-episodes`), without automatic downloads. A child may read `GET /settings`. |
| Who may see what | `allowedAddons` (`addons.ts`), library grants (`library-grants.ts`), `USER_ALLOWED` | An ordinary account sees only its own jobs and follows. No route today hides a follow when its addon grant is removed; Home filters follows only by the addon's `showOnHome` (`routes/home.ts` ~536). |
| Profile switching | `POST /api/profiles/switch` (`routes/profiles.ts`) | Revokes the caller's session id and issues a new cookie for the target (~167–186). One browser moves between household accounts — the core of the shared-device problem. |
| Outbound requests | `safeFetch` (`security.ts`) refuses private addresses unless `ALLOW_PRIVATE_ADDONS` / `ALLOW_ADDON_HOSTS` (env only); `OutboundGuard` (`outbound.ts`) is a per-host rate limiter and circuit breaker that counts timeouts as failures | There is no per-host LAN exception an administrator sets in the interface, except the media-server connection's own `allowLan`. |
| Secrets | `realDebridToken`, `tmdbApiKey` in `state.json` (carried in the settings backup); the encrypted vault `media-server-secrets.ts` (`media-server.key`) | Two existing patterns. |
| Same-origin guard | `browserIntent` in `routes/pairing.ts` (`Sec-Fetch-Site`) | Session cookie is `SameSite=Lax` (`auth.ts`), so another app on the same host name is same-site. |
| Translations | `web/src/i18n/*.ts` (ten catalogues); `scripts/android-strings.mjs` | The server has no catalogue; the TV's strings are generated from the web catalogues by a key list. |
| Web app shell | `web/public/manifest.webmanifest` | Installable, but **no service worker yet**. |
| Storage engine | SQLite (`adr/0001-sqlite-storage.md`); first run may fall back to JSON (`storage/storage-mode.ts`) | Row-level writes; the owner wants no write without a change on the NAS. |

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
| `episode.released` — an episode of a `notify` follow passes its release time | on | follow owner | owner adult and enabled; follow exists; owner may use the follow's addon (new rule, see below) | yes |
| `episode.downloaded` — a follow-queued job completed | on | follow owner | as above | yes |
| `download.completed` — any other job completed | off | job owner | owner adult and enabled | yes |
| `download.failed` — a job ended `failed` (not paused, not removed by the user), once per job, not again after a retry that fails the same way | on | job owner | as above | yes |
| `follow.attention` — an automatic download of a follow needs attention | on | follow owner | as `episode.*` | yes |
| `queue.finished` — the existing drain | off | as `drainFor` | — | counts only |
| `queue.halted` / `queue.resumed` | on for administrators | administrators | role still admin | no |

- `episode.released` fires by the same rule as `newEpisodes()`: an episode
  that is not ambiguous, released after the follow was created, whose release
  time has just passed, and that the owner's watched marker does not already
  cover. The follow check that runs on schedule raises it; an episode whose
  release time passes between checks fires on the next check.
- A completed follow job raises `episode.downloaded`, never also
  `download.completed`. A failed follow job raises `follow.attention` only when
  the follow gives up on it (ladder exhausted, library not allowed), never also
  `download.failed`.
- **New rule:** a follow whose addon the owner may no longer use
  (`allowedAddons`) sends nothing. Nothing else in the app hides such a follow
  today; this rule is notification-only and does not change other routes. A
  follow with no recorded addon is kept, as on Home.
- **Administrators and other accounts' jobs:** an administrator may turn on
  "downloads of all accounts". The texts then never name the other account.
- **Never in any text:** a file path, a library root, a source or addon URL, an
  addon name, another account's name, an error message from a source. A
  failure carries a category ("no source", "disk", "permission").
- `queue.halted` says "The download queue stopped: a disk is full or not
  available" — the halt also covers I/O errors, so it does not claim a full
  disk. No path, no library name.

### 3. Durable inbox, written only when someone wants the event

One SQLite table `notifications`:

| Column | Content |
| --- | --- |
| `id`, `owner`, `kind`, `createdAt` | — |
| `subject` | ids (follow id and episode key, job id) **plus a snapshot of the owner's own title** (series name, S/E, episode title or the job title), so a retry after the job or follow was removed can still be rendered. The snapshot is only ever rendered for its owner, after the delivery check of decision 2; when the follow or job is gone, the check uses the snapshot and the owner's current role only. |
| `counts` | for `queue.finished` |

Delivery state lives in a second table, one row per **destination and folded
message**, not per event. Rules:

- The event is matched against the owner's preferences first; **no row is
  written when no destination wants it.**
- Rows older than 30 days are pruned by the existing maintenance pass.
- The queue-halt state is stored as one row (`queue.halted` with its start
  time), so a restart with the halt rebuilt from paused jobs does not send it
  again; `queue.resumed` closes it.
- After a restart, an undelivered message younger than 24 h is retried; older
  ones are dropped and logged once.
- With JSON storage (no SQLite on first run), notifications are kept in memory
  only and the settings page says that they do not survive a restart.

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
  child, or on a 404/410 from the push service.
- `pending` answers:
  - when the subscription's owner **is** the current viewer: that owner's
    undelivered messages **for this subscription**, rendered in the viewer's
    language with the detail level chosen for this browser;
  - otherwise (another profile, a child, signed out, expired session): one
    fixed text with no title and no link target ("Something new in Stremio
    Offline for another profile" or "… sign in to see it");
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
  (`registration.getNotifications()` → `close()`) before the switch completes.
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
  invalidates every subscription; browsers then re-subscribe on the next visit
  and the settings page says so.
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

Several events of one kind for one account within **two minutes** become one
message per destination ("3 episodes are downloaded: …", at most five titles,
then "and 4 more"). A season queued at once sends one or a few messages, not
forty. The delivery row is written once per folded message.

### 8. Delivery

One in-process sender with a small queue. ntfy and Web Push requests use
`safeFetch` (the address policy) and the outbound guard. Retries: 3× with
backoff on network errors, 5xx and 429 (respecting `Retry-After`). A response
that means "gone" (Web Push 404/410, ntfy 401/403 after a token change)
disables that destination and shows it in the account's settings. At most 20
messages an hour per destination. Nothing is sent in restricted mode.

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
- Every new state-changing route checks `Sec-Fetch-Site` like
  `browserIntent` in `routes/pairing.ts`, because the cookie is only
  `SameSite=Lax`.
- `POST /api/notifications/test`: one per destination per 30 s, and it counts
  towards the hourly limit.

### 11. Clients

- **Web and the iPhone home-screen app**: settings page, service worker, the
  close-on-switch rule. The in-app drain notice moves onto the inbox.
- **Desktop apps** (later PR): Electron has no push service; while the app runs
  it reads `pending` and shows system notifications, and clears them on profile
  switch and sign-out, as the web does. The browser option is hidden there.
- **Android TV**: nothing. A television is shared by definition.

## Server contract

All under `USER_ALLOWED` for adult accounts unless noted.

| Route | Who | What |
| --- | --- | --- |
| `GET /api/notifications/settings` | adult | Own preferences, destinations (masked), offered channels, the VAPID public key. |
| `PUT /api/notifications/settings` | adult | Events, detail levels, quiet hours. |
| `POST /api/notifications/ntfy/topic` | adult | Create or regenerate the own topic; `DELETE` removes it. |
| `POST /api/notifications/push` | adult | Store this browser's subscription (allow-listed endpoint, keys, detail level); `DELETE` removes it. |
| `POST /api/notifications/test` | adult | Test message to one own destination. |
| `POST /api/notifications/pending` | adult **and child** (both child lists) | Body: the worker's endpoint. Answer as decision 4. Marks what it returns as delivered for that subscription. |
| `PUT /api/settings` (new fields) | admin | Channel switches, ntfy server, LAN switch, token. |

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
11. A season of 40 episodes completed within minutes: a few folded messages,
    titles capped, one delivery row per message.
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

## Suggested PR boundaries

One feature, one PR chain, screenshots once at the end:

1. **Core**: events from `downloads.ts` and `follows.ts`, the delivery check,
   inbox and delivery tables, preferences routes, the string generator, the
   web's in-app notices from the inbox (replacing the `localStorage` drain
   notice). No outside channel.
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
2. Default detail level for ntfy: with titles (proposed) or without?
3. Is `https://ntfy.sh` an acceptable default server, or should ntfy stay off
   until an administrator enters one?
4. Should the ntfy token (and later the Telegram bot token) be carried in the
   settings backup like the Real-Debrid token, or left out?
5. First version without Telegram and without desktop system notifications
   (proposed), so it ships sooner?
