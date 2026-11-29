# Reload the web app after a server update

Raised by the owner on 2026-11-29. Status: specified, not implemented.

## Problem

A browser tab, the iPhone home-screen app or the desktop app's remote window
keeps running the JavaScript it loaded, however long it stays open. After the
server is updated:

- the tab keeps the old interface until someone reloads it by hand;
- the old interface talks to the new server, and nothing checks that the two
  match;
- the hashed chunks of the lazily loaded screens (Settings, Statistics, the
  remote library browser; `lazyScreen` in `web/src/App.tsx`) are gone from the
  new image. Opening one of them for the first time ends in
  `LazyScreenBoundary` (`web/src/lazy-screen.tsx`), which says the server is
  unreachable and offers a manual *Retry* that reloads.

`index.html` is already sent with `Cache-Control: no-store`
(`server/src/index.ts`, the `express.static` options), so a reload always gets
the new build. All that is missing is knowing when to reload.

## Goal

Whenever the server answers with a different version than the bundle that is
running, the web app reloads itself **once, at the next safe moment**, and opens
the screen that was asked for. Playback, an open dialog or half-typed text are
never interrupted.

Out of scope: the Android TV app (native, updated through its own channel), and
the desktop app's own renderer pages (settings window, welcome screen), which
ship inside the desktop app and do not talk to `/api` through `request`.

## Design

### Server: a version on every API answer

- Every `/api` response carries `x-app-version: <build.version>` (`build` from
  `server/src/build.ts`). Set it in the existing first `/api` middleware in
  `server/src/index.ts`, the one that sets `x-request-id`, so it is present on
  errors, the 401 for no session, 429s and the open paths too.
- Export the header name from `server/src/build.ts` as
  `APP_VERSION_HEADER = "x-app-version"` and a tiny middleware
  `appVersionHeader(version = build.version)` there, so it can be tested on its
  own; `index.ts` mounts it right after the request-id middleware.
- No other server change. `/api/status` keeps returning the build as it does.

### Web: the version of the running bundle

- `web/vite.config.ts` defines `__APP_VERSION__` as the `version` from
  `web/package.json` (read with `readFileSync` + `JSON.parse` at config time).
  Every workspace has the same version (`scripts/check-versions.mjs`), so this
  equals the server's `build.version` for the same release.
- `web/vite.desktop.config.ts` defines the same constant, so code shared with
  the desktop renderer compiles.
- Declare `declare const __APP_VERSION__: string;` in `web/src/vite-env.d.ts`,
  and give `vitest` a value through the same `define`.

### Web: a new module `web/src/app-update.ts`

All of the logic lives here, so it can be unit-tested without React:

```ts
/** Called by `performRequest` for every answer, success or error. */
export function noteServerVersion(header: string | null): void;
/** True once a server answered with a version other than __APP_VERSION__. */
export function updatePending(): boolean;
/** Asks the server once (`GET /api/status`, which carries the header) whether it runs another
 *  version; resolves to `updatePending()` afterwards. Never throws: an unreachable server is
 *  "no update known". */
export function checkServerVersion(): Promise<boolean>;
/** Reloads now if an update is pending and the guard allows it; returns whether it did.
 *  `resume` is what to reopen after the reload. Callers decide whether the moment is safe. */
export function reloadForUpdate(resume?: { view: string; account: string }): boolean;
/** After start: the resume entry a reload left (read once and cleared), with the version the
 *  reload expected to land on. */
export function takeUpdateResume(): { view?: string; account?: string; expected?: string };
```

Rules:

- An absent or empty header changes nothing (an older server, a proxy that
  drops headers). A value equal to `__APP_VERSION__` clears nothing either;
  once pending, it stays pending until the reload.
- In development (`import.meta.env.DEV`) it never reloads: the Vite dev server
  and a separately started API server may differ on purpose.
- **Loop guard:** before reloading, write `{ version: <server version>, at }` to
  `sessionStorage` under `app-update-reload`. If that entry already names the
  same server version and is less than 5 minutes old, do not reload again (the
  new page is still the old build: a cache or proxy in between). Log it once
  through `report` from `web/src/diagnostics.ts` as WARN *Update reload skipped: still on the old
  build*, with both versions.
- `sessionStorage` may throw (private mode): then skip the guard write and do
  not reload at all. A loop is worse than a stale tab.
