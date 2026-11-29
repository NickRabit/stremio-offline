# Agent task: two-factor sign-in

Read `AGENTS.md`, [the specification](two-factor-spec.md), [users.md](users.md)
and [ui-conventions.md](ui-conventions.md) before editing. The specification is
the design contract; this file is its execution order. The roadmap asks for the
strongest model for design and review here.

## Do not

- Do not start before the owner has settled the two **open** decisions in the
  specification (profile switching, Android TV sign-in).
- Do not push before the last slice is done: one local branch
  (`feat/two-factor-sign-in`), one pull request at the end, to save CI minutes.
- Do not add a server dependency for TOTP.
- Do not log, return or store anywhere else the secret, a code or a recovery
  code.
- Do not let any path leave the only administrator with no way back in; every
  refusal that could do that needs a test proving the recovery route still works.
- Do not hide a button and call it enforcement: every refusal is on the server,
  with a test that calls the route directly.
- Do not run Docker, docker compose or an Android emulator from a worker
  session.

## Execute in this order

Each slice is one or more commits on the same branch.

1. **Server core.** `server/src/totp.ts` (generate, verify with drift and the
   step ledger, Base32, recovery code generation and normalisation); the
   `twoFactor` field and `requireAdminTwoFactor`; `publicUser` and `/auth/me`
   fields; the challenge; `POST /auth/login` and `/auth/login/code` (the latter
   in `OPEN_PATHS`, allowed in restricted mode); the
   two-factor endpoints; the code on `PATCH /auth/password`; the setup gate next
   to `mustChangePassword` in `roles.ts`; `USER_ALLOWED` entries (a missing one
   means 403 for every non-administrator); restricted mode; logging. Every server test in the
   specification's list except the profile switch and environment reset.
2. **Recovery on the server.** `DELETE /api/users/:id/two-factor` with audit;
   `resetPasswordFromEnv` clearing the factor once and returning its three
   outcomes; `DESKTOP_ACCOUNT_RECOVERY` leaving the ledger alone; the operator reset
   clearing `mustChangePassword`; mandatory enrolment on `ALLOWED_MUTATIONS`,
   with the lockout-path test; no `unlock: "none"` on an account with the
   factor; the `recovered` /
   `recovery-failed` progress message for the desktop; the profile switch rule
   from decision 12. Their tests.
3. **Web.** Sign-in code step, the code field in both password forms, **Settings → Account** section and dialogs, the
   setup gate, **Settings → Users** switch, mark and action, profile switcher
   code step (if decision 12). The QR package at its registry version. Strings
   in all ten catalogues, written before any parallel worker starts. Vitest.
4. **Android TV.** Decision 13 as settled: sign-in failure, the setup gate
   on sign-in and on a restored session, the pairing refusal, the switch
   outcome. D-pad test that fails first,
   `strings.keys`, `lintDebug`.
5. **Desktop.** **Recover an account…** menu and tray item, its window, the
   one-time restart with the two variables, the outcome message. Desktop i18n.
   Tests.
6. **Finish.** Documentation from the specification's list; the Playwright
   scenario on desktop and phone projects; patch version bump read from
   current `main` right before it (`npm version … --workspaces
   --include-workspace-root`, `node scripts/check-versions.mjs`); local Docker
   verification on a container of your own (not the shared 8090); emulator
   walkthrough on the TV images from [android-tv-development.md](android-tv-development.md);
   screenshots once, at the end. Then rebase on `main`, push, open the one pull
   request, and ask for a review by another agent in a fresh context.
