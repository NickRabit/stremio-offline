# Two-factor sign-in with several authenticator apps

Status: implemented. Builds on [two-factor-spec.md](two-factor-spec.md), which
stays the contract for everything this document does not change.

## Goal

An account with two-factor sign-in can have more than one authenticator app:
a phone and a tablet, or a phone and a password manager. Each app has its own
secret and its own name. Any enrolled app can supply the sign-in code. One app can be
removed (a lost phone) without touching the others or the recovery codes.

Today the account holds exactly one TOTP secret. The secret is shown once, when
two-factor sign-in is turned on, and never again. The only way to add a second
app later is to turn two-factor sign-in off and on, which issues a new secret
and new recovery codes.

## What exists today

Read these before changing anything.

| Piece | Where | What matters here |
| --- | --- | --- |
| Record | `server/src/users.ts` `TwoFactorRecord` | `{ secret, enabledAt, lastStep, recovery }` on `UserRecord.twoFactor`. |
| TOTP | `server/src/totp.ts` | `verifyTotp(secret, code, lastStep, now)` returns the matched step or `undefined`; `matchRecoveryCode(hashes, code)` returns an index or -1. |
| Factor check | `server/src/routes/auth.ts` `checkSecondFactor` | Checks before the store write. Every caller then re-checks and spends the factor inside `ctx.store.update` against the live record. |
| Callers | `routes/auth.ts`: `POST /api/auth/login/code`, `PATCH /api/auth/password`, `DELETE /api/auth/two-factor`, `POST /api/auth/two-factor/recovery-codes`; `routes/profiles.ts` `POST /api/profiles/switch`; `routes/desktop-recovery-key.ts` `POST /api/auth/desktop-recovery-key` | The last two carry their own copy of the check and spend logic. |
| Turning on | `POST /api/auth/two-factor/setup`, `POST /api/auth/two-factor/enable` | `pendingSetups` holds one secret per account for ten minutes. Enable rotates the account `secret` and re-issues the caller's cookie. |
| Status | `GET /api/auth/two-factor` | `{ enabled, required, enabledAt?, recoveryCodesLeft? }`. Web type `TwoFactorStatus` in `web/src/types.ts`. |
| Turning off / reset | `DELETE /api/auth/two-factor`, `DELETE /api/users/:id/two-factor`, `Store.resetPasswordFromEnv` | Each removes the whole `twoFactor` field. |
| Throttle | `accountFailures` in `registerAuthRoutes` | Signed-in checks reserve on `account:<userId>`; a wrong code keeps the reservation, a success releases only its own. |
| Web | `web/src/TwoFactorSetup.tsx`, `web/src/TwoFactorCodeField.tsx`, `AccountSettings` in `web/src/Login.tsx` | Setup, disable and new-codes dialogs; the Settings → Account section. |
| Android TV | `ApiClient.loginCode`, `SignInViewModel` | Only enters a code. Nothing in this change reaches it. |

## Decisions

1. **One record, a list of apps.** Recovery codes, `enabledAt` and the "on"
   state stay per account. The secret and the replay guard move to each app.

   ```ts
   export interface TwoFactorApp {
     id: string;          // "tfa_" + 8 lowercase hex, unique within the account
     name: string;        // trimmed, at most 40 characters, no control characters;
                          // empty only for a migrated app or one turned on without a name
     secret: string;      // base32, as today
     addedAt: string;     // ISO
     lastStep: number;    // replay guard for this app's secret
     lastUsedAt?: string; // ISO; set when a code from this app is spent
   }

   export interface TwoFactorRecord {
     enabledAt: string;
     apps: TwoFactorApp[]; // never empty while the record exists
     recovery: string[];
   }
   ```

