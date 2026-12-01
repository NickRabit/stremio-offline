# Two-factor sign-in

Status: implemented. Roadmap entry:
[Two-factor sign-in](roadmap.md#two-factor-sign-in). The execution order for an
implementing agent is in [two-factor-agent-task.md](two-factor-agent-task.md).

A sign-in with a password also asks for a six-digit code from an authenticator
app (TOTP, RFC 6238). It is optional for every adult account and can be made
mandatory for administrators. The design goal that outranks every other one:
**a lost phone must never lock the only administrator out for good.**

## What exists today

Read these before changing anything; the design leans on each of them.

| Piece | Where | What matters for 2FA |
| --- | --- | --- |
| Password sign-in | `server/src/routes/auth.ts` `POST /api/auth/login` | Always runs scrypt (decoy hash for unknown names); `LoginThrottle` per address; writes `lastSeenAt`; issues a stateless HMAC session signed with the account's `secret`. |
| Sessions | `server/src/auth.ts` | `createSession` / `readSession`. Rotating `UserRecord.secret` kills every session of one account; `revoked` kills one. |
| Must-change gate | `UserRecord.mustChangePassword`, `roles.ts` | While set, the server allows only the account endpoints. The same mechanism carries the "set up two-factor first" gate below. |
| Own password change | `PATCH /api/auth/password` | Asks for the current password, rotates `secret`, re-issues the caller's cookie. |
| Admin password reset | `PATCH /api/users/:id/password` | Rotates the target's `secret`, sets `mustChangePassword`. |
| Profile switching | `POST /api/profiles/switch` | Enters another account by nothing, PIN or that account's password. An administrator is always PIN or password, never nothing. |
| TV pairing | `server/src/routes/pairing.ts` | The TV gets a session only after an already signed-in browser approves the code. |
| TV password sign-in | `android-tv/.../data/ApiClient.kt` `login()` | Maps 401 `err.badCredentials` to BadCredentials, any other 401 to Generic, 429 to TooMany. |
| Operator recovery | `ADMIN_PASSWORD_RESET` in `server/src/index.ts`, `store.resetPasswordFromEnv`, `envResetPending` | Sets a new password for `ADMIN_USERNAME` once per value (the `envReset` ledger). |
| Desktop local server | `desktop/src/local-backend.ts` | The child inherits the app's environment; there is no `.env` to edit. **Settings → Reset this computer** wipes the whole instance. |
| Settings backup | `server/src/backup.ts` | Carries no accounts at all, so no secret can leak through it. A test must keep it so. |

## Decisions

All settled with the owner on 2026-11-29; the rest follow the roadmap entry.

1. **TOTP only.** SHA-1, 6 digits, 30-second step, 20-byte random secret,
   Base32 without padding. These are the defaults every authenticator app
   understands; anything else (SHA-256, 8 digits) breaks some of them. Passkeys
   and WebAuthn are out of scope.
2. **No new dependency on the server.** TOTP is ~40 lines over `node:crypto`
   (`createHmac("sha1")`), tested against the RFC 6238 vectors. The web needs
   a QR encoder: `uqr` (MIT, no dependencies, renders SVG). The QR is drawn in
   the browser; the server never renders the secret as an image.
3. **The secret is stored as is** in the account record in `state.json`, beside
   the password hash and the session secret, which are just as sensitive.
   Encrypting it with `media-server.key` was considered and rejected: a key lost
   or replaced (it happens on a restored NAS) would lock out every account that
   has the factor, the administrator included, and the key sits in the same data
   folder anyway. The secret never appears in an API answer after setup, in a
   log line, in the settings backup or in a client log.
4. **Recovery codes:** ten, shown once, each used once. Format `XXXXX-XXXXX`
   from the Crockford Base32 alphabet (50 bits each). Stored as SHA-256 hex,
   not scrypt: they are high-entropy random values, not passwords, and ten scrypt
   rounds per attempt would make every recovery sign-in a second-long stall.
   Input ignores case, spaces and dashes, and reads O as 0 and I or L as 1, like
   the pairing code.
5. **A code is accepted once.** The account stores the last accepted time step;
   a code for that step or an earlier one is refused. One step of clock drift is
   tolerated each way.
6. **Required for administrators: an instance setting, off by default.**
   **Settings → Users → Require two-factor sign-in for administrators.** Only an
   administrator who has the factor on may turn it on. An administrator without
   the factor is not locked out by it: after the password they get a session
   that is gated to the account endpoints (exactly like `mustChangePassword`)
   until they finish setup. A newly promoted or newly created administrator goes
   through the same gate.
7. **Children cannot turn it on**, and the requirement never applies to them: a
   child cannot change its own password either, and a lost phone would need an
   administrator every time.
8. **No "trust this device".** The remembered session already lasts 30 days;
   the code is asked at a password sign-in, not on every visit.
9. **Enabling the factor signs the account's other devices out** (secret
   rotation, the caller's cookie re-issued), so a session stolen before the
   factor existed does not outlive it. Turning it off does the same.
10. **Changing the password and turning the factor off ask for the current
    password and a current code** (or a recovery code). Regenerating recovery
    codes asks for a code only. The profile PIN keeps asking for the password.
11. **An administrator can turn another account's factor off** from
    **Settings → Users →** account (confirmed, audited, signs that account out
    everywhere). Not their own through that route: their own goes through
    **Settings → Account** with a code. This is the household route for a child
    of the family who lost their phone.
12. **Profile switching — decided 2026-11-29: the proposal.** The roadmap says PIN switching stays as it
    is. But the switcher can enter an administrator with a PIN or with that
    administrator's password, from any session in the switcher group, so a
    password alone (or a PIN) would open an account whose owner turned the
    factor on. **Proposal:** entering an account that has the factor by its
    *password* also asks for its code; entering it by *PIN* stays as it is,
    because the device already holds a session from the household's switcher
    group and the PIN is a choice the administrator made for that account.
    Alternative A: PIN entry also asks for the code. Alternative B: leave both
    as they are (roadmap text).

    **How the switch asks for the code** (if the proposal or A is accepted):
    `POST /api/profiles/switch` takes an optional `code`. A correct password (or
    PIN, under A) without it is answered **403** `err.secondFactorRequired`,
    not 401: the TV app already in users' hands maps an unknown 401 from this
    route to `SessionExpired` and would drop a session that is still valid,
    while an unknown 403 only shows a generic refusal. The caller's session is
    untouched until a switch succeeds (the revocation happens only then), so
    cancelling the code prompt leaves the device in the original profile. A
    wrong code counts in `profileAttempts` like a wrong PIN or password.

    Independent of that choice, **an account with the factor is never opened
    with nothing.** An adult `user` account may today be set to `unlock: "none"`,
    and anyone in the switcher group could then walk into it past its factor.
    The rule mirrors what promotion to administrator already does in
    `PATCH /api/users/:id`: turning the factor on moves an account set to
    `none` to `password` (in the same `store.update`, with a `permissionsVersion`
    bump); an administrator setting `none` on an account that has the factor is
    refused with `err.unlockNeedsSecret`; `effectiveUnlock` answers `password`
    for `none` when `twoFactor` is present, so an older or hand-edited state
    stays safe. Turning the factor off leaves the method at `password`.
13. **Android TV password sign-in — the TV asks for the code itself.** First
    decided as "no code on the TV, point to **Sign in with phone**", changed
    in review: restricted mode refuses pairing, so a 2FA account could never
    sign a TV in there. After the password the TV shows a code step (six digits
    or a recovery code, `POST /api/auth/login/code`), with **Sign in with phone**
    still beside it.
14. **The TV pairing, the calendar feed token, device transfers and every
    session already issued stay as they are.**

## Sign-in flow

```
POST /api/auth/login {username, password, remember}
  wrong password            -> 401 err.badCredentials            (unchanged)
  right, no factor          -> 200 + session cookie              (unchanged)
  right, factor on          -> 401 err.secondFactorRequired, {challenge}
POST /api/auth/login/code {challenge, code | recoveryCode}
  right                     -> 200 + session cookie, same body as /login
  wrong                     -> 401 err.badCode
  challenge expired/used up -> 401 err.challengeExpired (client goes back to the password)
```

- **Why 401 and not 200:** the TV app shipped today reads any 200 from `/login`
  as a successful sign-in and would end up with no session. A 401 with an unknown
  key falls into its generic error, which is safe.
- **The challenge** is a token signed with a key held in memory only (a restart
  sends the user back to the password, which is fine). It carries the account id,
  the `remember` flag, an expiry of five minutes and a fingerprint of the account's
  current `secret`, so a password change or "sign out everywhere" in the meantime
  voids it. Five wrong codes void the challenge; the count lives in memory.
- **Throttling:** a wrong code counts against the same `LoginThrottle` entry as a
  wrong password (per address). The code step runs no scrypt, so its timing
  reveals nothing new; the password step keeps the decoy hash.
- **Recovery code used:** the session is issued, the code is removed, and the
  answer carries `recoveryCodesLeft`; the web warns when it is 3 or fewer. The log
  says that a recovery code was used and how many are left.
- `lastSeenAt` and `lastStep` are written in the one `store.update` the sign-in
  already makes. A wrong code writes nothing ([NAS disk writes](users.md)).
- **The second step has no session yet.** `/auth/login/code` goes into
  `OPEN_PATHS` in `server/src/index.ts` next to `/auth/login` (that set is
  checked before any role, so an entry in `USER_ALLOWED` alone would answer the
  right code with `401 err.notSignedIn`). It is a sign-in, not a configuration
  change, so restricted mode allows it exactly as it allows `/auth/login`.

## Endpoints

A wrong code on a signed-in route (password change, turning the factor off,
enabling it, new recovery codes) answers **400** `err.badCode`, like a wrong
current password: the web treats any 401 as a lost session. Only the sign-in
step and the profile switch answer 401.

All under `/api/auth/`. Everything except `login/code` needs a session, sits on
`USER_ALLOWED` in `roles.ts` and is also allowed while the account is gated by
`mustChangePassword` or the two-factor setup gate. `login/code` is open (see the
sign-in flow).

Restricted mode:

| Endpoint | Restricted mode |
| --- | --- |
| `login/code` | Allowed: it is the sign-in. |
| `GET two-factor` | Allowed. |
| `two-factor/setup`, `two-factor/enable` | Allowed **only while the account is on the setup gate** (the instance requires the factor and the account has none). The enrolment adds protection and is the only way past the gate; refusing it would leave a required administrator, recovered through `ADMIN_PASSWORD_RESET`, stuck on a wizard that can never finish. Refused otherwise. |
| `two-factor/recovery-codes`, `DELETE two-factor`, the requirement switch, `DELETE /api/users/:id/two-factor` | Refused, like the password change. |

Restricted mode is an allow-list (`ALLOWED_MUTATIONS` in `restricted.ts`):
`setup` and `enable` go on it, and their handlers refuse with `err.restricted`
unless the account is on the setup gate. `login/code` needs no entry, because
open paths are skipped before the list.

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET two-factor` | | `{enabled, required}`, plus `enabledAt` and `recoveryCodesLeft` when enabled |
| `POST two-factor/setup` | `{currentPassword}` | `{secret, otpauthUri}`. The pending secret lives in memory for ten minutes; nothing is stored yet. Refused for a child and when already enabled. |
| `POST two-factor/enable` | `{code}` | `{recoveryCodes}` (the only time they leave the server). Stores the secret, rotates the session secret, re-issues the cookie. |
| `POST two-factor/recovery-codes` | `{code}` | `{recoveryCodes}`: a fresh set; the old one stops working. |
| `DELETE two-factor` | `{currentPassword, code \| recoveryCode}` | 204. Refused with `err.twoFactorRequired` for an administrator while the instance requires it. Rotates the session secret. |
| `PATCH password` (existing) | adds `code \| recoveryCode` | Required when the factor is on. |
| `POST login/code` | see above | |

Administrator routes:

| Method and path | Answer |
| --- | --- |
| `DELETE /api/users/:id/two-factor` | 200 with the updated account as `GET /api/users` shows it; refused for the caller's own id. Audited as "Two-factor turned off by an administrator"; stops the target's sessions. |
| `GET /api/users/two-factor-requirement` | `{required}` |
| `PUT /api/users/two-factor-requirement` `{required}` | Stores the instance setting `requireAdminTwoFactor`. Turning it on is refused with `err.twoFactorSelfFirst` unless the actor has the factor on. A dedicated route rather than a field of the big settings `PATCH`, and not part of the settings backup: restoring a backup must not change who can sign in. |

`otpauthUri` is `otpauth://totp/Stremio%20Offline:<username>?secret=…&issuer=Stremio%20Offline`
(algorithm, digits and period left at their defaults).

## Data model

Several authenticator apps replaced the single `secret`/`lastStep` below with a
list of apps; see [two-factor-apps-spec.md](two-factor-apps-spec.md). The shape
below is still read from an older state file and normalized on load.

```ts
// UserRecord
twoFactor?: {
  secret: string;          // Base32
  enabledAt: string;       // ISO
  lastStep: number;        // last accepted TOTP counter
  recovery: string[];      // SHA-256 hex of the unused recovery codes
};

// InstanceSettings
requireAdminTwoFactor?: boolean;
```

- `PublicUser` gains `twoFactor: boolean`; `GET /api/auth/me` gains
  `twoFactor: boolean` and `twoFactorSetupRequired: boolean`. The answers of
  `POST /auth/login` and `/auth/login/code` carry `twoFactorSetupRequired` too,
  beside `mustChangePassword`.
- The setup gate refuses every other route with 403 `err.twoFactorSetupRequired`
  (as the password gate answers `err.mustChangePassword`). That includes
  `POST /auth/pair/approve`: a gated account may not sign a TV in.
- `publicUser` must never copy the `twoFactor` object; a test asserts the
  serialised user has no `secret` or `recovery` in it.
- No schema version bump: the field is optional and an older image ignores it.
  Rolling the image back simply drops the second factor until the newer image
  returns; note that in [troubleshooting.md](troubleshooting.md).

## Recovery

In order of preference:

1. **A recovery code** at the sign-in.
2. **Another administrator** turns the factor off in **Settings → Users**.
3. **`ADMIN_PASSWORD_RESET`** (Docker, NAS). The boot that applies it to
   `ADMIN_USERNAME` also removes that account's `twoFactor` and logs
   "Two-factor sign-in was turned off from the environment" with the username.
   The existing `envReset` ledger already makes it once-only per value; the
   factor removal rides on the same decision, so it is never repeated by a
   variable left behind. If the instance requires the factor for
   administrators, the recovered administrator lands on the setup gate, not on a
   lockout, and can finish the enrolment even in restricted mode (see
   Endpoints).

   A successful operator reset also clears `mustChangePassword`. The operator
   chose the new password on purpose, and keeping the flag would block an
   administrator in restricted mode, where the password change is refused: they
   could finish the factor enrolment and still never get past the gate.

   `resetPasswordFromEnv` today answers `undefined` both for an unknown account
   and for a value it has already applied. It changes to a result that tells the
   three apart: `{ outcome: "reset", user }`, `{ outcome: "unknown-account" }`,
   `{ outcome: "already-applied", user }`. Boot logs each: the reset as now, an
   unknown account as a warning naming the configured username, an
   already-applied value at INFO with "set a different value to reset again", so
   an operator who reuses the value after turning the factor back on is told why
   nothing happened instead of meeting silence.
4. **Desktop: Recover an account…** in the app menu (and the tray menu). Shown
   only while the app runs its own local server, never for a remote one. A
   small window (built like the settings window, strings in the desktop
   catalogue) asks for the account name and a new password twice. The app
   restarts its local server once with `ADMIN_USERNAME`,
   `ADMIN_PASSWORD_RESET` and `DESKTOP_ACCOUNT_RECOVERY=1` set for that start
   only, never written to disk. The extra variable is honoured only together
   with `DESKTOP_LOCAL_BACKEND=1` and means the request was made by hand just
   now: the server applies the reset even when the ledger says this value was
   applied before (a user who lost the phone twice and typed the same password
   both times must still get the factor removed), and **leaves the `envReset`
   ledger untouched**. The ledger belongs to the environment variable: if a
   manual recovery overwrote it while an older `ADMIN_PASSWORD_RESET` is still
   in the app's environment, the next ordinary start would read that old value
   as new and reset the password back and turn the factor off again. The server reports one of three outcomes over the existing
   child-to-parent progress messages: `recovered` (username), `unknown-account`,
   or `recovery-failed` (anything else, with the error in the log). The window
   says which and, for an unknown account, keeps the form open. Whoever can
   start the app as that system user can already read its data folder, so this
   hands out nothing new.

## Interface

Follow [ui-conventions.md](ui-conventions.md) for every dialog; strings in
`en.ts`, `cs.ts` and the other eight web catalogues, desktop strings in
`desktop/src/i18n.ts`, TV strings through `strings.keys`.

**Web sign-in** (`web/src/Login.tsx`): after `err.secondFactorRequired`, the same
card shows a code field (`inputmode="numeric"`, `autocomplete="one-time-code"`,
submits by itself at six digits), **Use a recovery code** switching it to a text
field, and **Back** to the password. Expired challenge → back to the password
with a short message.

**Settings → Account → Two-factor sign-in** (`AccountSettings`):

- Off: one line of explanation and **Turn on**. The dialog: current password →
  QR code with the key written out beneath it (copyable, grouped by four) →
  first code → the ten recovery codes with **Copy** and **Download .txt**, and a
  confirmation checkbox "I have saved them" before **Done** closes it.
- On: "On since …", recovery codes left, **New recovery codes**, **Turn off**
  (hidden, with a line saying why, while it is required for an administrator).
- Hidden for a child account.

**Setup gate:** while `twoFactorSetupRequired` is true the app shows only the
setup dialog (not dismissible) and **Sign out**, the way `mustChangePassword`
shows only the password form. When both are set, the password form comes first.

**Password forms:** both the forced change (`ForcedPasswordChange` in
`Login.tsx`, shown after an administrator reset an account that keeps its
factor) and the change in **Settings → Account** show a code field (with
**Use a recovery code**) whenever the account has the factor, and send it as
`code` or `recoveryCode`. Without it the server refuses the change and a user
with an administrator-set password would never get past the form.

**Settings → Users:** the requirement switch at the top of the section with its
hint; a "2FA" mark on each account that has the factor; in the account dialog,
**Turn off two-factor sign-in** with a confirmation naming the account.

**Profile switcher on the web** (if decision 12 is accepted): after 403
`err.secondFactorRequired` the same dialog asks for the code and resends the
switch with it; **Cancel** keeps the current profile.

**Android TV** (decision 13):

- **Password sign-in:** 401 `err.secondFactorRequired` with a challenge opens a
  code step on the TV (one field for six digits or a recovery code, **Back**,
  **Sign in with phone**); `err.badCode` keeps the step, `err.challengeExpired`
  returns to the password.
- **Setup gate:** handled like `mustChangePassword` in `SignInViewModel`. After
  a password sign-in whose answer says `twoFactorSetupRequired`, and also when
  a stored session is restored and `/auth/me` says it, the TV signs that session
  out and shows "Finish setting up two-factor sign-in in the web interface,
  then sign in again". (A pairing approval from a gated account is refused in
  the browser that tries to approve it; the TV never receives that answer.)
