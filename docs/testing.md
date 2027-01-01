# Testing strategy

This document describes how the project is tested: the layers, what belongs in
each of them, and how to run them.

## Why

The client is where most of the recent bugs have been: mobile catalog layout,
title detail, landscape Safari chrome, sideways pans on the source list. All of
them were found by hand, on a device, after the fact. None of them would have
been caught by the server test suite.

The client also has no obvious seam for testing. `web/src/App.tsx` holds most of
the application state in one component, and responsive behaviour lives almost
entirely in CSS media queries -- which a DOM emulator does not evaluate at all.
The strategy below works with that reality instead of demanding a refactor
first: pure logic is unit tested, everything layout-shaped is tested in a real
browser.

## Layers

| Layer | Tool | Runs against | Purpose |
| --- | --- | --- | --- |
| L0 | `node:test` via `tsx` | `server/src` | Server logic. Exists today. |
| L1 | Vitest + Testing Library | `web/src`, jsdom | Pure client logic and components. |
| L2 | Playwright | Built app + real server + fake addon | End-to-end user journeys. |
| L3 | Playwright projects | Same, across viewports | Responsive layout, visual and accessibility regressions. |

### L0 -- server (existing)

`npm test` runs `tsx --test server/src/*.test.ts server/src/routes/*.test.ts`.
The HTTP layer lives in `server/src/routes/`, one area per file, behind the
second pattern; a further directory under `server/src` needs its own pattern, as
`sh` does not expand `**` recursively.

A test that failed once and passed on a rerun can be stressed with
`node scripts/test-stress.mjs server/src/example.test.ts --pattern "test name" --runs 30 --parallel 6 --load 4`.
The script runs from the owning workspace and can keep CPU load processes alive
to make scheduling races more likely. Fix the synchronization such a run exposes;
do not raise the timeout or add a retry.

### L1 -- client unit and component tests

Runner: **Vitest** with the `jsdom` environment, sharing Vite's existing
transform pipeline so there is no second build configuration to keep in sync.

Highest value per line of test code, in order:

1. Pure modules with no DOM dependency -- `streams.ts` (size parsing from free
   text, sorting and filtering), `languages.ts` (flag and word detection),
   `log-groups.ts` (log parsing, fingerprinting, grouping).
2. Modules with a narrow DOM surface -- `clipboard.ts` (the secure-context
   fallback path that exists because the NAS serves over plain HTTP),
   `diagnostics.ts` (repeat suppression, host extraction).
3. `api.ts` error handling -- `ApiError` status and code propagation, the
   timeout branch, the 204 no-content branch.
4. Component tests for the small, self-contained components (`Login`, `Stats`),
   with HTTP mocked at the network boundary.

Two rules that keep this layer useful:

- **Mock at the network boundary, not at the module boundary.** Use `msw` for
  component tests rather than stubbing the `api` object, so the tests keep
  exercising `api.ts` and break when a route changes.
- **Never assert layout in jsdom.** jsdom does not apply CSS, so a media query
  test there proves nothing. Layout belongs to L3.

`App.tsx` is deliberately not the target of this layer. Rather than refactoring
it up front, pull pure logic (stream ranking, episode selection, filter
handling) out into modules opportunistically, whenever that part of the file is
being changed for another reason, and unit test it as it comes out.

### L2 -- end-to-end journeys

Runner: **Playwright**, driving the built web bundle served by the real server.
Config in `playwright.config.ts`, specs in `e2e/tests`, fixtures in
`e2e/fixtures`.

The fixture stack is two servers, both started by Playwright itself:

- `e2e/fixtures/addon-server.mjs` is a Stremio addon that answers from memory --
  one movie, one series with three episodes, and two sources per title that
  differ in size and language so ordering and filtering have something real to
  work on. It also serves a 4 kB MP4, so a queued download is a genuine
  transfer rather than a mock.
- `e2e/fixtures/app-server.mjs` starts the built server on a throwaway
  directory under `e2e/.tmp`, wiped at the start of every run. The state file is
  seeded with `defaultsInstalled: true`, which is what stops the server fetching
  Cinemeta and OpenSubtitles on first boot; `ALLOW_PRIVATE_ADDONS=1` is what
  lets the SSRF guard accept an addon on loopback. It also lays the built server
  and web bundles out the way the image does, because the server resolves its
  web root as `../../web` -- in a plain checkout that path is the unbuilt
  workspace.

