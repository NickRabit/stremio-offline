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
checks when the app starts or returns to the foreground, subject to a minimum
interval saved on each TV. Under **Settings → Update check interval**, press OK
to cycle through 30 minutes, 1 day (default), 3 days, 7 days and 14 days.
The interval survives restarts. A new server or sign-in starts a fresh check.
Turning **Automatic updates** back on also checks immediately. A restored APK
can still be validated against the server before automatic installation.

With automatic updates enabled, choose **Settings → Check for updates** to
check immediately.

**Settings → Automatic updates** distinguishes an unreachable server from an invalid
version, a missing release file, insufficient space, a failed download and an
unverified APK. A successful version check alone does not mean an update was
installed. Transient failures retry on a subsequent eligible check after an
hour, then after six hours. Verification failures stop automatic retries for that version.

On Android 12 and newer, a check can stage an APK while the app is open.
Automatic installation waits for 15 minutes after leaving the app or one
minute after the screen turns off. Returning cancels the pending attempt.
Waking the screen cancels the screen-off timer. A screensaver alone does
not count as leaving. Manual installation starts immediately.

If Android reclaims the process, WorkManager can recover a staged install
while the screen is off, within 24 hours and only after checking the server
version again. A sleeping TV may not run the job. The next launch checks again.
Diagnostics include the previous installation attempt, time and trigger.

On Android 8 and newer, **Settings → Allow installs from this app on the TV**
is shown while installation permission is blocked, even before an update is
available. Select it, allow **Install unknown apps** for Stremio Offline, then
return to the app. Android may still require confirmation. Android 7–11
requires confirmation for each release. Only choosing **Later** on Home postpones
the offer for the selected interval or one day, whichever is longer, even
if another release arrives. Back closes it without snoozing. A dot on the account
icon marks an update awaiting confirmation. Cancelling
the Android installation dialog keeps the APK and makes the offer available
again on Home. The next install requires your confirmation. Use just one updater
for this package to avoid competing installs.

The [device list](users.md#signed-in-devices) shows the last observed version
after the updated app opens and contacts the server.

### Request an update from the browser

In **Settings → Account → Signed-in devices**, or in the administrator's
device list, select **Request update** beside an Android TV. TV app 0.7.288 or newer receives
the request the next time it opens or returns to the foreground and immediately
checks the server, without waiting for the selected interval or a
failed-download backoff. It still follows the TV's automatic-update switch and
normal installation rules.

Until the TV confirms receipt, the server offers the same request again on its
next contact so a lost response does not drop it. It expires after 24 hours
without confirmation. After confirmation, an unfinished check times out after
one hour. The browser shows whether the request is waiting, awaiting
confirmation, received, finished or timed out. This cannot wake a sleeping
television, install while a film plays, or force confirmation where Android
requires it. A TV on an older client cannot collect the request; update that
TV manually once first.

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