- **Profile switch:** a new `SwitchOutcome.SecondFactor` from 403
  `err.secondFactorRequired`. The TV does not ask for a code (decision 13); it
  says the profile uses two-factor sign-in and can be entered with
  **Sign in with phone**, and stays in the original profile with focus back on
  the switcher. (If the alternative of decision 13 is chosen, the same outcome
  opens the code pad instead, with **Back** returning to the original profile.)

**Desktop:** the menu item and window from Recovery route 4.

## Logging and audit

Logged, never with the secret, a code or a recovery code: factor turned on, off
(by whom), recovery codes regenerated, recovery code used (left count), failed
code (username, address), challenge voided after five failures, the
requirement switched on or off (actor), removal from the environment or the
desktop recovery. The activity history gets the administrator actions.

## Tests

Tests that fail before the change, at each layer
([testing.md](testing.md)):

- **Unit:** TOTP against the RFC 6238 SHA-1 vectors; drift ±1 step accepted,
  ±2 refused; replay of the same step refused; recovery code normalisation
  (case, dashes, O/0, I/L/1); challenge expiry, tampering, secret rotation
  voiding it, five-failure cut-off.
- **Integration, no cookie:** password then `login/code` with no session cookie
  ends signed in, both normally and with `RESTRICTED_MODE=1`. `OPEN_PATHS` moves
  from `index.ts` to an export of `roles.ts`, and the test mounts the auth routes
  behind the same gate chain `index.ts` uses (session check, role gate, password
  gate, two-factor gate, restricted gate) with that exported set, so the open
  path is exercised rather than assumed.
