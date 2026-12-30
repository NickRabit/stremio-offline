# Licensing

Stremio Offline's own code — `server/`, `web/`, `desktop/` and everything else
in this repository — is released under the [MIT licence](../LICENSE).

The things we distribute also carry third-party software, and each piece keeps
its own licence. This page says what is in each distribution, under which
licence, and where its texts and source code are. Stremio Offline is not
affiliated with Stremio.

## FFmpeg

The server does not link FFmpeg. It starts `ffmpeg` and `ffprobe` as separate
programs and talks to them through arguments, pipes and files. They are two
programs that sit side by side ("mere aggregation"), so FFmpeg's licence does not
extend to Stremio Offline's code, and the MIT licence of that code does not
change FFmpeg's.

What that requires depends on who hands FFmpeg over.

### Docker image (`ghcr.io/nickrabit/stremio-offline`)

The image uses an Ubuntu 24.04 runtime. The build stage uses
`node:26-trixie-slim` and copies only Node.js and the production npm
dependencies into the runtime. **FFmpeg 9.1 (`ffmpeg`, `ffprobe`)** is built by
`scripts/build-image-ffmpeg.sh` from the unchanged release, with `--enable-gpl`
and linked dynamically with Ubuntu's libraries, among them **x264**. It is
licensed **GPL-2.0-or-later**, as is x264. The NVENC interface comes from Ubuntu's
`libffmpeg-nvenc-dev` headers (MIT). The packages the image installs keep their
Ubuntu licences:

- `libdav1d` (BSD-2-Clause), `libgnutls` (LGPL-2.1-or-later), `libxml2` (MIT) and
  `libzvbi` (LGPL-2.0-or-later, with a GPL-2.0-only part), which FFmpeg uses;
- `libva`, `vainfo`, and on amd64 `intel-media-va-driver` and `i965-va-driver`: MIT;
- `util-linux`: mixed GPL/LGPL/BSD;
- Node.js: MIT, with the licences of its bundled dependencies.

- **Licence texts** are inside the image, one per package, at
  `/usr/share/doc/<package>/copyright`. FFmpeg's own, the notices of its
  parts under other licences and the exact configure line are in
  `/usr/share/doc/ffmpeg`.
- **Exact versions** of an image are listed by
  `docker run --rm --entrypoint dpkg <image> -l 'libx264*'`, and FFmpeg's by
  `docker run --rm --entrypoint ffmpeg <image> -version`.
- **Corresponding source code** of FFmpeg is the `ffmpeg-*.tar.xz` archive
  attached to every release, the same one the desktop apps are built from, with
  the build script in the source of that release. For x264 and the other
  packages it is published by Ubuntu: `apt-get source x264=<version>` on an
  Ubuntu system with source repositories enabled, the package pages at
  <https://packages.ubuntu.com/source/noble/x264>, and Launchpad, which keeps
  every published package version.

  If a version you received from us is no longer obtainable there, open an
  issue and we will provide its source.