- `reloadForUpdate(resume)` writes `{ view, account, expected: <server version> }`
  to `sessionStorage` under `app-update-resume`, then calls
  `window.location.reload()`. Tests replace the reload through an exported
  setter such as `setReloadForTests(fn)`; follow the `reload` prop pattern
  `LazyScreenBoundary` and `view-boundary.tsx` already use.

### Web: where the safe moments are

Only a user-initiated change to a different top-level view can trigger an
automatic reload. Keep startup navigation and same-view clicks on their
existing paths. A click on the active Settings item, for example, keeps an
unsaved API key in its form.

1. When the user requests a view, capture the navigation ticket and signed-in
   account. If an update is pending, try to reload before committing the view
   change. Immediately before every automatic reload, synchronously check that
   the ticket and account are still current, the target is still allowed, the
   player is closed, no dialog is open and no unsaved text would be lost.
   Read the latest state, including after every asynchronous load or version
   check. A superseded request has no further effect. If a safety check blocks
   the reload, keep the update pending and preserve normal navigation behavior.
2. Track drafts through the state that owns them. In particular, the catalogue
   search text lives in `App` and survives a trip to Statistics and back.
   An unsubmitted edit blocks automatic reload across views until the user
   submits, clears or discards it. Apply the same rule to unsaved form fields
   while mounted. Losing focus leaves the draft dirty. Keep secret form values
   in the owning component and expose only whether there are unsaved edits.
3. If navigation needs a lazy screen, use a rejecting `load(): Promise<void>`
   alongside the existing best-effort `preload()`. On a navigation import
   failure, check `/api/status` once if no update is known. On completion,
   apply the same ticket and safety checks. If the request still owns the
   navigation and recovery cannot reload, show the existing error boundary
   for the requested screen. Leave any newer navigation alone.
4. The boundary's explicit *Retry* button keeps its existing full-page reload.
   It works after connectivity returns even when the server version is unchanged
   or unknown. It requires no version probe and creates no update notice.

Idle and start-page prefetches may check the server version after a failure.
The global `vite:preloadError` listener may also note a possible update, but
must let the rejection reach the navigation caller. Background work, timers
and visibility changes never initiate a reload. If the requested screen was
already prefetched and no response has announced a version change, navigation
opens it normally. A later response can mark the next safe navigation for reload.

### Resuming after the reload

Read the resume entry once and use that same result for startup navigation and
the notice. Resolve the destination inside the normal start-page decision,
after `/api/auth/me` identifies the account and the initial `/api/status`
request settles. Preserve any newer user navigation while those requests run.

Restore only a known top-level view for the same signed-in username.
Use the same availability checks for navigation and resume: child catalogue
policy, administrator role for Statistics, and Home availability under the
server's current restricted mode. Pass the resolved server mode to
`viewAllowed` alongside the session. If the mode is unknown, skip restoring
Home. If any check fails, use the normal start-page selection. Only the
top-level view is restored.

### Notice after the reload

Show the ordinary short notice (the `setMessage` toast in `App`) with the new
i18n key `app.updated` only when the saved resume entry exists and its `expected` equals
`__APP_VERSION__`, i.e. the reload really landed on the new build. When it does
not (a cache or proxy served the old page), show nothing and `report` WARN
*Update reload landed on the old build* with both versions; the loop guard
then keeps it from reloading again. Text: "Updated to version {version}." /
Czech "Aplikace byla aktualizována na verzi {version}." Add the key to all ten
catalogues in `web/src/i18n/` (cs, de, en, es, fr, it, pl, ptBR, ru, sk),
translated, not copied from English.

## Files to change