Because there is one server with one state file, the specs run serially
(`workers: 1`) rather than fighting over it.

The layout projects run after `layout/seed.spec.ts`, which builds the state their baselines are
taken against through the API -- the fixture titles in the download library, bound to the catalogue
and with a finished download beside them. The chromium journeys used to be that state's builder,
which meant every one of the seven layout jobs replayed the whole journey suite (79 page launches,
around two minutes) before its own two dozen specs; the seed does it in seconds, and the journeys
still run once, in the `e2e` job.

Locally and in each CI job the specs still share one server and still run with
`workers: 1`. CI runs the seven layout viewports as seven separate jobs, each on
its own server, so they do not wait on each other. Each of those jobs runs
`setup` and then `layout/seed.spec.ts`. The screenshot baselines are taken
against the state that seed leaves behind. The chromium journeys are not a
dependency of the layout projects; they run once, in the `e2e` job.

The `setup` project runs first and is a real journey, not scaffolding: a fresh
server has no account, so it creates one and installs the fake addon through the
UI. The session it leaves behind is reused by every other spec through
`storageState`.

Covered today: first-run account creation, adding an addon, sign-in and its
refusal, the open and closed API endpoints, browsing a catalog, search with and
without a match, a movie detail, a series episode list, source ordering and
language filtering, the up-next countdown that carries playback into the next
episode, queueing a download through to a finished job, a setting that survives
a reload, diagnostics, and secure mode -- that catalogue payloads carry no
provider address, that a page load touches nothing but the app's own origin, and
that the Content-Security-Policy is served. `accounts.spec.ts` runs the
two-account journey with both sessions live and asserts the property rather than
describing it: a library an account was not granted answers with the same status
*and the same body* as an id that was never created. Library administration,
bulk operations, cross-library moves, identification and the trailer overlay have
specs of their own.

A test that loads the application over a page already showing it uses `reload` or `reopen` from
`e2e/tests/nav.ts`, and `leave` before it changes the session behind that page. A closed menu or
dialog steps back in the history a moment later, and the browser then cancels a plain `page.goto`
or `page.reload` with `net::ERR_ABORTED`.

A test that adds an account or a library takes it away in a hook, not in a `finally`:
`clearLeftovers` from `e2e/tests/leftovers.ts`, called at the top of the file, does it before and
after each test. Code after the step a test hung on does not run in time, and what is left behind can
fail the retry and the files after it.

A test that moves a file and goes on in the same folder waits until the page shows the folder it
expects: after a move the library opens the file's new folder by itself.

In CI Playwright gets a `--global-timeout` below the job's own limit. A job that reaches its limit is
cancelled and uploads no report; a run that ends by itself keeps the report and its traces.

Restricted mode has a **separate Playwright config** (`playwright.restricted.config.ts`).
It must not share `e2e/.tmp` or the unlocked session cookie. The fixture
`e2e/fixtures/restricted-server.mjs` uses `e2e/.tmp-restricted`, app port 8199,
seeds an addon against the fake addon process and a stored account
`restricted-admin` / `restricted-password`. Run it with `npm run test:e2e:restricted`. `test:e2e:docker`
runs the unlocked suite and then the restricted config sequentially.

The test image includes FFmpeg for media inspection and real JPEG timeline previews.
Local playback tests cover mouse and touch previews, natural previous/next-file ordering,
and boundary files hiding the unavailable episode button across the viewport matrix.

### L3 -- responsive, visual, accessibility

Same Playwright installation, one set of tests run across several `projects`.
The viewports are chosen to sit on either side of the breakpoints that actually
exist in `web/src/style.css`:

