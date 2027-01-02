# Native Mac app

A Mac app in Swift that is to take the place of the Electron one on the Mac. It is a **preview**: it is called
*Stremio Offline Preview*, has a data folder of its own and never writes into the folder of the
[desktop app](../desktop/README.md), so both can be installed. Nothing is released yet. Why it exists and
what comes next is in [docs/mac-app-spec.md](../docs/mac-app-spec.md).

It can do two things:

- **This Mac**: runs the same server as the desktop app and the Docker image, under a plain Node, and shows its web.
- **A server elsewhere**: shows the web of a NAS or another computer, and **keeps films on the Mac**, as the
  [iPhone and iPad app](../docs/ios-app-spec.md#the-pocket) does. Without the server the kept films open by themselves, and
  what was watched is sent back when the server answers again.

It needs a Mac with Apple silicon and macOS 14.4.

## Building

Needs Xcode 27 and Node 26.

```bash
npm ci
npm ci --prefix desktop
SIGN="Apple Development" mac/build.sh
```

The first run also downloads Node, checks its sum and builds FFmpeg, which takes several minutes. The app is then in
`mac/build/Build/Products/Release`.

Sign it even for yourself. The sign-in to a server lies in the keychain, and macOS knows an app by its signature. An
app that is not signed is a stranger after every build, and macOS asks for the keychain password each time.

In a debug build `STREMIO_OFFLINE_DATA` names another data folder.

## What is where

| Folder | What it does |
| --- | --- |
| `App/Shell` | Windows, menus, choosing the server, the app's own pages (`web/src/desktop`) and the page of this Mac's server |
| `App/Remote` | A server elsewhere and the films kept from it |
| `App/Web` | Dialogs, file panels and saving files for a page |
| `Desk` | The package with the rules: saved servers, settings, folders for downloads, starting and stopping the server |
| `Server/boot.mjs` | Loads the server under a plain Node and ends it when the app is gone |
| `../ios/App`, `../ios/Phone`, `../apple-core` | Sign-in, the bridge to the page and the kept films, shared with the phone |

The rules in `Desk` and `App/Shell` are those of `desktop/src`. A change of one belongs in the other too, as long as Windows and
Linux stay on Electron.

## Tests

```bash
swift test --package-path mac/Desk
node --test mac/Server/boot.test.mjs
```