- **Lockout path:** the only administrator, starting with
  `mustChangePassword: true`, factor required, recovered through
  `ADMIN_PASSWORD_RESET`, in restricted mode: signs in, is gated, finishes
  setup and enable, and then reaches an ordinary endpoint.
- **Desktop recovery and the ledger:** with an old `ADMIN_PASSWORD_RESET` value
  already applied and still in the environment, a manual recovery with a new
  password, then an ordinary restart: the new password still works, the factor
  is not removed a second time and the ledger still holds the old value.
- **Unlock none:** turning the factor on for an account set to `none` moves it
  to `password`; setting `none` on an account with the factor is refused; a
  state with both is switched into only with the password (and the code, if
  decision 12).
- **Account settings:** `GET two-factor` returns `enabledAt` when enabled and
  the web shows it after the dialog is reopened.
- **Reset to changed password, web:** an administrator resets the password of an
  account with the factor; that account signs in with the password and a code,
  lands on the forced change, fills in the code there, and reaches the app. The
  same for the change in **Settings → Account**. Vitest for both forms and the
  route test that the change without a code is refused.
- **Profile switch:** password without code → 403 `err.secondFactorRequired`
  and the caller's session still works; with the code → switched; wrong code
  counted.
- **Routes:** login without factor unchanged; with factor no cookie until the
  code; wrong code counts in the throttle and writes no state; recovery code
  used once; password change and turning off without a code refused; the
  requirement refused for an actor without the factor; gated administrator
  reaches only the allowed endpoints (every other route 403, checked against the
  `roles.ts` table); turning off refused while required; child refused at
  setup; admin turning off another's factor stops their sessions; restricted
  mode refuses the voluntary writes; `ADMIN_PASSWORD_RESET` clears the factor
  once and not on the next boot with the same value, and the three reset
  outcomes are logged apart; `DESKTOP_ACCOUNT_RECOVERY` applies a reused value
  and is ignored without `DESKTOP_LOCAL_BACKEND`; serialised users and `/auth/me` carry no
  secret; the settings backup carries no `twoFactor`; profile switch by password
  into an account with the factor asks for the code (if decision 12).