| Project | Viewport | Covers |
| --- | --- | --- |
| `desktop` | 1440x900 | The >=981px layout: sidebar, two-column catalog |
| `desktop-short` | 1280x760 | The `max-height: 780px` series-sources branch |
| `tablet-landscape` | 1180x820, touch | The >=981px band on a short, wide screen |
| `tablet` | 820x1180, touch | The 701-980px band |
| `mobile` | 390x844 (iPhone 13) | The <=700px layout: bottom nav, 3-column poster grid |
| `mobile-landscape` | 844x390, touch | `max-width:980 and max-height:500 and orientation:landscape`, plus the `mobileLandscape` branch in `Player.tsx` |
| `mobile-landscape-small` | 802x293, touch (Pixel 5) | The tightest box the interface has to survive: an Android phone held sideways, where the account dialog has to fit and scroll in one place |

The journey specs stay on one viewport -- they are about behaviour. Only the
specs under `e2e/tests/layout` run across the whole matrix.

Three kinds of assertion, in increasing order of maintenance cost:

**a) Layout invariants** (`e2e/tests/layout/invariants.spec.ts`). Deterministic,
no stored baselines, no upkeep. These catch the class of bug that has actually
been shipped:

- nothing escapes the page sideways, in any of the six sections. Content inside a
  pane that scrolls horizontally on purpose -- the download table, a poster
  strip -- is exempt; only content that escapes the page itself counts.
- the navigation follows the 700px breakpoint: a full-height sidebar above it,
  a bar pinned to the bottom below it
- every navigation entry is inside the viewport without scrolling
- on touch projects, controls meet the 24px minimum from WCAG 2.2 AA (2.5.8).
  Anything roomier is a design choice and is deliberately not enforced, or the
  test would be dictating the layout rather than guarding it.
- no poster hangs past the edge of its grid
- the account dialog fits the screen and scrolls in one place only, which is the
  tightest box the interface has to survive (`mobile-landscape-small`)

**b) Screenshot baselines.** `screenshots.spec.ts` covers four screens --
catalog, a title detail with its sources, the library and settings -- on every
project except `desktop-short`. `library.spec.ts` adds two of its own, the
library's grid (`library-cards.png`) and its rows (`library-list.png`), and those
run on every project, `desktop-short` included. They live in
`e2e/tests/layout/__screenshots__/<project>/`.

They are only comparable when every one of them is produced in the same place,
so they are always generated inside the image in `e2e/Dockerfile`, based on
`mcr.microsoft.com/playwright`. Its version has to equal `@playwright/test` in
`package.json` and the images in `ci.yml` and `update-snapshots.yml`, so bump
all of them together:

```
npm run test:e2e:snapshots
```

The **Update screenshot baselines** workflow does the same thing on a branch and
pushes the result. Start it on that branch, not on `main`, where it skips itself:

```
gh workflow run update-snapshots.yml --ref <branch>
```

It runs on the same amd64 runner that checks them, so it is
the path that cannot get the architecture wrong -- prefer it whenever a change
touches a baseline at all. It sets `LAYOUT_SEED_ONLY=1`, the same as the layout
jobs. Without that flag the chromium journeys run first on the shared server: a
proxy test leaves the fixture addon in browser mode (the title detail then shows
three sources and no language filter) and a search test leaves history (the
clear-history button is enabled). Layout CI does neither, and those two
differences fail every viewport.

**The container is not enough; the architecture has to match too.** The image
pins the browser and the fonts, but glyph rasterisation still differs between
arm64 and amd64, so baselines generated in the container on an Apple Silicon Mac
are rejected by the amd64 CI runner. It is not subtle and it is not limited to
the screens that changed: regenerating one settings baseline on arm64 failed all
five viewports, including the two whose text was identical, and the fixed
120-pixel tolerance does not come close to absorbing it. To generate locally on
an Apple Silicon Mac, force the platform on both the build and the run:

```
docker build --platform linux/amd64 -t stremio-offline-e2e -f e2e/Dockerfile .
docker run --rm --platform linux/amd64 -v "$PWD":/work -w /work -e CI=1 -e LAYOUT_SEED_ONLY=1 \
  stremio-offline-e2e npx playwright test layout/screenshots.spec.ts --update-snapshots
```

Emulation makes a run roughly three times slower, which is still quicker than a
round trip through CI. Narrow it with `-g` when one screen changed: regenerating
everything commits a megabyte of churn that no reviewer can read.

Two decisions worth knowing about:

