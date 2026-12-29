# Desktop shell — macOS arm64, Windows x64 and Linux x64

The `desktop` workspace is an Electron shell that opens an existing Stremio
Offline server, or runs one on this computer. The window shows either the
shell's own page — welcome, connecting or error — or the server page in its
place, full window, with a toast overlay on top. The pages are built from the
web interface's components into `desktop/renderer` and talk to the main process
only through the `window.stremioShell` bridge. At launch the shell connects to
the remembered target; a saved server that does not answer falls back to the
local backend and offers to switch back once it answers again.

## Cloudflare Access

A saved server behind **Cloudflare Access** signs in with the email one-time
PIN. Connecting to it shows Cloudflare's own sign-in page inside the app
window, and only sign-in pages on `*.cloudflareaccess.com` are allowed there,
so identity providers on other domains are refused by the window. The
Cloudflare cookie is kept per server until Cloudflare's session duration ends,
so the next launch connects without asking until then. Anything that fetches a
media link without the app — an external player, for example — needs a
**Bypass** rule in Access. AirPlay is currently disabled in the custom player;
see [Remote playback](../docs/playback.md#remote-playback).

## The menu, the settings window and the window geometry

The menu bar carries **Settings…** (⌘,), the usual Edit, View, Window and Help
menus, and a **Server** menu that switches between **This Mac** and the saved
servers, offers **Reconnect** (⇧⌘R) and opens the settings window too. **View →
Reload** (⌘R) reloads the server page, or the shell's own page while nothing is
connected; a development run also has **Developer tools** (⌥⌘I).
**Stremio Offline on GitHub** opens the project in the browser.

**Settings** opens in its own window and closes with the main window. Both
windows remember where they were and how big they were — and the main window
whether it was maximized — so the next launch opens the way the last one was
left.

The shell supports the same ten [interface languages](../docs/languages.md)
as the web client. Choosing a language switches the shell pages, menus and
native dialogs. A fresh local server page takes that choice when it loads,
through `stremioDesktop.locale`; a stored web language takes precedence, and
a signed-in account uses its own language preference. Remote server pages
follow the browser and account preferences and receive no local bridge.

## Running the backend on this computer

**Run on this computer** on the welcome screen starts the compiled server as
a managed Electron utility process. The remote profiles stay as they were; the
local option is a second way into the same shell.

- The backend binds to `127.0.0.1` only, asks the OS for a free port the first
  time (`PORT=0`) and is opened at the port it reports back. The port it took
  last is remembered in `<userData>/local-backend.json`, tried again on the next
  start to keep the local web origin stable, and given up for a fresh port 0 if
  something else holds it. The remembered port is not a saved server profile.
- It answers only requests addressed to `127.0.0.1:<port>` or `localhost:<port>`
  (`HOST_CHECK=loopback`) and refuses any other `Host` with 421. Binding to
  loopback alone does not stop DNS rebinding, where a page in an ordinary
  browser points a name it controls at 127.0.0.1 and reads the server as its own
  origin. A server started without `HOST_CHECK` accepts every `Host`, as before.
- State lives in `<userData>/instance`. Before the first start, a setup step
  asks where downloads go, proposing `~/Movies/Stremio Offline`; the folder
  becomes the first library's root and is fixed once the instance exists. An
  install that never chose one keeps `<userData>/downloads`. The step comes
  however the local backend is first chosen — the welcome screen, the settings
  window, the Server menu or an error screen — and **Back** returns to what the
  window showed. An unreachable remote at launch falls back to this Mac only
  once it has been set up; before that its error stays on screen. Folders that hold
  the app's own data, the home folder or anything above it are refused.
- **Reset this Mac** in the settings window asks once more in a native dialog,
  stops the backend, moves `<userData>/instance` to the Trash, deletes the local
  settings and the local page's sign-in, and starts again at the welcome screen.
  Downloaded films stay unless the separate checkbox is ticked, and that
  checkbox exists only for a folder the app created itself or found empty
  (`<userData>/download-folder.json` records which), never for a home, system or
  volume folder. Saved servers are forgotten only on request.
- **Allow addons on my home network** under the local button is off by default,
  is stored in `<userData>/local-settings.json` and applies from the next start
  of the local backend, which the shell then starts with
  `ALLOW_PRIVATE_ADDONS=1`. That opens your network to every addon, so it is
  meant for an addon on the NAS or another computer at home and for addons you
  trust.
- The local page uses one persistent session partition, so its cookies survive a
  reconnect even when the port changed.
- The shell opens the server only after its `/api/status` answers with this
  app's status, and stops it on **Disconnect**, on a successful connection to a
  remote profile and when the app quits. If the backend exits on its own, the
  shell shows the shell page again with a localized message and the local option
  starts it again.
- A second launch of the app focuses the window that is already open instead of
  starting a second backend against the same instance directory.

**FFmpeg is bundled.** The packaged app carries `ffmpeg` and `ffprobe` in
`Contents/Resources/ffmpeg` and hands them to the local backend.
`desktop/scripts/build-ffmpeg.sh` builds them from pinned, checksummed FFmpeg
and OpenSSL releases, and `npm run package:mac:arm64` runs it (instantly when the
build is current).

- The build is **LGPL-3.0-or-later**: no x264, H.264 encoded by VideoToolbox,
  OpenSSL for https sources with certificate checks against macOS's CA bundle.
  [docs/licensing.md](../docs/licensing.md) says what that obliges.
- Setting `FFMPEG_PATH`/`FFPROBE_PATH` in the app's environment still picks
  another build.
- A development run (`npm run dev -w desktop`) uses no bundled copy. It looks on
  the inherited `PATH` and, on macOS, in `/opt/homebrew/bin` and
  `/usr/local/bin`.

The packaging sections below build the macOS arm64 `.dmg` and `.zip` and the
Windows x64 installer and `.zip`, and Linux x64 `.deb` and AppImage from the
compiled shell. The tagged release
attaches them unsigned; see [Limits](#limits) for what that means.

## Sharing with other devices

**Share with devices on my network** in the settings window is off by default and
is stored in the same `<userData>/local-settings.json` file. While it is on,
the local backend binds to `0.0.0.0` on a fixed, configurable port (8091 by
default, 1024–65535) instead of a remembered loopback port, and it applies from
the next start of the local backend. Nothing else about the server changes:
accounts, roles and the web interface are the same, and another device signs in
with an account from this server.

- The host check widens from `loopback` to `published`, which accepts a `Host`
  whose port is the one it listens on and whose name is an IP literal
  (`192.168.1.41:<port>`, `[fe80::1]:<port>`), `localhost` or this machine's own
  `.local` name. Any other name is refused with 421, which is what keeps a
  DNS-rebinding page from reading the server: such a page can point a name it
  controls at the Mac, but it cannot make that name an IP literal or the Mac's
  `.local` name.
- The port is fixed, so a port already taken by another program is reported and
  never silently swapped for a different one.
- macOS asks once whether to accept incoming connections the first time. If it
  was refused, allow the app in **System Settings → Network → Firewall**.
- The Mac is kept from idle sleep while a download runs, or while sharing is on
  and something is streaming, through
  `powerSaveBlocker.start("prevent-app-suspension")`. Closing the lid still
  puts it to sleep. A video playing in this window holds a separate
  `prevent-display-sleep` blocker so the screen stays on; pausing, the end of
  the film, or leaving the page releases it. A phone watching through a shared
  server does not turn this screen on.

## Choosing a library folder

In the local mode, **Choose a folder on this computer…** in the new-library
dialog opens the macOS folder dialog. The chosen folder is granted to the
local backend and selected, exactly as if its absolute path had been typed under
"My folder isn't listed". The first read from Desktop, Documents, Downloads or an
external disk may bring up the system's own access prompt.

This is the one bridge the shell gives a server page: `window.stremioDesktop`
with `version: 1` and `pickFolder()`. Only the page the local backend serves
gets it, and the main process answers only that page's top frame while it is the
page on screen. A remote server's page has no bridge, and the interface offers
the button only where the bridge is present.

## Saving to this device

**Save to this device** mints a short-lived ticket on the server and hands that
same-origin URL to Electron, so the media bytes never pass through the shell.
For such a ticket the shell keeps Electron's **native Save dialog** and only
sets its title and a safe suggested filename; it never picks a save path,
never suppresses the dialog and never downloads the file itself. Progress and
the result are shown as a Dock progress bar and a toast over the server page,
and, when the window is not focused, as a system notification.

- The Dock bar shows a percentage only when the server reports a positive total
  size; an unknown size — a playlist being assembled, for example — stays
  indeterminate.
- The save is **not resumable and not a background download**. Closing the
  window, losing the connection to the server, or cancelling the dialog ends
  it; an interrupted save has to be started again from the server UI.
- Logs, settings exports, addon manifests, `blob:` links and every other
  download keep Electron's own behaviour instead.

## Requirements

- macOS on Apple Silicon (arm64). Only arm64 is built and labelled; there is no
  Intel or universal artifact.
- Windows 10 or 11, x64. Windows on ARM runs the x64 build under
  emulation.
- Linux x64 with glibc 2.35 or newer; the packaged app uses system VA-API
  libraries and GPU drivers. See [Linux installation](../docs/install-linux.md).
- Node.js >= 22, matching the root `engines` field (for development).

## Build locally

Run the packaging script from the repository root so the npm workspace and its
lockfile are used as-is:

```bash
npm ci
npm run test -w desktop
npm run package:mac:arm64 -w desktop
npm run verify:fuses -w desktop
npm run smoke:packaged -w desktop
```

`package:mac:arm64` builds the TypeScript (`dist/main.js`, the modules it
imports, and `dist/shell-preload.js`), builds the root web and server
workspaces, builds the shell's own pages into `desktop/renderer`, stages the
server under `desktop/runtime/` (its compiled output, the web bundle and the
server's production dependencies) and then runs electron-builder for the
`arm64` target. CI uses this same script, and then
`npm run smoke:packaged -w desktop`, which starts the packaged app's utility
backend, waits for its ready message, reads `/api/status` and stops it again.
`verify:fuses` reads the applied Electron fuses back out of the built `.app`.
CI runs both post-package checks before uploading artifacts.

The staged tree is what the local backend runs from source as well: after
`npm run build` and `npm run stage:local-backend -w desktop`,
`npm run dev -w desktop` opens a window whose local option runs
`desktop/runtime/server/dist/index.js`.

## Artifacts

electron-builder writes both artifacts into `desktop/release/`:

| File | What it is |
| --- | --- |
| `Stremio-Offline-<version>-arm64.dmg` | Disk image for dragging the app into Applications |
| `Stremio-Offline-<version>-arm64.zip` | The same `.app` bundle, zipped |

The bundle is `Stremio Offline.app` with identifier `com.stremiooffline.desktop`
and version taken from the workspace manifest. Inside it,
`Contents/Resources/app.asar` holds the compiled desktop modules (`dist/*.js`),
the shell's own pages (`renderer/`), `package.json` and the staged `runtime/`
tree (`runtime/server/dist`, `runtime/server/node_modules`, `runtime/web`).
TypeScript sources, tests, and the root `server` and `web`
workspaces are not packaged.

## Runtime hardening

The bundle is hardened at package time with Electron's Fuse V1 switches
(`build.electronFuses` in `desktop/package.json`). The shell connects to
configured servers or starts its bundled backend as an Electron Utility
Process, so it has no use for Electron's Node-as-Node mode, Node runtime option
injection or the inspector CLI switches:

| Fuse | State | Why |
| --- | --- | --- |
| `runAsNode` | off | `ELECTRON_RUN_AS_NODE` is not used. The local backend runs as an Electron Utility Process, not a forked Node process. |
| `enableNodeOptionsEnvironmentVariable` | off | `NODE_OPTIONS` and `NODE_EXTRA_CA_CERTS` are not needed by a shipped shell. |
| `enableNodeCliInspectArguments` | off | `--inspect` and `SIGUSR1` must not open an inspector in a shipped build. |
| `enableEmbeddedAsarIntegrityValidation` | on | `app.asar` is checked against the hash signed into the bundle. |
| `onlyLoadAppFromAsar` | on | Electron loads only `app.asar`; a stray `app/` directory next to it cannot shadow the packaged code. |
| `loadBrowserProcessSpecificV8Snapshot` | off | The shell does not ship a browser-process-specific V8 snapshot. |
| `grantFileProtocolExtraPrivileges` | on | The shell's own pages load over `file://` from `renderer/`, which needs Electron's file-to-file privileges. |
| `wasmTrapHandlers` | on | Electron's default keeps V8's signal-handler path for WebAssembly memory traps. |
| `enableCookieEncryption` | off | Deferred, see below. |

electron-builder 26.18.0 has no setting for `wasmTrapHandlers`, so packaging
retains Electron's enabled default; the verifier checks that it remains on.

Flipping the fuses rewrites the Electron Framework binary, which invalidates the
linker's ad-hoc signature it shipped with, and Apple Silicon refuses to run a
binary whose signature no longer matches. The config therefore also sets
`resetAdHocDarwinSignature`, so the bundle is re-signed ad-hoc as the last step
of the flip. The unsigned pull-request package stops there; the manual release
workflow applies Developer ID signing and notarization afterwards — see
[Signed release (manual)](#signed-release-manual).

`enableCookieEncryption` stays off for now. On macOS Electron encrypts the
cookie store with an OS key that is tied to the app's signing identity. The
manual release workflow has not yet produced a signed build that has been
tested across upgrades. Turning the fuse on before confirming that behavior
could make the persistent profile's cookies unreadable and log the user out,
and it is a one-way transition for an existing store. Revisit it after a signed
release has been tested across an upgrade.

`npm run verify:fuses` reads the fuses back out of the packaged `.app`
(`desktop/scripts/verify-fuses.mjs`). It fails when a reviewed fuse is missing
or reads anything other than the value above, and it also fails when the
installed `@electron/fuses` schema gains a fuse name the verifier does not
review yet, so an unconfigured or newly-added fuse cannot ship unnoticed.

## Continuous integration

The **Desktop package** workflow (`.github/workflows/desktop-package.yml`) runs
on pull requests that touch `desktop/**`, `server/**`, `web/**`, the root
`package.json` / `package-lock.json`, or the workflow itself, and can also be
started by hand with **Run workflow**. It packages the Windows and Linux apps.

The **Desktop package macOS** workflow (`.github/workflows/desktop-package-mac.yml`)
runs `npm run package:mac:arm64 -w desktop`. GitHub's macOS runners are scarce,
so a pull request waits for one only when `desktop/**` or a dependency changes;
a version bump or documentation does not count
(`scripts/mac-package-needed.mjs`). Every other change is first packaged for
macOS by the release; **Run workflow** packages it sooner.

Both build the web and server workspaces and stage them, smoke-test the packaged
app's local backend and check the fuses before uploading the installers as
artifacts kept for seven days. They do not publish a GitHub Release and do not
touch the server image flow.

## Unsigned release (automatic)

Every tag that the **Release** workflow turns into a GitHub Release also gets
the macOS app. The release does not wait for it, because GitHub often has no
Mac free. The `desktop` job in `.github/workflows/release.yml` packages the
tagged commit on an Apple Silicon
runner, checks the fuses and runs the packaged smoke test, and
`release-macos` attaches `Stremio-Offline-<version>-arm64-unsigned.dmg` and
`.zip` once the release is out and appends a short note on how to open them.
A job that got no Mac is started again by `retry-lost-runners.yml`. It needs no secrets. The bundle is ad-hoc signed like
the pull-request package, so macOS refuses the first launch until the user
allows it (right-click → **Open**, or **System Settings → Privacy & Security →
Open Anyway**). The job refuses a tag that disagrees with
`desktop/package.json` and never replaces an asset that is already attached.
The checksums are in the release's `SHA256SUMS-macos`;
[SECURITY.md](../SECURITY.md#checking-a-download) shows how to check one.

## Windows

The same shell runs on Windows x64. Where it differs from macOS:

- **Window and tray.**
  - Closing the window leaves the app in the notification area, not the Dock.
    The tray menu opens the window or settings, switches servers and quits. The
    first close says so once, and `shell-prefs.json` keeps `trayNoticeShown`.
  - The main window shows a menu bar: File (Settings, Exit), Edit, View, Server,
    Help. The settings window has none.
  - The settings window keeps Windows' own frame.
- **Open at login** writes the Run key with `--hidden`. Such a start stays in
  the tray and, when this PC was the choice, brings the local backend up
  without a window.
- **Download folder.** The setup step proposes `Videos\Stremio Offline`, or
  `<profile>\Stremio Offline` when Videos is synced by OneDrive.
  - Protected: profile folders, OneDrive folders, every known folder as
    Windows resolves it, and their parents.
  - Reserved: drive and share roots.
  - Paths compare without case and through `realpath`.
  - **Reset never moves the download folder**, because the Recycle Bin has a
    quota and Windows deletes what does not fit; only the server's data goes
    there.
- **FFmpeg.** `scripts/build-ffmpeg-win.sh` cross-compiles an LGPL FFmpeg with
  mingw-w64 on Linux: static, schannel for TLS, NVENC (`h264_nvenc`), Media Foundation
  (`h264_mf`) and D3D11VA. It leaves out the capture devices except `lavfi`, and checks
  that the executables import only Windows' own DLLs. See
  [docs/hardware-acceleration.md](../docs/hardware-acceleration.md) for how
  transcoding uses it.
- **Packaging.** `npm run package:win:x64 -w desktop` builds a one-click,
  per-user NSIS installer and a ZIP. It needs `desktop/ffmpeg-win`, which CI
  takes from the `ffmpeg-windows` job. The fuses are the same as on macOS.
- **CI.** The **Desktop package** workflow's `package-windows` job, on
  `windows-latest`:
  - packages the app and verifies the fuses;
  - runs the packaged smoke test, which also checks that the bundled
    `ffmpeg.exe` is LGPL and that an `h264_mf` encode works;
  - prints the local backend's log, since a Windows GUI app does not pass the
    utility process's output on.
- **Release.** The **Release** workflow's `desktop-windows` job runs after the
  macOS job and attaches `Stremio-Offline-<version>-x64-unsigned-setup.exe`
  and `.zip`. The files are unsigned, so SmartScreen warns on the first run.

- **Developing on Windows.**
  - After `npm ci`, check that `node_modules\electron\dist\electron.exe`
    exists. An npm that gates install scripts (`allowScripts`) skips
    Electron's download; `node node_modules\electron\install.js` fetches it.
  - A development run finds no bundled FFmpeg. Put one on `PATH`, or set
    `FFMPEG_PATH`/`FFPROBE_PATH`, for example to an installed app's
    `resources\ffmpeg\ffmpeg.exe`.
  - A development run keeps its data in `<appData>\@stremio-offline\desktop-dev`,
    apart from an installed app's `desktop` folder, on every platform.

Users read [docs/install-windows.md](../docs/install-windows.md); the manual
check on a real PC, for a change that touches Windows, is
[docs/testing-windows.md](../docs/testing-windows.md).

## Linux

Linux x64 packages are `.deb` and AppImage (glibc 2.35+). Closing the window
quits, with confirmation during active downloads or playback. Tray support
varies by desktop. Login startup uses `~/.config/autostart`; app data lives in
`~/.config/@stremio-offline/desktop`.

Bundled FFmpeg uses VAAPI or NVENC, without a software H.264 encoder.
**Use the system's FFmpeg** is offered when FFmpeg/ffprobe are installed and
FFmpeg enables libx264; it applies at the next backend start.

Build FFmpeg with Docker, then package and verify on Linux:

```bash
bash desktop/scripts/build-ffmpeg-linux.sh
npm run package:linux:x64 -w desktop
npm run verify:fuses -w desktop
npm run smoke:packaged -w desktop
```

CI builds the same bundle and attaches packages and dependency sources to
releases. See [Linux installation](../docs/install-linux.md) for artifact names,
dependencies, drivers, sharing and removal.

## Trying the Linux app on a Mac

`desktop/scripts/linux-preview.sh` runs an Ubuntu 24.04 desktop (Xfce) in a
Docker container and shows it in the browser at
`http://localhost:6080/vnc.html`:

- It installs a `.deb` you name (or an AppImage), the latest release's
  (`--release`), or the one a pull request's CI built (`--pr <number>`).
  `--stop` removes the container.
- The app's data lives in a named volume across runs; `--fresh` forgets it.
- On Apple Silicon the x64 build runs under Docker's emulation. That is fine
  for the look and behaviour, including the tray, the setup and Settings, but
  slow for playback, and there is no GPU for VA-API or NVENC.
- The system `ffmpeg` in the image has libx264, so **Use the system's
  FFmpeg** can be tried there.
- The preview disables Electron's sandbox (`ELECTRON_DISABLE_SANDBOX=1`),
  which this preview container cannot provide. This is separate from the
  AppImage launcher fallback on hosts that restrict user namespaces; see
  [Linux installation](../docs/install-linux.md#download).

## Signed release (manual)

`.github/workflows/desktop-release.yml` (**Desktop release**) is the only path
that produces a signed, notarized build, and only a maintainer runs it. It is
kept out of the pull-request check so packaging on a pull request stays unsigned
and needs no Apple credentials. It is dispatched by hand and refuses to run
anywhere but `main`:

1. Cut the normal tagged release first with
   `git tag vX.Y.Z && git push origin vX.Y.Z`, which the **Release** workflow
   turns into a GitHub Release.
2. In **Actions → Desktop release → Run workflow**, pick the `main` branch and
   enter the tag, for example `v0.4.75`.

Before it packages anything the job checks that the tag matches
`vMAJOR.MINOR.PATCH`, exists, points to a commit reachable from `origin/main`,
agrees with the version in `desktop/package.json`, and already has a GitHub
Release to attach to. It then signs with the Developer ID certificate and
notarizes with an App Store Connect API key, and it fails before packaging if
any required secret is missing. A second job, which has none of the Apple
secrets, attests the files and attaches them with `SHA256SUMS-macos-signed`.

### Required repository secrets

Set these under **Settings → Secrets and variables → Actions → Repository
secrets**. They are read only by the macOS packaging job, are never printed, and
the decoded API key file is deleted even if packaging fails.

| Secret | Value |
| --- | --- |
| `MACOS_CERTIFICATE_P12_BASE64` | A **Developer ID Application** `.p12` (certificate and private key), base64-encoded. |
| `MACOS_CERTIFICATE_PASSWORD` | The password chosen when exporting that `.p12`. |
| `APPLE_API_KEY_P8_BASE64` | An App Store Connect team API key `.p8`, base64-encoded. |
| `APPLE_API_KEY_ID` | The key ID of that API key. |
| `APPLE_API_ISSUER` | The App Store Connect issuer ID. |

Only Developer ID signing and App Store Connect API-key authentication are
used; Apple ID app-specific-password authentication is deliberately not
supported. To produce the values:

- In the Apple Developer portal create a **Developer ID Application**
  certificate, install it into the login keychain, then in **Keychain Access**
  export the certificate *and* its private key as a `.p12` and base64-encode the
  file, for example `base64 -i DeveloperID.p12 -o certificate.p12.base64`.
- In **App Store Connect → Users and Access → Integrations → App Store Connect
  API**, create a team key with **App Manager** access, download the `.p8` once
  and base64-encode it, for example
  `base64 -i AuthKey_XXXXXXXXXX.p8 -o apikey.p8.base64`. Note the key ID and the
  issuer ID shown on that page.

After packaging the job runs `codesign --verify --deep --strict --verbose=2`,
Gatekeeper assessment with `spctl --assess --type execute`, and `xcrun stapler
validate` against the built `.app`, plus the same `npm run verify:fuses -w
desktop` fuse read-back as the pull-request check. Only the DMG and ZIP are
uploaded, to the existing release, and the upload fails rather than replacing an
asset that already has that name.

## Limits

The released apps are unsigned builds of the packaging above:

- **No Developer ID signing, no notarization, no Authenticode.** The macOS
  bundle is only re-signed ad-hoc, so Gatekeeper refuses the first launch until
  the user approves it (**System Settings → Privacy & Security → Open Anyway**,
  or right-click → **Open**); Windows SmartScreen warns once. Do not describe a
  build as Gatekeeper-ready. The manual **Desktop release** workflow can sign
  and notarize a tagged build, but the project has no Apple Developer account,
  so it has never run — see [Signed release (manual)](#signed-release-manual).
- **Updates are a notice, not an installer.** The app checks GitHub's release
  feed at launch and once a day and says when a newer version is out; the user
  downloads and installs it over the old one.
- **arm64 only on macOS.** There is no Intel or universal build.
- **No software H.264 encoder on macOS.** The bundled FFmpeg has no x264, so a
  transcode relies on VideoToolbox, which is always there on Apple Silicon.
- **No data migration.** The local backend starts with an empty instance
  directory; pointing it at an existing Docker or NAS install is not supported.
