# Project rules

The single set of rules for any coding agent working in this repository.
`CLAUDE.md` points here; do not duplicate content in it.

## Code style

- Write a minimum of comments. Only comment what is not obvious from the code
  itself; do not restate what a line already says.
- All comments, documentation and specifications must be written in English.
- Texts for people (README, the guides in `docs/`, Docker Hub, release notes, video
  descriptions) read as if a person wrote them. Short sentences, plain words, say what
  it does and stop. No slogans, no long lists of everything it can do, no figures
  nobody asked for ("a 78-second tour"), no stiff phrases such as "a rich title
  detail". Read it aloud; if you would not say it to a friend, rewrite it. Reference
  tables and step-by-step instructions stay exact.
  Older files still contain Czech comments — translate them only when you are
  already editing that code.
- Dialogs and form controls follow [docs/ui-conventions.md](docs/ui-conventions.md). Read it
  before adding or changing a dialog; do not build a one-off shell.
- The interface is translated. Never put a user-visible string in a component:
  add it to `web/src/i18n/en.ts` and `cs.ts` and call `t("key")`. `cs.ts` is
  typed against `en.ts`, so a forgotten key fails the build. A message the
  server sends to the interface carries English text plus a catalogue key
  (`AppError`); one that only reaches the log stays plain English.

## Every client

The product has several clients: the web (`web/`), Android TV (`android-tv/`), Kodi
(`kodi/`), Apple TV (`apple-tv/`, source only) and the app for iPhone and iPad (`ios/`, source
only, its first part). The two Apple apps share the Swift package `apple-core/` and, for
the engine that opens MKV, `apple-direct/`. The desktop app (`desktop/`, Electron) shows the web. A native
one for the Mac (`mac/`, source only, a preview) is made from the packages and some pages of `ios/`.

- A change people can see, or one that alters behaviour, goes to every client it makes
  sense on, in the same pull request where possible. Otherwise the pull request says which
  client is left out and why.
- The TV clients stay as alike as possible: the same pages, order, words, icons, keys and
  focus. The Android TV app is the model for the others.
- The iPhone and iPad app copies the web instead. Its pages are still the web's own, with the app's
  bars laid over the hidden ones, so a change of the web's bars, account menu, sign-in or
  profile chooser belongs in `ios/` too.
- A change in `desktop/src` belongs in `mac/` too, and a change in the files of `ios/App` that the Mac
  project names has to compile for both.
- [docs/tv-clients.md](docs/tv-clients.md) lists every function and which client has it.
  Change its row in the pull request that changes the function. `python3 apple-tv/parity.py`
  fails when Android TV has a text Apple TV neither uses nor names in `apple-tv/left-out.txt`.
- Prefer deciding on the server, so every client gets it at once. An answer may gain fields,
  never lose or rename them: clients update later than the server.
- Texts travel one way: `web/src/i18n`, then `scripts/android-strings.mjs`, then
  `kodi/sync_tv.py` and `apple-tv/sync_tv.py`. The phone app takes its texts, colours and icons
  from the web with `node ios/sync_web.mjs`. Never edit the generated files.
- The full procedure is the skill `.claude/skills/sync-clients`, if it exists locally.

## Dependencies

- Add or bump a dependency at the latest stable version compatible with the
  supported Node and browser targets, and look that version up in the registry
  at the time of the change -- `npm view <pkg> version`, the artifact's
  `maven-metadata.xml` on Google Maven or Maven Central, Docker Hub tags,
  `gh api repos/<owner>/<repo>/releases/latest` for an action. Never write a
  version from memory: a model's knowledge lags the registries, and this
  project once shipped two-month-old code on majors that were already behind.
  Do not copy an older version from another workspace.
- Take majors, do not park them: one PR per major with its release notes read,
  and no Dependabot `ignore` rule for majors. Holding a major back needs a
  concrete reason written in the roadmap (a runtime floor, a blocked platform),
  not "until there is a reason".
- For a major upgrade, check the release notes and account for breaking changes
  in the same change.
- Update `package-lock.json` with the manifest and run `npm ci` before handing
  the change off.

## Git workflow

- Write everything in English: commit messages, branch names, pull request
  titles and descriptions, and comments on issues or pull requests. Chat replies
  to the user stay in the language the user writes in.
- For every task, create a branch off `main`.
- Commit only into that branch. Never push directly to `main`.
- After committing, push the task branch and open a pull request targeting
  `main`.