- **The tolerance is a fixed 120 pixels, not a percentage.** A 1% ratio sounds
  safe and is not: bumping the poster title from 12px to 16px stayed under it on
  every screen. Runs inside the container are byte-stable, so the small fixed
  budget only has to absorb renderer noise.
- **`desktop-short` keeps only the two library baselines.** The four screens in
  `screenshots.spec.ts` look the same at 1280x760 as at 1440x900, so they are
  skipped there, while the library grid and rows are compared because they do
  differ at that height. That project earns its place through the invariants,
  which cover the 780px height rule; a megabyte of near-identical images does
  not.

**What baselines do not cover here.** Most of this app's content lives inside
panes that scroll on their own -- the poster grid, the source list, the episode
list. `fullPage` does not expand those, so a baseline captures the frame and
whatever is above the inner scroll boundary. That is genuinely where the
regressions have been (navigation placement, a clipped toolbar, landscape
chrome), but a change to a poster tile's title, three rows down inside the grid,
will not show up. Do not read a passing baseline as "the screen is unchanged".

**c) Accessibility** (`e2e/tests/layout/accessibility.spec.ts`).
`@axe-core/playwright` on the same matrix, WCAG 2.0 and 2.1 at A and AA. It
decides what can be decided from the DOM; keyboard order and screen reader
wording still need a person.

Running this matrix for the first time found three real defects, which are fixed
in the same change: the library toolbar was clipped below 700px so its last
control could not be reached at all; the catalog filters lost their accessible
names in landscape, where the CSS hides the label text; and the download queue
scrolled sideways without being reachable from the keyboard.

The `safari-landscape` WebKit project verifies document scrolling and section
scroll restoration. Playwright's WebKit is not iOS Safari: it does not reproduce the
mobile browser chrome, the collapsing URL bar, or the safe-area behaviour that
caused several of the landscape fixes. Those still need a real device.

### Remote playback and seek regressions