- **Web (Vitest):** the sign-in code step, recovery code path, expired
  challenge; the setup dialog cannot finish without the confirmation; the gate
  shows nothing else.
- **Playwright (one scenario, desktop and phone projects):** turn on with a code
  computed from the displayed key, sign out, sign in with a code, sign in with a
  recovery code, turn off.
- **Android TV:** D-pad tests that fail first: password sign-in of an account
  with the factor lands with focus on **Sign in with phone**; a gated
  administrator, by password and by a restored session, ends on the sign-in
  screen with the setup message and no stored session; a switch into a profile
  with the factor shows the message and the original profile keeps working
  (its next request succeeds). `ApiClient` unit tests for the 401 and 403
  mappings. `lintDebug`.
- **Desktop:** the recovery window is offered only for the local server; the
  restart passes the two variables for one start and drops them after.

## Documentation to update

- [users.md](users.md): a *Two-factor sign-in* section under *Passwords and
  sessions*; *Recovering a lockout* lists the four routes.
- [configuration.md](configuration.md#account-fallback): `ADMIN_PASSWORD_RESET`
  also turns the factor off.
- [troubleshooting.md](troubleshooting.md): rolling the image back drops the
  factor; clock drift on the phone or the NAS (codes need both clocks within a
  minute).
- [roadmap.md](roadmap.md): the entry moves to delivered.

## Out of scope

Passkeys, SMS or e-mail codes, a second factor for profile PINs, per-device
trust, and enforcing the factor on ordinary accounts.
