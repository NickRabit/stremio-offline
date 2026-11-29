# Notifications

Status: proposed, not implemented. Roadmap entry:
[Notifications](roadmap.md#notifications), first in the owner's order of
2026-11-29.

A new episode, a finished or failed download, a drained queue and a full disk
reach the household outside the open app: through **ntfy**, **Telegram** and
**browser notifications** (Web Push). The design goal that outranks every other
one: **a notification never names a title, a library, a path or an account that
the device's current viewer may not see.** A child must never learn of a title
from a notification, and neither may anyone else.

## What exists today

Read these before changing anything; the design leans on each of them.

| Piece | Where | What matters for notifications |
| --- | --- | --- |
| Queue-finished notice | `DownloadManager.trackRun`, `drainFor` in `server/src/downloads.ts`; `queueDrainNotice` in `web/src/App.tsx` | A run ends when the queue goes idle; the drain is kept **in memory** for 24 h per owner and per administrator, and counts are filtered by owner. The web shows it once per drain id (remembered in `localStorage`). The only notice today, and only inside an open tab. |
| Storage halt | `haltForStorage`, `checkSpace`, `releaseStorageHalt` in `server/src/downloads.ts` | ENOSPC/EDQUOT/EIO… halt the whole queue with `halt.reason = "storage"`; a timer frees it when every affected disk has room. The halt carries no title. |
| Job owner | `DownloadJob.ownerUserId`, `ownerOf(job)` | A job queued before ownership existed has none and is shown to administrators only. |
| Followed episodes | `FollowStore`, `FollowService`, `newEpisodes()` in `server/src/follows.ts` | An episode first seen by a check gets `firstSeenAt`. A follow is `notify` (show only) or `download` (`autoDownload`). A follow-queued job carries `follow: { followId, episodeKey }`. Children never get automatic downloads (`owner.child` check). |
| Who may see what | `allowedAddons` (`server/src/addons.ts`), library grants (`library-grants.ts`), `CHILD_ALLOWED` / `USER_ALLOWED` (`roles.ts`), `permissionsVersion` | A child account cannot follow, download, see the queue or reach settings. An ordinary account sees only its own jobs and follows, and only the addons and libraries granted to it. |
| Profile switching | `POST /api/profiles/switch`, `switchTargets` (`users.ts`) | One browser or TV moves between accounts of a household. **The device stays the same while the viewer changes** — the core of the child problem. |
| Outbound requests | `OutboundGuard`, `guardedFetch` (`outbound.ts`), `address-policy.ts` | Every server-side request goes through the guard; LAN and loopback targets are refused unless the policy allows them. |
| Service secrets | `realDebridToken`, `tmdbApiKey` in settings (`routes/settings.ts`, `backup.ts`) | Stored in `state.json`, written only by an administrator, carried in the settings backup. |
| Translations | `web/src/i18n/*.ts` (ten catalogues); `scripts/android-strings.mjs` | The server has no catalogue: server messages are English plus a key. The TV's strings are generated from the web catalogues by a key list; the same pattern serves the server here. |
| Web app shell | `web/public/manifest.webmanifest` | Installable, but **there is no service worker yet.** Web Push needs one. |
| Storage engine | SQLite (`adr/0001-sqlite-storage.md`) | Row-level writes; the owner wants no write without a change on the NAS. |

## Decisions

Proposed; each needs the owner's yes before implementation (see
[Open questions](#open-questions)).

1. **Recipients are adult accounts only.** A child account has no notification
   settings, no channels and receives nothing. It cannot follow or download, so
   it has no event of its own to hear about; anything it could receive would be
   someone else's. Routes for notification settings stay out of `CHILD_ALLOWED`.

2. **An event names only what its recipient owns or may see, decided at send
   time, not at the time of the event.**
   - *Download finished / failed*: sent to the job's owner. An administrator
     receives other accounts' jobs only by turning on "all accounts" (they see
     the whole queue anyway). A job without an owner goes to administrators.
   - *New episode released* (a `notify` follow) and *episode downloaded* (a
     follow-queued job that completed): sent to the follow's owner, and only
     while the owner may still use the follow's addon (`allowedAddons`) — the
     same rule that hides a follow from its owner elsewhere. A follow without a
     recorded addon is kept, as on Home.
   - *Queue finished*: counts filtered by owner, exactly as `drainFor` does.
     No titles.
   - *Disk full / space again*: administrators only, no title; the message
     names the disk only as "the download disk" or the library's name, never a
     path, so a phone lock screen shows nothing sensitive.
   - The account is re-read at send time: disabled, turned into a child or
     demoted → the event is dropped for it. `permissionsVersion` is captured
     with the event and compared at send; a change drops titles and sends the
     title-free variant only if the event kind is still allowed.
   - **Never** in any text: a file path, a library root, a source URL, an
     addon URL or name, another account's name, an error message from a
     source. Errors are a category key ("no source", "disk", "permission").

3. **Browser notifications carry no content through the push service.** The
   server sends a **payload-free** Web Push (VAPID only, no message
   encryption needed). The service worker then fetches
   `GET /api/notifications/pending` **with the cookie of whoever is signed in
   in that browser now**, and shows only what that account may see. This is the
   answer to the shared-device case:
   - A parent subscribed on the family tablet, then switched to the child
     profile: the push wakes the worker, the fetch runs as the child, the child
     owns nothing → the worker shows a fixed text with no title ("Something
     new in Stremio Offline for another profile"). Browsers require a visible
     notification for every push (`userVisibleOnly`); Safari revokes a
     subscription after a few silent pushes, so a title-free text is always
     shown rather than nothing.
   - Signed out, session expired, Cloudflare Access cookie gone, server
     unreachable: the same title-free text.
   - Titles never pass through Google, Mozilla or Apple push servers, and the
     subscription needs no third-party library for payload encryption.
   - A subscription is stored with the account that created it and the
     browser's session id; a push is sent only to subscriptions of the event's
     recipient. Sign-out and session revocation delete the subscriptions made
     by that session (the worker re-subscribes on the next sign-in if the
     account still wants it).

4. **ntfy and Telegram carry text, so they follow the recipient's choice of
   detail.** Each account chooses per channel:
   - **With titles** (default for ntfy and Telegram): "Severance S02E05 is
     downloaded".
   - **Without titles**: "A new episode is downloaded" — for a phone that the
     children also hold, or a topic subscribed on a shared tablet.
   The text is rendered in the recipient account's interface language.
   The settings page says plainly that what is sent to ntfy or Telegram is
   readable by those services and by every device subscribed to the topic or
   chat, and that a topic shared with a child's device must use "without
   titles".

5. **Who configures what.**
   - *Administrator, instance level* (Settings → Services → Notifications):
     turns each channel on or off; sets the **ntfy server** (default
     `https://ntfy.sh`, may be a LAN address of a self-hosted ntfy — allowed by
     an explicit LAN exception for that one host, set by an administrator) and
     an optional access token; sets the **Telegram bot token** (created through
     @BotFather by the administrator); Web Push needs nothing — the server
     generates its VAPID key pair on first use.
   - *Each adult account* (Settings → Account → Notifications): which events
     it wants, which channels, the detail level per channel, and quiet hours.
     For ntfy it picks only a **topic** (the server suggests a random one,
     22 base32 characters — anyone who knows a topic on a public server can
     read it); it cannot enter its own server URL, so an ordinary account
     cannot make the server send requests to an address of its choice. For
     Telegram it presses **Connect**, which opens
     `https://t.me/<bot>?start=<one-time code>`; the server learns the chat id
     from the bot's `/start` message. For the browser it presses **Turn on in
     this browser**.

6. **Telegram linking without a public address.** The NAS is usually behind
   NAT, so no webhook. The server calls `getUpdates` (long poll, 30 s) **only
   while a link code is pending** (at most ten minutes after Connect, at most
   one poller for the whole instance), matches `/start <code>`, stores the
   `chat_id` for that account and answers in the chat. Afterwards it only sends
   (`sendMessage`); no background polling. Codes are 128-bit, single-use, in
   memory. A group chat may be linked (household group); the settings text then
   repeats the "everyone in the chat reads it" warning.

7. **Events and their keys.**

   | Event | Default | Recipient | Title |
   | --- | --- | --- | --- |
   | `episode.released` — new episode of a `notify` follow first seen | on | follow owner | yes |
   | `episode.downloaded` — a follow-queued job completed | on | follow owner | yes |
   | `download.completed` — any other job completed | off | job owner | yes |
   | `download.failed` — a job ended `failed` (not paused, not removed) | on | job owner | yes |
   | `queue.finished` — the existing drain | off | as `drainFor` | counts only |
   | `storage.halted` / `storage.resumed` | on for administrators | administrators | no |
   | `follow.attention` — an automatic download needs attention (no source after the ladder, library not allowed) | on | follow owner | yes |

   A completed follow job sends `episode.downloaded`, never also
   `download.completed`. Several events of one kind for one account within
   **two minutes** are folded into one message ("3 episodes are downloaded:
   …", titles capped at five, then "and 4 more"); a whole season queued at once
   therefore sends one or a few messages, not forty.

8. **Durable inbox, written only when something happens.** One SQLite table
   `notifications` (`id`, `owner`, `kind`, `createdAt`, `permissionsVersion`,
   `data` JSON with ids only — follow id, episode key, job id, counts — never
   rendered text) plus a per-channel delivery state. A row is written once per
   event and updated once per delivery attempt; rows older than 30 days are
   pruned by the existing maintenance pass. Text is rendered at delivery from
   current data, which is how rule 2 is checked at send time. The inbox also
   backs the worker's `pending` read and survives a restart (an event that was
   not yet delivered is retried after boot, up to 24 h old, then dropped).
   No write happens when nobody wants the event: the event is matched against
   preferences first.

9. **Delivery.** One in-process sender, a small queue, through `guardedFetch`.
   Retries 3× with backoff on network errors and 5xx/429 (respecting
   `Retry-After`); a 4xx that means "gone" (Telegram 403 bot blocked, Web Push
   404/410) disables that destination for the account and shows it in its
   settings. A per-destination limit (at most 20 messages an hour) protects
   against a loop flooding a phone. Quiet hours hold `episode.*`,
   `download.*`, `queue.*` until the hours end; `storage.*` is never held.
   Nothing is sent while the instance is in restricted mode.

10. **Translations on the server without a second catalogue.** Notification
    texts live in the ten web catalogues under `notify.*` keys (written by
    hand into all ten, per the project rule). A build step, modelled on
    `scripts/android-strings.mjs`, extracts those keys into
    `server/src/notify-strings.generated.ts`; a test fails when a key is
    missing in any language. English is the fallback.

11. **Secrets.** The Telegram bot token and the ntfy access token are written
    only by an administrator, never returned by an API after they are set
    (the settings answer says "set" / "not set"), never logged, redacted from
    client and server logs. The VAPID private key is generated on the server
    and stored in the data folder like `media-server.key`. Subscription
    endpoints, ntfy topics and Telegram chat ids are per-account data, not
    returned to any other account. Whether the bot token goes into the
    settings backup is open question 4.

12. **Clients.**
    - *Web and the iPhone home-screen app*: settings page and the service
      worker. iOS delivers Web Push only to a home-screen app (iOS 16.4+);
      the page says so in Safari.
    - *Desktop apps*: Electron has no push service, so the desktop window shows
      the same inbox as system notifications while the app is running (polling
      the existing snapshot interval). The browser option is hidden there.
    - *Android TV*: nothing in this work. A television is shared by
      definition; a TV notification would need the same shared-device rule and
      is out of scope.

## Server contract

New routes (adult `USER_ALLOWED`, not `CHILD_ALLOWED`; administrator routes as
usual):

| Route | Who | What |
| --- | --- | --- |
| `GET /api/notifications/settings` | adult | Own preferences, linked destinations (masked), which channels the instance offers, the VAPID public key. |
| `PUT /api/notifications/settings` | adult | Events, channels, detail level, quiet hours. |
| `POST /api/notifications/ntfy/topic` | adult | Set or regenerate the own topic. |
| `POST /api/notifications/telegram/link` | adult | Start a link; answers the `t.me` URL and an expiry. `DELETE` unlinks. |
| `POST /api/notifications/push` | adult | Store this browser's subscription (endpoint and keys), bound to the session. `DELETE` removes it. |
| `POST /api/notifications/test` | adult | Send a test message to one destination; at most once per 30 s. |
| `GET /api/notifications/pending` | adult **and child** (returns an empty list for a child) | What the current account may see from the last 24 h, rendered in its language; used by the service worker and the desktop. Marks returned rows as shown for that account. |
| `PUT /api/settings` (fields) | admin | Channel switches, ntfy server and token, Telegram bot token. |

`/api/notifications/pending` is the one route a child may call, so that a
worker running in a browser where a child is signed in gets an empty answer,
not a 403 it would have to interpret. It never reveals that another account has
pending items beyond the fixed "another profile" text, and only when the
subscription's owner differs from the current viewer.

## Acceptance scenarios

Each needs a test that fails without the change; the starred ones are the child
boundary and must exist before any channel ships.

1. ★ A parent's follow finds a new episode while the family tablet is switched
   to the child profile: the push arrives, the worker's fetch runs as the
   child, the notification shows the fixed title-free text, the parent's
   inbox row is still pending for the parent.
2. ★ A child account calls every notification route except `pending`: 403.
   `pending` answers an empty list, even when the device's subscription belongs
   to a parent with pending items.
3. ★ An account loses the addon of a follow (grant removed) between the event
   and the delivery: nothing is sent with the title; with the title-free kind
   still allowed, the title-free text is sent.
4. ★ An account is turned into a child account while it has undelivered rows:
   nothing is delivered, its destinations are disabled, its subscriptions
   deleted.
5. An ordinary account never receives an event about another account's job,
   even with "all accounts" (administrator-only) sent in the request body.
6. A job without an owner: administrators only.
7. Storage halt: administrators get one `storage.halted` per halt and one
   `storage.resumed`; the text contains no path.
8. A season of 40 episodes queued and completed within minutes: at most a few
   folded messages, titles capped.
9. A failed delivery to ntfy (500 twice, then 200) is retried and delivered
   once; Telegram 403 disables the chat for the account and the settings show
   it; Web Push 410 deletes the subscription.
10. Restart with an undelivered row younger than 24 h: delivered after boot;
    older: dropped, logged once.
11. Restricted mode: nothing is sent, the routes answer as for any setting in
    restricted mode.
12. Telegram link: a wrong or expired code is ignored; a used code cannot link a
    second chat; no `getUpdates` call happens when no link is pending (test
    with a fake clock and a fake Telegram).
13. Sign-out and session revocation delete that session's subscriptions.
14. No text contains a path, an addon URL or a source error message (a test
    renders every event kind with hostile data in those fields).
15. Language: a Czech account receives Czech text; a key missing in a catalogue
    fails the build test.
16. No SQLite write for an event nobody subscribed to (test counts writes).

## Suggested PR boundaries

One feature, one PR chain per [the project's practice](roadmap.md), screenshots
once at the end:

1. Server core: events from `downloads.ts` and `follows.ts` into a notifier,
   the visibility check, the inbox table, `pending`, preferences routes, the
   string generator. No channel yet; the web shows the inbox as in-app
   notices (replacing the `localStorage` drain notice).
2. ntfy (smallest channel; owner's NAS) and the administrator settings.
3. Web Push: VAPID, service worker, subscription lifecycle, scenario 1.
4. Telegram: bot token, linking, sending.
5. Desktop system notifications from the inbox.

## Non-goals

- Notifications on Android TV, email, Discord, Pushover, Apprise, webhooks.
  (A generic webhook would send titles to an arbitrary URL; it can come later
  behind the same visibility rule.)
- Notifying a child account of anything.
- Rich notifications with posters (an image URL would leak through the push or
  chat service; ntfy/Telegram attachments are a later option behind "with
  titles").
- Actions in the notification ("download now", "retry"). Tapping opens the
  app at the relevant page; nothing is done from the notification itself.
- Sign-in alerts; they belong to [Sign-in security](roadmap.md#sign-in-security)
  and will reuse this channel.

## Open questions

For the owner:

1. Children receive nothing at all (decision 1) — or should a child be able to
   receive "a new episode of a series a parent chose for you"? (Would need
   follows on behalf of a child, which do not exist.)
2. Default detail level for ntfy and Telegram: with titles (proposed) or
   without?
3. Is `https://ntfy.sh` an acceptable default, or should ntfy stay off until an
   administrator enters a server?
4. Should the Telegram bot token be carried in the settings backup like the
   Real-Debrid token (consistency), or left out (it can send as the household's
   bot)?
5. Is a ten-minute `getUpdates` window only after Connect acceptable, given
   that the server never polls Telegram otherwise?