2. **The old shape is read, never written.** A stored `{ secret, lastStep }`
   record is normalized in memory when the state is loaded: one app named
   `""` with the reserved account-local ID `tfa_00000000` and
   `addedAt = enabledAt`. Preserve the secret, replay step and recovery hashes.
   New app IDs exclude the reserved value and all IDs in use on the account. Migration alone
   triggers no write. The new shape reaches the disk with the next ordinary
   write of the state. The web shows an empty name as `twoFactor.appUnnamed`.

3. **At most five apps.** Each app adds three accepted codes per check (the
   ±1 step window). Five apps keep a blind guess at 15 in a million per
   attempt, under the throttle that already exists. A sixth is refused with
   `err.twoFactorAppLimit` (409).

4. **A TOTP code must identify one app and one step.** Compare the digits
   against every app at every step in the ±1 window, including steps already
   spent. Accept exactly one match whose step exceeds that app's `lastStep`.
   An ambiguous code returns the existing bad-code response and spends nothing;
   the user can enter the next code. At commit, repeat this check against the
   live list and current window, require the same app and step, then update
   only its `lastStep` and `lastUsedAt`.

5. **Adding an app needs the password and a factor already on the account.**
   Either a code from any existing app or a recovery code, which is spent. A
   session plus the password must not be enough to plant an attacker's own
   app. A recovery code is accepted so that someone whose only phone broke
   can add a new one without turning two-factor sign-in off.

6. **Adding an app changes nothing else.** It does not rotate the account
   `secret`, sign out any device or issue new recovery codes.

7. **Removing an app needs the password and a factor**, from any app,
   including the one being removed, or a recovery code. The last app cannot
   be removed (`err.twoFactorLastApp`, 409): the way to that state is
   **Turn off**, which keeps its own rules, including the administrator
   requirement. Removing an app does not sign devices out. The dialog says
   that **Sign out everywhere** is the next step when the phone was lost.

8. **One shared factor check.** `checkSecondFactor` and the copies in
   `profiles.ts` and `desktop-recovery-key.ts` are replaced by two helpers in
   a new `server/src/two-factor.ts`:

   ```ts
   export type FactorMatch =
     | { kind: "app"; appId: string; step: number }
     | { kind: "recovery"; index: number };

   /** Before the store write: which factor the body proves, or undefined. */
   export function matchFactor(record: TwoFactorRecord, body: SecondFactorBody): FactorMatch | undefined;

   /** Inside the store write, against the live record: the record with the
    *  factor spent, or an `err.badCode` AppError if another request spent it
    *  first, the app was removed, or its secret changed. */
   export function spendFactor(
     live: TwoFactorRecord, match: FactorMatch, body: SecondFactorBody, now: string,
   ): TwoFactorRecord;
   ```

   Every caller listed above uses both helpers, so the sweep is exhaustive.
   The review proves it by listing every `verifyTotp` and `matchRecoveryCode`
   call left in `server/src/routes` (there must be none) and every route that
   reads `twoFactor`. Status codes and error keys of the existing routes do
   not change. Login answers a spent code with 401 and the signed-in routes
   with 400, as today.

9. **Turning on stays as it is**, with an optional `name` on
   `POST /api/auth/two-factor/enable`. The record is created with that single
   app. An omitted name is stored as `""`.

## Endpoints

