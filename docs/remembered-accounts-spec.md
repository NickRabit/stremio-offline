# Remembered accounts on a device

Status: shipped in 0.7.271 (#1081). Accepted by the owner on 2026-12-17 with the recommended
answers to the open questions (default *nothing*, legacy seeds), after five rounds of DeepSeek
design review (see [Review](#review)). Replaces the administrator-chosen switcher group of
[profile-switching-spec.md](profile-switching-spec.md) (shipped in 0.7.104). Everything that
document says about unlocking (PIN, password, two-step codes, attempt limits, a switch issuing a
fresh session and stopping the old one's playback) stays unless this one says otherwise.

## Goal

Before 0.7.271 a device held one account. The administrator put accounts into
one switcher group, and any member could switch to any other member on any
device the member was signed in on. That had three problems:

1. **It needs the administrator.** A household member cannot add themselves to the television;
   somebody with Settings → Users has to tick a box.
2. **It is all or nothing.** A guest is either in the group, and then sees every member on every
   device, or outside it and cannot switch at all. A friend cannot sign in on the living-room
   television next to the family without joining the family's group.
3. **The reach is wider than the device.** A member set to *Nothing* can be entered from any
   device any other member uses, including a phone that person never touched.

Replace the group with what streaming apps do: **every device remembers the accounts that signed
in on it**. Switching moves between those. Adding a person means signing in once on that device;
signing out removes that one person from it.

## Decisions

The owner accepted the recommended answers on 2026-12-17; decision 9 stays open for later.

| # | Question | Decision |
| --- | --- | --- |
| 1 | Who appears in the switcher on a device | The accounts **remembered on this device**: each signed in there with its password (and second factor), or by a pairing approved by that account. Nothing else. The administrator group is removed. |
| 2 | What entering a remembered account takes | **Nothing** or a **PIN**, a property of the **account**, so it applies on every device that remembers it. An administrator or an account with two-step sign-in always uses the PIN; until one is set, that account opens with the password and, with two-step sign-in, its code. An ordinary account that chose a PIN but has none also opens with the password until a PIN is set. The password is always accepted, and a PIN never asks for the two-step code. |
| 3 | Who chooses it | **The account itself** in Settings → Account, confirmed with its password; the administrator can set it for anyone. A child's is set by the administrator only. |
| 4 | Default for an account that never chose | *Nothing* for an ordinary account without two-step sign-in, the password otherwise. Today's default is the password because the group reached every device; the device's own memory is a much smaller reach. An account that already stored a method keeps it. |
| 5 | Adding an account | **Add account** in the switcher opens the ordinary sign-in screen (with a Back that returns to the account that was active). Any successful sign-in on a device the server already knows remembers the account there and enters it; there is no separate add mode in the API. |
| 6 | *Keep me signed in* off (web) | Such a sign-in is **not remembered**: it is a one-off session, and switching away from it signs it out. |
| 7 | Signing out | **Sign out** ends the active account's session **and forgets it on this device**. The device then shows the switcher with the accounts it still remembers, or the sign-in screen when none are left. **Sign out of all accounts on this device** forgets every one. |
| 8 | Removing another account from the device | **Remove from this device** on an account that is not active takes what entering it takes (its PIN, password or nothing). Somebody who left a PIN-protected account behind removes it from their own *Signed-in devices*, or the administrator does, or *Sign out of all accounts on this device* clears the device. |
| 9 | Start-up | The account that was last active, as today. A "Who is watching?" screen at every start is **open** for a later per-device setting. |
| 10 | How long an account stays remembered | Exactly as long as its sign-in would last on that device: while it is active its session renews with use as today; from the moment the device switches away, the remaining time runs down without renewal. An expired account stays listed for 30 more days with a key and takes the password, which renews it; then it disappears. |
| 11 | Limit | At most 10 remembered accounts on one device, expired ones included. |
| 12 | Migration | The old group's faces stay listed on each device after the update, but the **first entry of each takes its password** (see [Migration](#migration)). |
| 13 | Notifications | Reach only the account that is active on a device, as today (a switch already drops the browser subscription). An inactive remembered account receives none on that device. |
| 14 | Administrator shortcut | In **Settings → Users**, the account dialog has **Sign in on this device**. It opens the same *Add account* sign-in with the name filled in and locked; the account's own password (and second factor) is still required. No server route of its own: it is an ordinary sign-in on a known device. Not offered for the administrator's own account, a disabled account, or in restricted mode. |

## What already exists

Read [users.md](users.md) and [profile-switching-spec.md](profile-switching-spec.md) first.

- A session is a stateless token signed with the account's own secret (`server/src/auth.ts`). It
  carries a **device key** (`d`) that survives renewal, secret rotation and profile switches.
  `session-renewal.ts` slides a remembered session's expiry with use. Revoking one session puts
  its id in the account's `revoked` ledger; rotating the account's secret (password change,
  *Sign out everywhere*) voids every token at once.
- Accounts, their secrets and `revoked` ledgers live in `state.json` and change through
  `store.update`, one serialised write.
- `DeviceRegistry` (`server/src/devices.ts`, SQLite table `devices`) keeps **one row per device
  key**, pointed at the account active there; a switch re-points it and drops its custom name and
  push endpoint, `forget()` deletes it on sign-out. It drives *Signed-in devices*.
- The browser keeps the session in the HttpOnly cookie `stremio_offline_session`
  (`SameSite=Lax`); the television keeps it in the encrypted `SessionStore` through `CookieStore`,
  which persists only that cookie. Signing out clears it, and with it the device key.
- `POST /api/profiles/switch` checks the secret, revokes the caller's session, issues one for the
  target with the caller's expiry, and stops the caller's playback. `switchTargets` decides who
  may be entered; a child only non-child accounts that need a PIN or password.
- The `/api` gate (`server/src/index.ts`) refuses every request without a session except the
  exact paths in `OPEN_PATHS`; the role, must-change-password, two-step-setup and restricted-mode
  gates all read the session's account.
- Kids mode ([kids-mode-spec.md](kids-mode-spec.md)) relies on the switcher: a child leaves only
  into an account that needs a PIN or the password.
- Pairing: the TV shows a code, a signed-in phone approves it, the TV gets a session for the
  **approving** account. Two-step sign-in keeps a pending challenge between the password and the
  code.

## Security model

1. **A device can enter only accounts that proved themselves on it.** A remembered entry is created
   only by what a sign-in takes: the password with its second factor, or a pairing approved by
   that account. Never from another account's session.
2. **One live session per device, enforced by the server.** The device record holds an
   **active slot**: the account, session id, expiry and kind of the one session the server last
   issued to it, remembered or one-off. Every route that issues a session to a device (sign-in,
   second step, pairing poll, switch, password change, two-step enrolment and removal, *Sign out
   other devices*) writes the slot in the same `store.update` that issues it, with the session id
   generated inside that write. Every sign-in, switch and sign-out on the device revokes the slot's
   session, whatever the request presents, so a client that hides its session cookie and acts
   with the device credential alone still ends up with a single valid session.
3. **Remembering does not extend a sign-in** (decision 10). A session issued on entering an
   account expires when the entry does; renewal then slides it as any session.
4. **The account stays in control.** Each entry carries a tag of the account's secret: a password
   change or *Sign out everywhere* voids the account's entries on every device. *Signed-in
   devices* lists every device that remembers the account, active or not, and removing one voids
   that entry and its session.
5. **A device credential, not a guessable key.** Acting without a live session (the switcher after
   a sign-out) takes a 32-byte random device secret that only the device holds. The server keeps
   its SHA-256 on the device record, which is deleted when the device has no entries and no live
   session left; the credential dies with it. Device keys, which travel inside tokens, never
   authorise anything.
6. **A child cannot get out by leaving.** The device record carries a **child latch**, set
   whenever a child account becomes active there and cleared only when a non-child account is
   entered with proof (PIN, password, pairing) or the device is wiped. Marking an account as a
   child sets the latch on every device where it is active, in the same write. The device acts
   under the child policy while the latch is set **or** its active account is a child: it lists and enters only adult accounts that need a PIN or the
   password, removes nothing, and offers sign-out only when the child is the only account on the
   device. The latch does not depend on entries, so a child session or entry that expires leaves
   the device under the child policy, not under nobody's.
7. **Attempts are counted per target account** across devices, with the existing limits and PIN
   lock; credential-only requests are also limited per device.
8. **Restricted mode** lists nothing and refuses every switch and removal, as today. A sign-in in
   restricted mode works as it does today and touches no device record: no entry, no slot, no
   credential.

What this gives up compared with 0.7.270: an account opened with *nothing*
can be entered by anyone holding a device that remembers it. That is the
feature; the account's owner signed in there on purpose, and a PIN remains for
a parent's account on a shared television.

## Data model

### Device records in the state

One optional map on the state (`State.deviceAccounts`), keyed by device key:

```ts
deviceAccounts?: Record<string /* device key */, {
  credential?: string;          // SHA-256 of the device secret, hex; absent until issued
  active?: {                    // the active slot of rule 2
    userId: string;
    sid: string;
    expiresAt: number;          // as issued; renewal does not write it (see below)
    remember: boolean;          // false: a one-off sign-in, never kept as an entry
  };
  childLatch?: true;            // rule 6
  description: string;          // what the device called itself, for Signed-in devices
  entries: Record<string /* user id */, {
    secretTag: string;          // secretTag(account.secret) when made or renewed
    expiresAt: number;          // decision 10; meaningful while the entry is not active
    addedAt: number;
    legacy?: true;              // seeded by the migration: the first entry takes the password
  }>;
}>;
```

Why in `state.json` and not in a new SQLite table: the device record, the `revoked` ledgers and
the account secrets must change in one write. `state.json` and the app database are written one
after the other, so a switch spanning both could revoke the old session without recording the
new slot, or the reverse. Every write this adds already happens today (a sign-in, a switch, a
sign-out and a password change each write state); listing and session renewal write nothing.

**Expiry without renewal writes.** Renewal slides a remembered session's token without writing
state, so the slot's `expiresAt` can be older than the token's. When the device leaves the active
account, the entry's `expiresAt` becomes the expiry of the session the request presents, if it
presents the slot's session; otherwise the latest expiry actually observed for that session id,
which is `max(slot.expiresAt, the registry row's expires_at for the same sid)` — a value the
device really held, never an estimate. Remembering therefore never extends a sign-in; at worst
it ends one renewal early. The same observed expiry is used wherever an active slot's expiry is
read: to decide that the slot's session has run out, and as the start of the 30-day listing of
an entry whose session ran out while active. The next write of that device freezes it into the
entry.

An entry is **usable** while the account exists, is enabled, does not owe a password change, its
`secretTag` matches and either it is the active slot's account with a live session or its
`expiresAt` is in the future. An **expired** entry is listed for 30 days after `expiresAt` and
takes only the password. Any other entry is ignored and removed at the next write of that device.
What other operations do to the device records, each in the same `store.update` as the
operation itself:

| Operation | This device | Other devices |
| --- | --- | --- |
| Password change, two-step enrolment or removal, *Sign out other devices* (rotate the secret and reissue a session here) | Entry re-tagged, slot rewritten with the reissued session | The account's entries fail their tag |
| *Sign out everywhere* (rotates, reissues nothing) | Entry removed, slot cleared | The account's entries fail their tag |
| Administrator resets the password, disables, or signs the account out | — | Entries fail or are ignored; slots naming the account revoked |
| Account deleted | — | Entries removed, slots naming it cleared |
| A device removed in *Signed-in devices* | — | That entry removed; its slot revoked if active |

A device record with no entries (expired entries still listed count) and no live slot is deleted,
credential and child latch included: with no account left on the device there is nobody the latch
protects.

`UserRecord.switcher` is no longer read (left in stored data); `PublicUser.switcher` goes. The new
state map is added by a numbered state migration. `GET /auth/me` keeps `canSwitch` (another usable or expired entry on this device, or room
to add one) and gains `deviceCredential` (see *Getting a credential later*).

`DeviceRegistry` stays the source of a device's name and *Activity*. Its row is kept while the
device remembers any account: a sign-out with entries left marks the row signed out instead of
deleting it, so a name the user gave the device survives a switch through the chooser.

## API

All under `/api`; every answer carries `cache-control: private, no-store`.

### Who is asking

Before the `/api` gate, each request resolves to one of:

- an **account session**, as today;
- a **device** principal: no usable session, but a device credential that matches a device
  record. The
  web sends it in the cookie `stremio_offline_device` (`HttpOnly`, `SameSite=Strict`, `Path=/api`,
  `Secure` on HTTPS, host-only, `Max-Age` 400 days); the television keeps the same cookie in
  `CookieStore`, which today persists only the session cookie. The value is
  `<deviceKey>.<secret>`.

A device principal reaches exactly the routes marked *device* below and nothing else; it is never
treated as `OPEN_PATHS`, and the restricted-mode and rate-limit gates apply to it (limited per
device key once the credential checks out, per address before that). Cookie-authenticated
mutations by a device principal also require JSON and `Sec-Fetch-Site: same-origin` when the
browser sends it, like the pairing approval.

### `GET /profiles` (session or device)

```json
{ "profiles": [
  { "id": "usr_1a2b3c4d", "username": "Jana", "unlock": "pin", "current": false, "pinLocked": false },
  { "id": "usr_9c0d1e2f", "username": "Host", "unlock": "password", "current": false, "expired": true },
  { "id": "usr_5e6f7a8b", "username": "Ondra", "unlock": "password", "current": true }
], "canAdd": true, "canSignOut": true }
```

- This device's usable and expired entries, in the order they were added; avatars as today.
- `unlock` is the account's method, except `"password"` for an expired or legacy entry.
- Under the child policy (rule 6): the child and adult entries that need a PIN or the password,
  nothing else; `canAdd: false` (the interface offers no Add account; see below); `canSignOut`
  true only when the child is the only account on the device, counting a one-off slot as an
  account.
- `canAdd` is false at the limit and in restricted mode.

### `POST /profiles/switch` (session or device)

Body as today: `{ "id", "pin"?, "password"?, "code"?, "recoveryCode"? }`.

- The target must be an entry of this device, usable or expired; anything else is
  `404 err.profileUnavailable`, the same answer for every reason.
- An expired or legacy entry takes only the password (with its second factor). Success clears
  `legacy` and renews the entry.
- Inside one `store.update`: re-read the accounts and the device record, re-check the entry,
  the secret tag, the checked password or PIN hash, the child latch and the second-factor state;
  revoke the slot's session and the presented one; set the leaving entry's `expiresAt` as in
  [Data model](#device-records-in-the-state), or drop it if the slot was one-off (decision 6);
  issue the target's session with expiry = the target entry's `expiresAt` (a fresh lifetime after
  a password) and write it into the slot; set or clear the child latch.
- After the write: stop playback, media reads and device transfers of **every** session id the
  write revoked (the slot's and the presented one), not only the presented one.

### Signing in on a known device (session or device)

There is no add flag. `POST /auth/login`, `POST /auth/login/code` and `POST /auth/pair/poll`
recognise the device from the presented session or device credential; `POST /auth/login` and
`POST /auth/pair/start` store that device key **in the pending record** (the two-step challenge
or the pairing), so the step that completes the sign-in does not take it from the request again.
The completing step runs one `store.update` that:

- re-checks the exact proof against the current state and refuses, changing nothing, if any of it
  moved since it was checked: the password hash and secret the password was checked against, the
  second factor and the challenge's secret tag, or for a pairing the approving session's id,
  secret and revocation;
- re-checks that the device record still exists with the same credential, and, when the account
  has no entry there yet, that the limit (expired entries count) has room; refuses
  `409 err.tooManyAccounts` otherwise. The limit is also checked before the password is hashed;
- performs the same leaving transition as a switch: revokes the slot's session and the presented
  one, sets the leaving entry's `expiresAt` as in [Data model](#device-records-in-the-state) or
  drops it if the slot was one-off; then writes the new slot and creates or renews the entry
  unless the sign-in is one-off (decision 6);
- clears the child latch when the account is not a child, sets it when it is.

A sign-in from a device the server does not know starts a new device: a new device key, a new
record and its first credential, in the device cookie. 

**Getting a credential later.** `GET /auth/me` says `deviceCredential: false` when the request
carries a valid session of a known device but no matching credential (a record made by the
migration, or an answer that never reached the device). A current client then calls
`POST /auth/device` once; old clients never do, so they cause no writes. The record keeps up to
three **pending** credential hashes, each valid for ten minutes; the first request that presents
one of them promotes it to the credential and drops the rest. Racing calls therefore cannot leave
the device holding a credential the server forgot.

**Keeping it.** The web cookie has `Max-Age` 400 days, the longest a browser keeps one. Whenever a
request presents the valid device cookie and its session renews, the answer sets the same cookie
again with a fresh `Max-Age` (the request carries the value; no state is written). The television
keeps its credential until the app's data is cleared.

A replayed pairing poll returns the session it already issued only while that session is still the
device's slot. Under the child latch the interface offers no *Add account*; the server still
accepts a sign-in, because a password is the same proof the switcher accepts from a child.

### `POST /profiles/forget` (session or device)

Body `{ "id", "pin"?, "password"? }`. Forgets an entry that is not active on this device, after
the same unlock as entering it (decision 8). Refused under the child policy.

### `POST /auth/logout` (session or device)

- Default: revoke the active session, forget the active entry on this device. Answers
  `{ "remaining": 2 }`; the device cookie stays while entries remain, and is cleared with the
  last.
- `{ "device": true }`: forget every entry on this device, revoke the active session, clear the
  device cookie and the device's registry row.
- `{ "everywhere": true }`: as today (rotates the secret), which voids this account's entries on
  every device. Only with a live session; refused to a device principal.
- Under the child policy only the default, and only when the child is the only account on the
  device (a one-off slot counts); it then clears the whole device record.

### Signed-in devices

`GET /auth/devices` lists, besides the devices where the account is active, the devices that
remember it (`active: false`), each with its own id. `DELETE /auth/devices/:id` forgets that
entry and, if it is active, revokes its session and stops its playback; the device's other
accounts are untouched. The administrator's per-user list does the same.

### Gates

- `USER_ALLOWED` and `CHILD_ALLOWED`: `GET /profiles`, `POST /profiles/switch`,
  `POST /profiles/forget`; the handlers apply the child policy.
- `POST /auth/device` (session only) issues a pending credential, see above.
- The *device* routes are `GET /profiles`, `POST /profiles/switch`, `POST /profiles/forget` and
  `POST /auth/logout` (without `everywhere`). The sign-in routes stay in `OPEN_PATHS` as today and
  read the device credential when it is there.
- Nothing is added to `ALLOWED_MUTATIONS`.
- All behind `authLimit`.

### Errors

New: `err.tooManyAccounts`. Existing: `err.profileUnavailable`, `err.badPin`, `err.pinLocked`,
`err.badCredentials`, `err.notAllowed`.

## Migration

A numbered state migration adds `deviceAccounts` and runs once. It cannot seed entries directly:
the registry knows which account is active on a device but not whether that session was
remembered, and it knows nothing of the other accounts. So:

1. The migration writes `legacySeeds`: for every usable registry row whose account was in the
   switcher group, the device key, that account, and the accounts it could switch to under the
   old rules. Seeds expire 30 days after the migration.
2. The first request that carries a valid session with that device key consumes the seed in one
   write: it creates the device record with its first credential (delivered in that answer), the
   slot from that session, the child latch if the session's account is a child, the account's
   entry only if the session is remembered, and a **legacy** entry for each other account, which
   lists but takes the password on first entry. A one-off session consumes the seed and keeps no
   entries; its slot and latch are still written.
   Devices with a session but no seed get their record, slot, latch and credential the same way
   on their first request.
3. A consumed seed is gone, so forgetting an entry later never brings it back.

Old clients:

- an old television app sends only its session, so while it is signed in it lists the device's
  entries and switches; it does not keep the device cookie, so after a sign-out it shows the
  sign-in screen as today and its next sign-in starts a new device. The old device's entries then
  expire on their own;
- the web is always current.

## Web and desktop

- **Account menu** (face in the top bar): the other remembered accounts with their lock or key,
  **Add account**, **Sign out**. Each row's menu has **Remove from this device**.
- **Add account** opens the sign-in screen with a back arrow and the title *Add account*.
- **After a sign-out with accounts left**: a full-page chooser (*Who is watching?*) with the same
  rows, **Add account** and **Sign out of all accounts on this device**. Nothing of any account
  is drawn before one is entered.
- **After a switch, add or sign-out**: clear the stored Home and reload, as today, and tell other
  tabs through a `BroadcastChannel` so they reload too instead of acting as the previous account.
- **Settings → Account → Opening this account**: *Nothing* or *PIN* with the PIN field,
  confirmed with the current password. An administrator or an account with two-step sign-in has
  no select and sees that it always opens with its PIN. Until a PIN is set, a status line says
  that the password is asked for instead, with the authenticator code for two-step sign-in. A
  line says the choice applies on every device that remembers the account.
- **Settings → Users → account**: the *In the profile switcher* switch goes; method and PIN stay.
  **Sign in on this device** (decision 14) opens *Add account* with the name filled in.
- **Settings → Account → Signed-in devices**: remembered devices appear with *Not active*.
- The desktop app's saved servers are unchanged; the child lock of the desktop shell keeps asking
  `GET /auth/me`.

## Android TV

- **Switcher** (OK on the account item): the row of remembered accounts as today, **Add account**
  as the last tile, **Sign out** below. *Remove from this device* is a long press on a tile, with
  the tile's unlock.
- **Add account** opens the existing sign-in screen (pairing code with QR, or password) in add
  mode. The pairing is approved on the phone of the person being added. Back returns to the
  switcher with nothing changed.
- **After a sign-out with accounts left**: the switcher full screen with **Add account** and
  **Sign out of all accounts**; Back does nothing there.
- `CookieStore` keeps the device cookie next to the session cookie; clearing the app data forgets
  the device.
- Compatibility: minimum API stays; check on API 28 and API 31 with a remote only. Strings come
  from the web catalogue through `strings.keys`.

## Kids mode

Decision 5 of [kids-mode-spec.md](kids-mode-spec.md) holds, read against this device's memory and
rule 6: a child sees and enters only remembered adult accounts that need a PIN or the password,
adds nothing, removes nothing, and can sign out only when nobody else is remembered on the device.
An expired child session leaves the device under the child policy.

## Not in this design

- A "Who is watching?" screen at every start (decision 9).
- A per-device unlock method.
- Profiles under one account; biometric unlock; moving a remembered account to another device.

## Slices

1. **Server**: device records with slot, entries and child latch, device principal and credential, list, switch, sign-in on a known device
   (password, two-step, pairing), forget, sign-out, signed-in devices, migration, gates. Route
   tests against a real store.
2. **Web**: account menu, add mode, chooser after sign-out, account and admin settings, tab
   broadcast, i18n in every catalogue, component and end-to-end tests.
3. **Android TV**: device credential, add tile and add mode, chooser after sign-out, removal,
   instrumented D-pad tests written to fail first.
4. **Docs**: `users.md`, `kids-mode-spec.md`, `profile-switching-spec.md` marked as superseded.

## Acceptance

Server:

- a device lists exactly the accounts that proved themselves on it; another device's entries are
  invisible and answer `404` on switch and forget;
- an account set to *nothing* cannot be entered from a device it never signed in on;
- an entry left by a session that was never renewed expires when that session would have,
  whichever principal leaves it;
- *Sign out everywhere* leaves no usable entry on the device it was pressed on; a password change
  keeps the entry there; a password changed between the check and the write of a sign-in issues
  nothing;
- a device migrated while a child was active is under the child policy and receives a credential;
  so is a device whose active account is marked a child while active;
- a device whose credential answer was lost receives a new one with its next session request;
- a client that withholds its session and switches twice with the device credential holds one
  valid session afterwards; so does one that signs in again while hiding its session, one that
  hides a one-off session, and one that hides the session a password change reissued;
- an entry left inactive expires when its sign-in would have; a switched-in session renews like
  any other; an expired entry takes only the password and renews;
- a password change or *Sign out everywhere* voids the account's entries everywhere; removing a
  remembered device in *Signed-in devices* voids only that entry and its session;
- sign-out forgets only the active entry; `device: true` forgets all and the credential stops
  working; a forged, stale or orphaned credential lists nothing and adds nothing;
- a one-off sign-in (*Keep me signed in* off) is never listed after switching away;
- the limit counts expired entries and is checked before the password is hashed;
- a child lists and enters only PIN/password adult entries, cannot forget, cannot sign out while
  others are remembered; after the child's session and entry expire the device is still under
  the child policy until an adult enters with proof;
- a device principal cannot sign anybody out everywhere;
- the device key survives a two-step challenge and a pairing and the sign-in completes once; a
  replayed poll after the device switched away issues nothing;
- at the limit, signing in again as an already remembered account still works;
- restricted mode lists nothing and refuses every change;
- a seed is consumed once, never recreates a forgotten entry, keeps nothing for a one-off
  session, and legacy entries take the password;
- an old television app with only a session lists and switches;
- no response or log line carries a PIN, a device secret or its hash.

Web: switcher, add, chooser after sign-out, removal and settings in component tests; one
end-to-end run that adds a second account, switches, signs out of one and enters the other from
the chooser, on desktop and phone viewports, with a second tab that reloads.

Television: instrumented tests that add an account by pairing, switch, remove one, and enter an
account from the chooser after a sign-out.

## Review

DeepSeek reviewed the design twice on 2026-12-17 against the code. The first round, on the first
draft, found 17 points:

| Finding | Resolution |
| --- | --- |
| A device credential could mint several live sessions | Rule 2: the server revokes the device's active slot on every sign-in, switch and sign-out. |
| Entries in SQLite and revocations in `state.json` cannot change atomically | Device records live in `state.json`, written in the same `store.update`. |
| Session renewal would outrun the entry's expiry | Decision 10: the entry follows the session while active and runs down only while inactive. |
| A child could sign out and use the chooser without the child policy | Rule 6 and the kids-mode section. |
| The unlock method is per account, not per device | Decision 2 says so; per-device method is out of scope. |
| *Keep me signed in* off became durable | Decision 6: such a sign-in is never remembered. |
| `OPEN_PATHS` would skip the other gates | A typed *device* principal reaching listed routes only. |
| The device cookie had no CSRF contract | `SameSite=Strict`, `Path=/api`, `Secure`, same-origin check. |
| Migration cannot prove other accounts signed in on a device | Legacy entries that take the password first. |
| Migration idempotency | A numbered migration recorded once. |
| One registry row per device key | Entries are separate; the row keeps the name and survives a sign-out with entries left. |
| Push notifications per entry | Decision 13: active account only, as today. |
| Orphaned credentials | Rule 5: a credential exists only on entries and dies with the last. |
| Add intent across two-step and pairing | Stored in the pending record, completed once in one write. |
| Other browser tabs acting as the previous account | `BroadcastChannel` reload. |
| Old televisions after sign-out | Stated: they start a new device; old entries expire. |
| Expired entries filling the limit | Listed 30 days, counted in the limit, then removed. |

The second round checked those resolutions and found seven more:

| Finding | Resolution |
| --- | --- |
| An active entry's expiry and session could not be known without the token | The device's active slot in the state; leaving expiry bounded as in [Data model](#device-records-in-the-state). |
| One-off and reissued sessions had no recorded id to revoke | The slot records every session issued to the device, written in the same update. |
| A plain sign-in on a known device was not a defined handoff | No add flag: every sign-in on a known device is the same atomic handoff. |
| The child policy depended on entries that expire | A child latch on the device record. |
| A device principal could sign an account out everywhere | Only with a live session. |
| Migration could not tell remembered from one-off sessions | Seeds consumed by the first real session. |
| The limit refused renewing an existing entry | Checked only for an account with no entry. |

The third round found six more:

| Finding | Resolution |
| --- | --- |
| The leaving expiry estimate could outlive a never-renewed session | Only an expiry actually observed for that session id. |
| Secret rotations treated alike | One table per operation; *Sign out everywhere* removes the entry here too. |
| A sign-in's proof could be invalidated between the check and the write | The completing write re-checks the exact proof. |
| Migration did not set the child latch | Set when the session's account is a child. |
| Migrated devices had no credential | Issued with the first answer to a valid session. |
| A sign-in did not perform the leaving transition | Same transition as a switch. |

The fourth round found three more:

| Finding | Resolution |
| --- | --- |
| An account marked a child while active left the latch unset | The marking sets the latch; the policy also applies whenever the active account is a child. |
| The 30-day listing counted from a stale issue time | It counts from the observed expiry, frozen into the entry at the next write. |
| A lost credential answer left no way to recover | A valid session of the device receives a fresh credential; the old hash stays valid five minutes. |

The fifth round found seven more:

| Finding | Resolution |
| --- | --- |
| Sign-in in restricted mode could add or switch accounts | Restricted sign-in touches no device record. |
| Only the presented session's playback was stopped | Every revoked session id is stopped. |
| The device cookie expired with the longest session | Re-set with a fresh `Max-Age` whenever the session renews. |
| One credential hash could not survive racing recoveries | Up to three pending hashes, promoted on first use. |
| Old clients would rotate the credential on every request | Recovery only through an explicit `POST /auth/device`. |
| A lone child on a one-off sign-in could not sign out | A one-off slot counts as an account. |
| Deleting an empty record dropped the latch | Stated: with no account left there is nothing to protect; listed expired entries count. |

Five rounds were run; the findings fell from 17 to 7 per round and from blockers to medium points.
The accepted implementation shipped in #1081.