- Merge the pull request only after explicit authorization. The user may authorize
  it in advance as part of the task, or the agent may ask once the pull request
  is ready. If neither has happened, leave the merge to the user. Authorization
  never permits merging with failing or pending required checks, an unresolved
  conflict, or a branch that has not been rebased on current `main`. Once
  authorized and all gates are green, merge the pull request and delete the task
  branch.
- Keep the pull request mergeable without the user's help. Before opening it,
  and again whenever another branch lands on `main`, `git fetch origin main`,
  rebase the task branch onto it and resolve every conflict yourself. Never
  leave a conflicting pull request behind, and never ask the user to resolve
  one. Two conflicts are routine: the version bump, where the branch takes the
  next patch after the one now on `main`, and `package-lock.json`, which is
  regenerated rather than merged by hand. Rerun the checks below on the rebased
  state -- a conflict resolved by hand is code nobody has run yet.
- When that pull request ships a user-facing feature or fix, bump the patch
  version in the same PR before opening it. Keep `package.json`,
  `server/package.json`, `web/package.json`, `desktop/package.json`, and
  `package-lock.json` in sync -- `npm version <x.y.z> --no-git-tag-version
  --workspaces --include-workspace-root` changes all of them at once, and
  `node scripts/check-versions.mjs` (also run by CI) says whether they agree.
  The Android TV app needs no bump of its own: Gradle reads `versionName` from
  the root `package.json`.
  The release's desktop job checks the tag against `desktop/package.json`, so
  a forgotten desktop bump fails only after the image has already shipped.
  Bump minor or major only when the user asks. Skip the bump for docs, rules,
  and other non-shipping work.

## After implementing

### Visual verification

- Defer UX and visual tests and screenshot or preview generation until implementation and functional checks are stable; run them once at the end of the task.

Deploy to the local Docker setup and verify the container comes up:

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail=50 stremio-offline
```

The app listens on `http://localhost:${STREMIO_OFFLINE_PORT:-8090}`, health
endpoint `/api/status`, which must return `{"status":"ok",…}`.

### Tests

A test that failed in CI and passed on a rerun is a bug to fix the same day, not
to rerun; `scripts/test-stress.mjs` is how to reproduce it. Fix the underlying
race by synchronising on events, never by adding a longer timeout or a retry.

## Useful commands

| Command | What it does |
| --- | --- |
| `npm run build` | Build the web and server workspaces |
| `npm test` | Server (`node:test`) and client (Vitest) unit suites |
| `npm run test:e2e:docker` | Playwright end-to-end suite in the CI image |
| `npm run dev:server` / `npm run dev:web` | Local dev servers |

## Where things are documented

| Topic | File |
| --- | --- |
| Test layers and what belongs where | [docs/testing.md](docs/testing.md) |
| Backlog and product direction | [docs/roadmap.md](docs/roadmap.md) |
| Bug hunt and optimisation checklist (AI team) | [docs/bug-hunt-plan.md](docs/bug-hunt-plan.md) |
| Environment variables | [docs/configuration.md](docs/configuration.md) |
| Accounts, roles and per-user access | [docs/users.md](docs/users.md) |
| Dialogs, form controls, safe areas, folding toolbars | [docs/ui-conventions.md](docs/ui-conventions.md) |
| Cryptography and post-quantum readiness | [docs/post-quantum.md](docs/post-quantum.md) |
| Licences of what is distributed (FFmpeg, bundled packages) | [docs/licensing.md](docs/licensing.md) |
| Android TV client: machine setup, build, emulator | [docs/android-tv-development.md](docs/android-tv-development.md) |
| Which client has which function, and why not | [docs/tv-clients.md](docs/tv-clients.md) |
| Native Mac app: building, what is where | [mac/README.md](mac/README.md), design [docs/mac-app-spec.md](docs/mac-app-spec.md) |
| TestFlight for iPhone, iPad and Apple TV | [docs/apple-testflight.md](docs/apple-testflight.md) |
| Apple TV client: scope, player, differences, tests | [docs/apple-tv-spec.md](docs/apple-tv-spec.md), for users [docs/apple-tv.md](docs/apple-tv.md) |
| iPhone and iPad app: scope, parity with the web, offline, steps | [docs/ios-app-spec.md](docs/ios-app-spec.md), for users [docs/ios-app.md](docs/ios-app.md) |
| Contributor workflow | [CONTRIBUTING.md](CONTRIBUTING.md) |

Some working documents are deliberately untracked (see `.gitignore`). Read them
if they exist locally, but do not add them to git.