AirPlay is disabled in the web player. The app for iPhone and iPad hands the film to Apple's player
instead; what to try on real devices is in [its specification](airplay-spec.md#before-it-can-be-on-by-default).
A debug build started with `ATV_TELEVISION=1` pretends that a television was chosen, so the hand-over can be
walked through in the simulator. The video element disallows remote
playback, no route picker is offered, and wireless events do not switch the
playback engine. HLS uses hls.js when supported, with native HLS only as a
fallback for browsers without MSE support.

Before restoring AirPlay in the web player, verify actual iPhone and Mac playback with HomePods
and video receivers, including HEVC with converted AAC audio, seeking, receiver
loss, and return to local playback. Browser API mocks cannot establish device
compatibility or reliable reconnection.

Server tests cover delayed HLS initialization on slow storage, subtitle process
cancellation and exit before media revocation, and the subtitle reader: one per
track, kept across a seek it already covers, restarted for another track, a jump
back before its start, or a position beyond what it has read. Reading embedded
subtitles out of a remote film pulls the rest of the file through the proxy, so
the cues are extracted once with source timestamps (`-copyts`) and shifted to
the playing generation on the way out; without that an input seek rebases them
to whatever packet it landed on, minutes away from the picture. Client tests
cover the poll: its retries, cancellation when the session changes, the second
attach once the reader has the whole track, and the hand-wired per-request
timeout that keeps it working on Safari without `AbortSignal.any`. The browser
regression checks that embedded subtitles attach, attach again when complete,
and that a subtitle failure leaves playback running.

FFmpeg keeps a file it writes itself buffered until it exits, so a sidecar written
that way stays empty for as long as the film takes to read -- minutes on a remote
source, which is indistinguishable from subtitles that never work. The cues come
through its stdout instead, and a unit test reads them while the reader still runs.

Switching subtitles does not touch the conversion: the cues never ride in it, and a
restart would both interrupt the picture and ask the source for a second connection,
which the hosts behind these films often refuse. For the same reason the reader runs
in bursts -- it fills a quarter of an hour ahead, lets go of the source, and picks up
where it stopped when the picture catches up -- and releases it outright before a seek.

A copied video cannot start between keyframes, so a seek lands on the one before the
second asked for, and the cues keep that much of a head start against the picture --
measured between 0.05 s and 0.37 s on one film, a whole keyframe interval on sparser
encodes. Asking the source where that landing is costs a second connection, which is
what these hosts refuse, but the conversion itself can say: `firstFrameArgs` adds an
output of one copied frame, which ends and is written at once, and its timestamp is the
landing. The TV app uses it (`startsInside`, see `first-frame.ts`), and the browser
only while [watching together](playback.md#watching-together); otherwise the head start
remains there. What is left of the offset is for the viewer to dial out: the player's subtitle timing
steps by a quarter of a second, with the comma and full stop keys, and rides in the
address of both the embedded cues and the addon ones, so the element simply reloads
them. It resets with the film.

How fast the cues arrive is the source's business, so the track is attached as soon as
they reach past the picture rather than a couple of minutes beyond it: on a NAS reading
from a remote film, two minutes of cues take longer to fetch than the viewer's next
seek, and the wait looked like subtitles that never came. The reader keeps going and
the player reads the track again once it has a useful window ahead, or once the current
window is spent. Its polls carry the live playhead separately from the generation offset,
so a direct-playing film wakes the reader again after its first fifteen-minute burst.

The remux playlist grows as an EVENT stream. Keep the hls.js start three segments behind
its edge and align it with the first buffered segment: a one-segment live reserve can put
the playhead at the last few milliseconds of a newly published fragment, which immediately
stalls after a seek on a high-bitrate file even though earlier media is already available.

Sources arrive one addon at a time, and a later one can rank above the one already
chosen. While the viewer is looking at the list, following it is right; once the film is
playing on it, moving the pick takes the session out from under the player, which stops
it on the server and starts the film again on another source -- a seek in flight then
comes back as a session that no longer exists. `repickStream` holds the pick still while
the player is open, and pressing Play counts as the viewer's own choice.

Who ended a session is worth having in the log, since a stop is otherwise indistinguishable
from a server that gave up: the player reports what it released and why, and the server
records that the player asked, beside the lines the sweep writes when it closes one itself.

The hosts behind remote films drop a connection now and then, on a range deep into a
large file as readily as on the first byte. Handed straight to FFmpeg that ends the
conversion, and the viewer's seek with it, so the proxy asks again -- three tries, a
short wait between them -- and only a timeout or a viewer who has left is given up on at
once. The addon fixture can hang up once on demand, which is how the retry is tested.

Closing a film no longer tears the conversion down at once. It keeps running for
three quarters of a minute, so a viewer who closes and opens the same film again takes
that session back instead of building a second conversion and asking the source for
another connection -- the hosts behind these films answer a handful and then stop
answering at all. From outside the server the film is over the moment the player lets
go: the receiver grant is gone, transfers in flight are cut, and every route for that
session answers as it does for one that has ended. Only FFmpeg on loopback still reads.
A film taken back has to be the same film with the same tracks, the same quality and
the same client capabilities, or it starts fresh; another film starting closes the one
left running; and anything nobody came back for is swept.

A host that stops answering altogether is a different thing from one that drops a
connection, and it has to be treated as one: three tries against thirty seconds of
silence, and the restart's own second attempt behind them, left a seek pending for the
best part of a minute, which reads as a player that has stopped taking clicks. A source
that has just gone quiet gets one short chance instead, and the tries come back as soon
as it answers again. The addon fixture can take a request and never answer, which is
how the two are told apart in the suite.

These hosts also hand over a few seconds and then cut the stream. FFmpeg answers that by
reconnecting on its own, which is another connection into a host that is counting them,
so the proxy picks the transfer up itself instead -- from the byte it stopped at, and
never past the range that was asked for, since a body longer than the length already
promised breaks the response. The fixture can cut a transfer mid-stream to prove the
range still arrives whole.

What the server records is a setting now, not only a container variable: a line that was
never written cannot be filtered back into view, which made the level in the log panel
look unrelated to anything. The panel sets what is recorded, the filter above it decides
what is shown, and the download carries whatever the filter is showing.

FFmpeg answers SIGTERM by exiting 255 without a word, which is what a conversion stopped
for a seek looks like from the outside -- indistinguishable from one that died on its own,
and it was read as the latter for a while: the log warned about it and the session carried
an error that never happened. A process we asked to stop is now remembered as such.

A seek opens a new connection, and these hosts refuse those first. The conversion that is
playing is therefore left running until the new position is open, and if it cannot be
opened the session goes back to it: the viewer loses the jump rather than the film, and
the old generation is kept off the cleanup that would otherwise delete what is playing.

Deleting the directory a conversion is writing into takes the film down with it: the HLS
muxer cannot rename its playlist and exits, which reads as a source that dropped the
stream and is nothing of the sort. Cleanup therefore refuses a directory something is
still writing to, says so, and names what asked -- a generation that was replaced, a
conversion attempt that failed, or a session that ended. A directory whose process has
already died is still fair game, which the retry after a failed hardware attempt needs.
The fallback stays addressable throughout both seek attempts. Only a successful
replacement starts its 15-second retirement window and waits for its own writer to exit.
Failed seeks schedule no retirement callbacks, and new attempts receive fresh generation
numbers so partial output cannot be mistaken for a later attempt. Regression tests cover slow
seeks, twelve consecutive failures followed by success, cleanup timing, and closing
the player while the fallback is still running.

A rejected seek with a live fallback returns that generation with `seekRestored`, so the
client can resume the attached stream at its paused frame or attach the server's actual
fallback after coalesced seeks. It preserves a user pause and shows a notice that leaves
after five seconds: the film plays on, so it is never the error curtain over the picture.
No recovery is inferred from a network error, a dead fallback, or a failed decode
escalation. `player-seek-resume.spec.ts` exercises playback progress, pause preservation,
a queued seek, a late response after closing, and an unconfirmed failure with real HLS.

Every FFmpeg that opens a film reads the same two places before anything else: the header
at the start and the index at the far end. With a conversion and a subtitle reader, both
starting over at every seek, the log has the same byte offset fetched four times inside a
minute -- and these hosts count connections, not bytes. Those reads are kept now, keyed by
the exact range that was asked for, since an answer to "bytes=0-" is not an answer to
"bytes=0-31" and handing one over for the other truncates or overruns the reply. The
fixture counts what actually reached it, which is how the test knows the second read never
left the server.

Timing is the part tests cannot settle. A slow source delays the first cues,
and the reader competes with the conversion for the same link. Check on a real
film from a remote source: subtitles appear within seconds of starting, survive
several seeks without the picture stalling, and stay in step with the dialogue
an hour in. Real Synology and iPhone verification remains necessary for
hardware performance and codec behavior.

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request and on pushes to `main`,
and is also callable from `image.yml` through `workflow_call` so the release
path does not duplicate the checks.

Jobs:

1. `check` -- type-check both workspaces, run the server suite and the web unit
   suite. Roughly one to two minutes. Beside it, `workflows` runs zizmor and
   actionlint over the workflow files.
2. `windows` -- the server and desktop suites on `windows-latest`. Their
   temporary files go to `runner.temp` on the local `D:` drive rather than the
   default `%TEMP%` on `C:`, the network-attached OS disk whose flushes are ten
   times slower and can stall for minutes; every SQLite database and
   `spawnServer` data directory in the suite lives under `os.tmpdir()`.
3. `e2e` (from phase 2) -- runs inside the Playwright container image, covering
   L2 and L3, sharded across the viewport matrix.
4. On failure, the Playwright HTML report and any image diffs are uploaded as
   build artifacts.

Screenshot baselines are refreshed through a separate manually triggered
workflow that regenerates them in the container and pushes the result to the
pull request branch, so updating them is not a local-environment chore.

### Apple apps

`.github/workflows/apple.yml` runs when `apple-core`, `apple-direct`, `apple-tv` or `ios` changes, on GitHub's
machine with the newest Xcode. It runs `swift test` in `apple-core` and in `ios/Phone`, and builds
both apps with `scripts/testflight.sh ios|tvos archive`, the same way as for
[TestFlight](apple-testflight.md) but without a signature or an account. The pages in the apps
have no tests of their own; they are walked in the simulator. `ci.yml` checks on every pull
request that the texts, colours and icons still match the web and Android TV.

A release tag starts `testflight.yml`, which sends the apps to TestFlight one after another from
one machine. Without the Apple secrets it passes and sends nothing.

### Android and release scheduling

Android CI runs packaging (`assembleDebug assembleRelease`, including R8) beside
unit tests and lint (`testDebugUnitTest lintDebug`). The final `build` check keeps
the existing required-check name and fails if either matrix job or the scan of the
app's libraries fails, is cancelled, or is skipped. The partial-signing-configuration check remains in the packaging job.

Gradle task output caching is enabled. `gradle/actions/setup-gradle` persists the
Gradle User Home, including the local build cache, with separate matrix cache keys.
Its default policy writes caches on the default branch and only reads them on PRs
and release tags. The first run is cold; compare subsequent runs before judging
cache effectiveness. Configuration caching is not enabled.

Release packages build alongside the Docker image after version validation. Each
package job verifies its output before uploading a run-local artifact, including
the corresponding FFmpeg sources. Only the jobs that publish have release write access;
the release waits for the image workflow, the scan of the Android TV libraries and all package
jobs except the macOS one. Missing Android signing secrets fail the release unless `RELEASE_WITHOUT_APK`
names its tag. GitHub Release publication waits for
all those package checks; Docker publication retains its existing CI and image checks.
Existing release assets are never overwritten on a rerun.

GitHub often has no Mac free, so the macOS app is added to the release afterwards by
`release-macos`, with its own `SHA256SUMS-macos`. A release whose Mac job failed is therefore
out without the macOS app until that job is run again. A job that never got a machine ends
after about sixteen minutes without a step. `retry-lost-runners.yml` starts such a run again, up
to eight attempts, for the release, TestFlight and the checks of the Apple and macOS apps. It
leaves a run with any other failure alone. It runs only from `main`, so a change to it can be
tried only after a merge; `scripts/retry-lost-runners.test.mjs` covers the decisions.

## Complexity report

`npm run complexity` (plain Node, no dependencies) prints a short Markdown
snapshot: the largest production source files, route registrations in the
server (registrations, not endpoints), unit-test files per workspace and e2e
spec files, direct runtime dependencies per manifest, and the persistent-state
files the server writes under `DATA_DIR`. `--json` prints the same data as
JSON.

It is **report-only and never a CI gate**: it always exits 0 and no threshold
fails a build. To read a trend, run it on a branch and again after the change
lands and compare the numbers; a sudden jump in a file's line count, the route
count or the state-file list is the signal worth looking at, not the absolute
values. Its own test is run with `node --test scripts/complexity-report.test.mjs`.

## Phases

| Phase | Content | Status |
| --- | --- | --- |
| 1 | `ci.yml` on pull requests, Vitest set up, unit tests for pure client logic | Done |
| 2 | Playwright plus the fixture stack, first end-to-end journeys | Done |
| 3 | Viewport matrix, layout invariants, accessibility checks | Done |
| 4 | Screenshot baselines and the container workflow that updates them | Done |
| 5 | The accounts journey, the users-dialog invariant, and the seventh viewport project (`mobile-landscape-small`) | Done |

Phase 3 came before phase 4 on purpose. Layout invariants catch most real
regressions and need no maintenance; screenshots are convincing but are a
recurring source of noise, so they were added last and kept to a small number of
screens.

## Commands

```
npm test                 # server and client unit suites
npm test -w server       # server only
npm test -w web          # client unit tests
npm run test:watch -w web

npm run test:e2e            # Playwright, using a locally installed browser
npm run test:e2e:docker     # the same run inside the image CI uses
npm run test:e2e:snapshots  # regenerate the screenshot baselines
```

Coverage is generated from the unit and integration suites with:

```bash
npm run test:coverage
```

The report is written to `coverage/index.html`, with a machine-readable
`coverage/summary.json`, LCOV for each workspace and the full per-file HTML
reports behind the workspace links. It covers production TypeScript and TSX in
`packages/source-selection/src`, `server/src`, `web/src` and `desktop/src`.
Tests, test setup, generated output and translation catalogues are excluded.
Unloaded production files are included at zero so that the total cannot improve
by leaving a module out of the test process.

Every workspace is counted the same way, so the four can be added up. The web
suite uses Vitest's V8 coverage. The `node:test` suites run with
`NODE_V8_COVERAGE`, and the script converts their results with the converter
Vitest uses, from the code tsx actually ran (read back from tsx's cache and
checked against Node's record of it). Lines, statements, branches and functions
therefore come from the syntax tree, not from physical lines, and comments,
blank lines and type declarations do not count. The interop wrapper tsx adds
around each dynamic `import()` is left out.

This total deliberately does not include Playwright browser execution, Android
TV, or screenshot assertions. They test different layers and cannot be added to
a TypeScript branch percentage without double-counting source or implying that a
screenshot proves a branch. The `Coverage` GitHub workflow runs on `main`, on
manual dispatch and on a pull request that changes the report itself. It writes
the summary to the workflow run and uploads the complete report as an artifact.

`npm run test:e2e` needs the browser on the machine
(`npx playwright install chromium`) and FFmpeg/ffprobe on PATH. `npm run test:e2e:docker` needs nothing but
Docker, builds first, and matches CI exactly -- use it when a result has to be
comparable, and always once screenshot baselines exist.

### On an Apple Silicon Mac

`npm run test:e2e:docker` runs the amd64 image, which Docker then emulates. Playback specs decode
video inside that emulation, and a renderer that runs out of patience takes the whole page with it
(`locator.evaluate: Target crashed`); the rest of the suite is simply slower than some of the
timeouts assume. For behaviour, run the journeys natively instead -- Chromium installed, FFmpeg on
PATH -- and leave the layout matrix to CI:

```
npx playwright test --project=chromium --project=safari-seek --project=safari-landscape --project=safari-queue --project=mobile-locales
```

The layout projects compare screenshot baselines that were generated on amd64, so a native arm64
run of those fails on glyph rasterisation alone. Regenerate baselines through the "Update
screenshot baselines" workflow rather than by hand.

Media ownership tests require FFmpeg and ffprobe. The Docker commands build
`e2e/Dockerfile`, which adds FFmpeg to the pinned Playwright image; native runs
need FFmpeg on PATH. The fake addon generates a small VP9/Opus WebM from the
existing MP4 fixture for browser playback on Chromium builds without H.264.
The proxy tests also use the original MP4 for actual probing, direct descriptors,
range requests, HLS resource rewriting, subtitle and download ownership checks.

During a seek, releasing the subtitle reader is a persistent hold: polling already
extracted cues cannot reopen its source until the conversion explicitly calls
`ensure` again. A regression exercises four release/poll/resume cycles and checks
that the same subtitle revision and timing correction survive. A browser test
closes the player during its fourth seek and delivers a late session-gone error;
that error must not start another film or report against a newer session.

The transfer meter is held to the reading, not to how it stores it: one regression drives
forty thousand writes past repeated compaction and an idle gap, comparing every reading
against a plain model of the same history, and another sends a burst inside a single
millisecond and expects the reading of the one write it stands for.


## Media-server production-path verification

`npm test` also runs `npm run test:media-client`: bounded loopback HTTP tests for
request observation, streaming, cancellation, fixture authentication and isolated
application lifecycle. The lifecycle case skips when a build is unavailable.
These gates never contact a configured Jellyfin/Emby installation.

The opt-in [media-client runner](media-client-verification.md) verifies the built
application against either owned local provider fixtures or a generated large
catalogue. Read the [request audit](media-server-request-audit.md) for current
normal-operation costs, cache behavior and proposed optimization acceptance
criteria. Real-provider and generated results are distinct evidence layers.

## Plex against a local test server

`scripts/plex-dev-fixture.mjs` (`npm run plex:dev-fixture`) is a host-only
stand-in for plex.tv and a token check in front of a local test Plex Media
Server. It is not shipped in the image. `npm test` runs
`scripts/plex-dev-fixture.test.mjs`.

Start a test Plex Media Server in Docker with test media (the reviewer's
command). The fixture's default PMS address is `http://127.0.0.1:32499`. Then:

```sh
npm run plex:dev-fixture
NODE_ENV=development PLEX_DEV_PLEXTV_URL=http://127.0.0.1:32510 PLEX_DEV_ALLOW_HTTP=1 npm run dev:server
```

Add a Plex server in Settings (enable *allow this computer*, the loopback
address switch). The fake plex.tv
listens on `--plextv-port` (default 32510) and the token proxy on `--proxy-port`
(default 32500). `--pms` is the local server the proxy forwards to.