The server's npm dependencies are MIT-licensed, except `saxes` (ISC), and carry
their licence files in `/app/node_modules`. `saxes` ships none, so its text is
kept in `web/licences/saxes.txt` and added to `third-party-licenses.txt`. The web interface's bundled packages are listed
under [Web interface](#web-interface).

### Desktop app (macOS)

The app contains:

- **FFmpeg 9.1 (`ffmpeg`, `ffprobe`)**, under
  `Contents/Resources/ffmpeg`, built by `desktop/scripts/build-ffmpeg.sh`. The
  build is made without `--enable-gpl`, so it contains no x264 or other GPL
  part. H.264 is encoded by VideoToolbox.
  - It is statically linked with **OpenSSL 3.5.9** (Apache-2.0) for https
    sources. FFmpeg accepts OpenSSL only with `--enable-version3`, so the
    binaries are licensed **LGPL-3.0-or-later**.
  - These sit beside the binaries:
    - the LGPLv3 and GPLv3 texts, FFmpeg's `LICENSE.md` and OpenSSL's licence;
    - `FFMPEG-THIRD-PARTY-NOTICES.txt` with the notices of FFmpeg's
      BSD-licensed files and the IJG credit;
    - a `BUILDINFO.txt` with the exact versions, source URLs, checksums,
      configure lines and the repository revision that built them.
  - **Every release attaches the exact source archives** (`ffmpeg-*.tar.xz`,
    `openssl-*.tar.gz`) the binaries were built from. The build script in the
    tagged commit rebuilds them.
  - FFmpeg stays a separate executable. Setting `FFMPEG_PATH` and
    `FFPROBE_PATH` for the app, for example with
    `launchctl setenv FFMPEG_PATH /path/to/ffmpeg`, makes it use another build
    instead.

- **Electron**: MIT, shipped as `Contents/Resources/LICENSE.electron.txt`.
- **Chromium** and its components: many licences, listed in full in
  `Contents/Resources/LICENSES.chromium.html`.
- **The server's npm dependencies**, with their licence files under
  `runtime/server/node_modules` inside `app.asar`.
- **The web interface**, with its third-party notices (see below).

The release assets are named `…-unsigned.dmg` because they are not signed with
an Apple Developer ID. That is a Gatekeeper matter, not a licensing one.

### Desktop app (Windows)

The Windows app carries **FFmpeg 9.1 (`ffmpeg.exe`,
`ffprobe.exe`)**, cross-compiled on Linux by
`desktop/scripts/build-ffmpeg-win.sh`. It is the same LGPL build as on macOS —
made without `--enable-gpl`, so it contains no x264 — and H.264 is encoded by
**NVENC** (`h264_nvenc`) on NVIDIA cards, else by **Media Foundation**
(`h264_mf`), so the binaries are licensed **LGPL-3.0-or-later**. NVENC's
interface comes from the MIT-licensed nv-codec-headers (12.1, which needs
NVIDIA driver 531 or newer on Windows and 530 on Linux), whose archive is
attached too; the NVIDIA driver is loaded at run time and is not part of the
app. TLS uses Windows' own **schannel** instead of OpenSSL, so
no OpenSSL notice belongs to this build. schannel verifies against the Windows
certificate store and also checks revocation online
(`SCH_CRED_REVOCATION_CHECK_CHAIN`), so a source whose chain cannot be checked
can fail on Windows where macOS succeeds. As on macOS, every release attaches
the exact source archive (`ffmpeg-*.tar.xz`) the binaries were built from.

### Desktop app (Linux)

The Linux app carries **FFmpeg 9.1 (`ffmpeg`, `ffprobe`)**, built inside a
pinned `ubuntu:22.04` container by `desktop/scripts/build-ffmpeg-linux.sh`, so
the binaries need glibc 2.35 or newer. It is the same LGPL build as on the
other platforms — made without `--enable-gpl`, so it contains no x264 — and
H.264 is encoded by **VAAPI** on Intel and AMD GPUs or by **NVENC** on NVIDIA,
so the binaries are licensed **LGPL-3.0-or-later**. TLS uses a statically
linked **OpenSSL 3.5.9** (Apache-2.0), whose licence and notice ship beside the
binaries as on macOS. **libva** and **libdrm** are linked dynamically from the
system, because they have to match the installed GPU driver, and NVIDIA's
encoder interface is loaded at run time from the driver, so nothing links to
it. As on the other platforms, every release attaches the exact source
archives (`ffmpeg-*.tar.xz`, `openssl-*.tar.gz` and the nv-codec-headers
tarball) the binaries were built from.

### Why the desktop FFmpeg is LGPL and not GPL

A GPL build with x264 would be a software fallback when VideoToolbox fails.
Shipping it would put every release under the obligation to carry or offer the
complete corresponding source of FFmpeg and x264. The LGPL build avoids GPL
code altogether, and on Apple Silicon VideoToolbox is always present.

The price: with the bundled FFmpeg, a transcode has no software encoder to fall
back to. The server detects that and keeps the hardware path on, instead of
switching it off after two failures. Remux and direct play are unaffected.
Windows uses NVENC or Media Foundation. On Linux, Settings can select a
system FFmpeg built with libx264 when available; that copy is supplied by the
user's distribution rather than bundled with the app.

## Apps for Apple TV, iPhone and iPad

The apps open MKV and similar files with these parts, each unchanged and at the version named here:

| Part | Licence | Source |
| --- | --- | --- |
| **AetherEngine 7.87.0** | LGPL-3.0 with an exception for app stores | [tag 7.87.0](https://github.com/superuser404notfound/AetherEngine/tree/7.87.0) |
| **FFmpeg 9.1**, as FFmpegBuild 4.4.0 | LGPL-2.1-or-later, built without `--enable-gpl` | [tag 4.4.0](https://github.com/superuser404notfound/FFmpegBuild/tree/4.4.0), with the build script and the patches |
| dav1d, zimg and libzvbi, in the same build | BSD-2-Clause, WTFPL, LGPL-2.0-or-later (`ure.c` MIT) | The same tag |
| LibDovi 2.3.0 | MIT | [tag 2.3.0](https://github.com/superuser404notfound/LibDovi/tree/2.3.0) |
| SMBClient 0.3.1 | MIT | [tag 0.3.1](https://github.com/kishikawakatsumi/SMBClient/tree/0.3.1) |

- FFmpeg and its libraries are dynamic frameworks in the `Frameworks` folder of the app.
- AetherEngine is linked into the app. The app's whole source is in this repository, so anyone can
  build it again with a changed engine: point `apple-direct/Package.swift` at the changed copy.
- All the licence texts are inside the app, in `licences.txt` of `OfflineDirect_OfflineDirect.bundle`.
  The file is `apple-direct/Sources/OfflineDirect/Resources/licences.txt`.
- If a source above is no longer obtainable, open an issue and we will provide it.
- If a fault in the engine is not fixed there, a fork of our own is possible under the same licence.
  Its source then has to be public and named here instead.
- A new version of the engine needs this table and `licences.txt` checked again. Security fixes of
  its FFmpeg come only with a new version of the engine.

## Web interface

The browser interface bundles React, React DOM and Scheduler (MIT),
lucide-react (ISC), hls.js and Shaka Player (Apache-2.0) and the worker of JASSUB, which draws
styled subtitles. The build writes their full
licence texts to `third-party-licenses.txt` next to `index.html`. It is served
by every install at `/third-party-licenses.txt`, and it is inside the image and
the desktop app.

`web/scripts/third-party-licenses.mjs` generates it from the production
dependencies as they are installed, following them transitively. It fails the
build when a package ships no licence file, so a new dependency cannot slip in
without one.

### The styled subtitle renderer

JASSUB 2.5.38 is MIT-licensed, but its two `.wasm` files contain other
libraries: **libass** (ISC), **FriBidi** (LGPL-2.1-or-later), **FreeType** (used
under the FreeType License), **HarfBuzz** (MIT-Modern-Variant), **Brotli** (MIT)
and the Emscripten runtime. **Liberation Sans 2.00.5** (SIL OFL 1.1) comes with
it as the fallback font. `web/licences/jassub.txt` holds all the texts, and the
build copies it into `third-party-licenses.txt`.

- The files are served unmodified, each on its own
  (`assets/jassub-worker*.wasm` and the `.js` beside it), so a rebuilt FriBidi or
  a whole other build can take their place.
- **Corresponding source:** <https://github.com/ThaUnknown/jassub> at commit
  `fe37d397b19d328d549844f892f40aed3e5a4a9e`. Its submodules name the exact
  revisions of the libraries, and its Dockerfile and Makefile rebuild the files.
  If that is no longer obtainable, open an issue and we will provide the source.
- Only the worker is bundled. The package also depends on `rvfc-polyfill`
  (GPL-3.0), `throughput` and `lfa-ponyfill`; none of them is part of the
  interface, and importing `jassub` itself instead of its worker would add the
  first. `lfa-ponyfill` asks Google for a list of fonts when it is installed, so
  its install script is denied in `package.json`.
- A new version of JASSUB needs its contents checked again: the build stops until
  `web/scripts/third-party-licenses.mjs` names that version.

## Checking a release

Before a release that changes what is bundled:

- look at `/third-party-licenses.txt` in the build;
- run `ffmpeg -L` and `dpkg -l ffmpeg 'libx264*' 'libx265*'` in the image;
- check that the desktop `.app` has `LICENSE.electron.txt` and
  `LICENSES.chromium.html` in `Contents/Resources`;
- check that it has `ffmpeg/` with `BUILDINFO.txt` and `licenses/`, and that the
  release carries the `ffmpeg-*` and `openssl-*` source archives.

`npm run smoke:packaged -w desktop` checks the FFmpeg part: the binary is an LGPL
build, its licence files are there, and the local backend really ran it.

This page describes how the project is put together. It is not legal advice.
