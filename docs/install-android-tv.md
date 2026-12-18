# Installing the Android TV app

The Android TV app is a remote-first client for a Stremio Offline server you
already run, such as on a NAS. It browses the same Home, Catalog and Library
and plays through the same server. It needs Android TV 7.0 (API 24) or newer,
and it is not in Google Play: the APK is attached to each
[release](https://github.com/NickRabit/stremio-offline/releases), named
`stremio-offline-tv-<version>.apk`.

## Updates

The app updates itself to the server's version from the
`stremio-offline-tv-<version>.apk` file attached to the GitHub release. It
checks when the app starts or comes back to the foreground, and at most every
30 minutes. Turn automatic updates on or off under **Settings → Automatic
updates**.

The first update asks once: Android shows **Install unknown apps** for Stremio
Offline, turn it on and confirm the install. The app offers that update on Home
at most once a day and in Settings.

After that, on Android 12 and newer, the app installs updates on its own when
you leave it or the screen turns off. **Settings → Install version X** installs
one immediately. On Android 7-11, such as an NVIDIA Shield, Android asks for
confirmation every time, so the app keeps offering each update on Home and in
Settings.

Obtainium is no longer needed. If it is already installed, remove Stremio
Offline from it: two updaters managing the same app make Android ask on every
update.

### Alternative: Obtainium

1. Install [Obtainium](https://github.com/ImranR98/Obtainium) on the television.
2. In Obtainium choose **Add app** and enter
   `https://github.com/NickRabit/stremio-offline`.
3. Open the added app's settings and set the **APK filter** to
   `stremio-offline-tv-.*\.apk$`; every release also carries desktop packages.
4. Leave **Include pre-releases** off.
5. Set the update check to roughly **every hour**.

Then open the app and sign in with the server address, the username and the
password of an account on that server.

## With the Downloader app

Most Android TV sets and the NVIDIA Shield can install the **Downloader** app
from Google Play.

1. Allow installs from unknown sources for Downloader: **Settings → Apps →
   Security & restrictions → Unknown sources**, then enable Downloader (the
   exact path differs by set).
2. Install and open Downloader, and enter the address of the APK. Open the
   [latest release](https://github.com/NickRabit/stremio-offline/releases/latest)
   on a phone or computer, note the version, and type:

   ```text
   https://github.com/NickRabit/stremio-offline/releases/latest/download/stremio-offline-tv-<version>.apk
   ```

3. Download it, then open it and confirm the install. Stremio Offline appears
   in the launcher next to the other apps.

## With adb

If a computer shares the network with the television:

```bash
adb connect <tv-ip>:5555        # enable ADB debugging in the developer options first
adb install -r stremio-offline-tv-<version>.apk
```

## Updating

Install the newer APK the same way to update -- the app normally updates itself
(see **Updates** above), or download the file again or run `adb install -r`
with it. Everything signed with the project's release key replaces the previous
install and keeps the saved sign-in and settings.

An install signed with a different key -- a debug build, or a build from
another fork -- cannot be updated over. Android refuses it with a signature
mismatch, and the only way past it is to uninstall the app once and install the
new APK; the next sign-in is needed again.