All responses use `private, no-store`. The existing status GET keeps its
access rules, including access during mandatory first setup. It retains the
existing fields and adds an `apps` array. Only the three new mutations need
entries in `USER_ALLOWED` and corresponding role tests. They require a
signed-in adult with 2FA enabled, outside restricted mode. Recheck eligibility
in the live write. Keep these mutations out of `TWO_FACTOR_SETUP_ALLOWED`
and `ALLOWED_MUTATIONS`. Reserve password and code checks on `accountFailures`
as for `DELETE /api/auth/two-factor`.

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/auth/two-factor` | – | Returns public app metadata `[{ id, name, addedAt, lastUsedAt? }]` in `apps`. When disabled, returns 200 with `enabled: false`, the existing `required` value and `apps: []`. |
| `POST /api/auth/two-factor/apps/setup` | `{ currentPassword, code }` or `{ currentPassword, recoveryCode }` | Checks the password. In the live write, check the five-app limit before spending the existing factor. On success, replace the account's pending add and return `{ setupId, secret, otpauthUri }`. The URI uses the account name. At capacity return 409 `err.twoFactorAppLimit` with the factor and pending add untouched. |
| `POST /api/auth/two-factor/apps` | `{ setupId, code, name }` | Confirm the identified add using the pending app's code. Append one app with `lastStep` set to the matched step and return the status view. A wrong code returns 400 `err.badCode` and leaves the current setup available. |
| `DELETE /api/auth/two-factor/apps/:id` | `{ currentPassword, code }` or `{ currentPassword, recoveryCode }` | Verifies and spends the factor, then removes the app in the same write. 404 `err.twoFactorAppMissing` for an unknown id, 409 `err.twoFactorLastApp` for the last one. Answers the status view. |

Each successful add setup gets a fresh opaque `setupId`. Its in-memory entry
binds the ID, pending secret, account ID, account signing secret and ten-minute
expiry. Keep it separate from first enrollment. Serialize setup replacement
and confirmation per account through completion of the store write. Publish
the replacement only after the factor spend commits.

Inside the serialized confirmation write, require the caller's current pending
ID, a live expiry, unchanged account signing secret, eligibility and room under
the cap before verifying the new code. A missing, replaced, expired or already
confirmed ID returns 410 `err.twoFactorSetupExpired` and leaves any newer
entry intact. Consume the exact entry after the append commits and before
releasing serialization. A failed persistence attempt leaves the setup
retryable until expiry.

Names: trimmed. An empty name or one over 40 characters is 400
`err.invalidRequest`, as are control characters. Two apps may share a name.

## Interface (web)

Follow [ui-conventions.md](ui-conventions.md) for every dialog.

- **Settings → Account → Two-factor sign-in**, when on, lists the apps: the
  name (or `twoFactor.appUnnamed`), when it was added and when it was last
  used (`twoFactor.appNeverUsed` when never). Each row has **Remove**,
  disabled with a hint on the only remaining app. Below the list:
  **Add another app**, hidden at five.
- **Add another app** dialog:
  1. Password and code: the existing `TwoFactorCodeField` with its switch to a
     recovery code. Before submission, explain that a successful first step
     spends the recovery code even if the user later cancels.
  2. QR code and the text key, as in `TwoFactorSetup`, plus a name field
     prefilled with `twoFactor.appDefaultName` ({n} = the next number).
  3. Submit the new app’s code, name and the `setupId` returned with its QR. Success closes the dialog, shows
     `twoFactor.appAdded` and reloads the status.

  The dialog cannot close while a request runs. Closing after step one leaves the app
  unenrolled. The pending secret expires and the factor spend stands.
- **Remove** dialog: password and code, a sentence naming the app, and the
  hint about **Sign out everywhere**. Success shows `twoFactor.appRemoved`.
- The first setup (`TwoFactorSetup`) gains the same name field on its QR
  step and sends it with `enable`.
- `TwoFactorStatus` in `web/src/types.ts` gains `apps`; `api.ts` gains
  `twoFactorAppSetup`, `addTwoFactorApp`, `removeTwoFactorApp`.

New catalogue keys, in **all ten** web catalogues (`web/src/i18n/*.ts`):
`twoFactor.apps`, `twoFactor.appUnnamed`, `twoFactor.appDefaultName`,
`twoFactor.appAdded`, `twoFactor.appRemoved`, `twoFactor.appAddedOn`,
`twoFactor.appLastUsed`, `twoFactor.appNeverUsed`, `twoFactor.addApp`,
`twoFactor.addAppTitle`, `twoFactor.addAppHint`, `twoFactor.appName`,
`twoFactor.removeApp`, `twoFactor.removeAppTitle`, `twoFactor.removeAppHint`,
`twoFactor.appRecoverySpendHint`, `twoFactor.removeOnlyApp`, `err.twoFactorAppLimit`, `err.twoFactorLastApp`,
`err.twoFactorAppMissing`. None of them is in `android-tv/strings.keys`.

## What does not change

- Sign-in on the web and the TV: one code field, any app's code works.
- Recovery codes: one set per account; **New recovery codes** as today.
- **Turn off** and the administrator's **Turn off two-factor sign-in** remove
  the whole record, every app with it. So do `ADMIN_PASSWORD_RESET` and the
  desktop recovery.
- The settings backup carries no accounts, so no secret. A test keeps it so.
- `/api/auth/me` and the login answers: `twoFactor` stays a boolean.

## Logging

`INFO "Two-factor app added"` and `INFO "Two-factor app removed"` with
`username` and the app `id`, never the name (it is the person's own text) and
never the secret. A refused add or remove is logged like a failed code today.

## Tests

The change is done when these pass, each written to fail before the change
where that is possible.

Server (`node:test`):
- Use fixed steps and a deterministic collision fixture. Two matching apps
  must reject the same digits on both submissions, including when one of the
  matching steps has already been spent. Neither replay guard changes. A
  subsequent unique code advances only its app. Repeat the collision check
  when the live app list changes between match and spend.
- `spendFactor` refuses a spent step, removed app, changed secret or spent
  recovery code.
- Load the same legacy state twice without an intervening write. Both loads
  expose the same reserved ID and preserve the secret, step and recovery
  hashes. After an ordinary write and reload the ID still matches.
- Confirm the same setup concurrently: exactly one append succeeds, the
  other returns 410. Replace an open setup and submit its old ID: the old
  confirmation returns 410 and the replacement is still confirmable.
- At capacity, starting setup with the last recovery code returns 409 and
  preserves the code. Confirmation also checks the live cap. Below capacity,
  cancelling after successful setup leaves the recovery code spent.
- Status GET without 2FA returns 200 and an empty array both for an optional
  enrollment and for an administrator on the mandatory setup gate. Verify
  the previous access rules in restricted mode as well.
- Routes: add → second app's code signs in through `/login/code`; a code
  replayed on the same app is refused; the first app's codes keep working;
  remove the first → its code is refused and the second's still works; the
  last app cannot be removed; the sixth add is refused; an unfinished first
  setup and an add do not overwrite each other's pending secret; an add with
  only session and password (no factor) is refused; a recovery code used to
  add an app is spent.
- Every new route: child refused, restricted mode refused, no 2FA refused,
  wrong password and wrong code count on `accountFailures` and pause after
  six.
- `roles.test.ts` lists the new routes; `profiles` and `desktop-recovery-key`
  tests pass unchanged against the shared helpers.

Web (Vitest): the list, the add dialog's three steps, the remove dialog,
**Remove** disabled on the last app, **Add** hidden at five, busy dialogs
cannot close. Verify the recovery-code warning appears before the first submission.

End to end (Playwright, its own account): turn on with app A, add app B,
sign in with B's code, remove A, A's code is refused, B's works. Then the
layouts of the list and both dialogs on desktop and mobile, once the
functional tests pass.

## Documentation to update

- `docs/users.md`, two-factor section: several apps, adding, removing, the
  limit of five, and "lost phone: remove its app, then sign out everywhere".
- `docs/two-factor-spec.md`: the data model section points here.
- `docs/roadmap.md`: the row for this feature.

## Out of scope

- Renaming an app (remove and add again).
- Showing an existing app's secret again.
- Passkeys, push approval, SMS.
- An administrator view of another account's apps.
- Any change to the Android TV client.

## Open questions for the owner

None blocking. The defaults above (limit five, a recovery code may add an app,
removal leaves sessions alone) can be changed before implementation without
touching the rest of the design.