| File | Change |
| --- | --- |
| `server/src/build.ts` | `APP_VERSION_HEADER`, `appVersionHeader()` |
| `server/src/index.ts` | mount `appVersionHeader()` after the request-id middleware |
| `web/vite.config.ts`, `web/vite.desktop.config.ts` | `__APP_VERSION__` define (and for vitest) |
| `web/src/vite-env.d.ts` | declare `__APP_VERSION__` |
| `web/src/app-update.ts` | new module above |
| `web/src/api.ts` | `performRequest` calls `noteServerVersion(response.headers.get("x-app-version"))` for every response, before the `ok` check |
| `web/src/App.tsx` | `openView` (reload, `load` instead of `preload`), `viewAllowed`, the idle prefetch reporting failures, draft and navigation safety checks, resume after session and build resolution, the notice |
| `web/src/SettingsPage.tsx` and other draft-owning forms | expose dirty state and clear it on successful save, discard or unmount |
| `web/src/lazy-screen.tsx` | rejecting `load()` for navigation and the existing manual *Retry* |
| `web/src/i18n/*.ts` | `app.updated` in all ten |
| `docs/install-linux.md`, `install-portainer-unraid.md`, `install-windows.md`, `install-synology.md` | one sentence in each *Updating* section (Synology: where it describes an update) saying open tabs reload themselves at the next safe screen change after detecting an update |

Where a line number in this document and a named function disagree, the name
wins. Report a contradiction in this specification instead of resolving it.

## Tests

They must fail on today's code first.

- `server/src/build.test.ts` (new): `appVersionHeader` sets the
  header on a 200 and on a 401 answered by a later middleware.
- `web/src/app-update.test.ts`: absent header → nothing pending; different
  version → pending; equal version → not pending; `reloadForUpdate` reloads
  once and writes the resume entry; a second call within 5 minutes for the same
  server version does not reload; a throwing `sessionStorage` → no reload; DEV
  → no reload; `takeUpdateResume` returns the entry once and then nothing.
- `web/src/api.test.ts`: a response with a different `x-app-version` marks an
  update pending, for a 200 and for a 4xx.
- `web/src/app-update.test.ts` also: `checkServerVersion` marks pending from
  the `/api/status` header and resolves false when the fetch fails.
- App-level test in a new `web/src/update-reload-app.test.tsx`, built like
  `view-boundary-app.test.tsx` (jsdom):
  - a fetch mock answering with a newer version, then a sidebar click on
    Statistics → the reload stub is called and `app-update-resume` names
    `stats` and the account;
  - the same with the player open → no reload; after closing the player the
    next click reloads;
  - **no API answer yet with the new header**, the Statistics chunk rejects and
    `/api/status` answers with a newer version → reload, no *Retry* shown;
  - hold the version probe open, then start playback, open a dialog, edit a
    field, or navigate elsewhere before resolving it with a new version. In
    each case assert that the stale attempt never reloads or writes a resume
    entry. A newer navigation keeps its destination;
  - type a catalogue query, blur it, visit Statistics and return. The draft
    survives and the update stays pending. Clear the query and navigate again
    to verify that the deferred reload can proceed;
  - enter an unsaved key in Settings and click Settings again. The form keeps
    the key and no reload occurs;
  - navigate to an already prefetched screen before any version mismatch is
    known. It opens normally. After a response announces an update, the next
    safe view change reloads;
  - the idle prefetch rejecting with an update pending → no reload;
  - start with a resume entry naming `stats` for an ordinary account → the
    start page opens, not Statistics; for another account's name → the start
    page; for the same administrator → Statistics;
  - restore Home with a matching account while status is delayed, then return
    restricted mode. Use the normal restricted start page. If the user
    navigated while waiting, preserve that choice;
  - start with a resume entry whose `expected` differs from `__APP_VERSION__`
    → no `app.updated` notice; equal → the notice.
- `web/src/lazy-screen.test.tsx`: `load` rejects on a failed import and
  `preload` still swallows it. After a transient import failure with the same
  server version, clicking *Retry* calls the manual reload exactly once.

## Verification

Use two local image versions on a spare port and keep the original tab open
while replacing the container. Verify the following cases independently:

- After an API response announces the new version, navigate to a different
  screen and verify its destination and update notice. Repeat during playback
  and with a pending draft. The update waits for a safe navigation.
- For a missing chunk, block the old Settings chunk in the browser before
  opening the old build. Let the idle prefetch fail while the old server is
  still running. After replacing the container, allow the chunk request and
  click Settings before any API response from the new build. Verify in the
  network log that the navigation import fails, the version probe reaches the
  new server and the reload opens Settings.
- Repeat with the old Settings chunk successfully prefetched. The first click
  opens Settings normally if the version change is still unknown. After the
  next API response announces it, a safe change to another screen reloads.

Repeat the ordinary navigation and playback checks in the iPhone home-screen app.
