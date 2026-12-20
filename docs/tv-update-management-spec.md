# Android TV updates in the existing device list

Proposal for review against main at 883ca2f1. No runtime changes. Deliver the numbered slices separately. Start with the first two before adding background work.

A viewer should be able to leave a film and get the next compatible release without losing playback or settings. An administrator should be able to tell which version actually ran, when the TV last checked and what, if anything, the viewer must do. A sleeping TV can catch up when it returns. There is no overnight deadline.

## What the code does today

| Path | Observation | Consequence |
| --- | --- | --- |
| [DeviceRegistry](../server/src/devices.ts), [API middleware](../server/src/index.ts), [device routes](../server/src/routes/signed-in-devices.ts) | GET /api/auth/me identifies a row. Other calls refresh recent activity. The key can survive session rotation and profile changes. A remembered account can have a synthetic row. | Extend the existing row. Never match by IP, model or account name. Recent activity covers five minutes and does not establish reachability. |
| [DeviceList](../web/src/DeviceList.tsx) | Account and administrator lists already share rendering. Playback is derived from session owners and media reads. | Reuse both views. The local player must make the final decision about installing. |
| [AppRoot](../android-tv/app/src/main/java/cz/stremiooffline/tv/ui/AppRoot.kt) and [policy](../android-tv/app/src/main/java/cz/stremiooffline/tv/update/UpdatePolicy.kt) | Sign-in or a changed API forces a check. Resume checks after 30 minutes. The exact server version selects a GitHub release. | This is a throttle. No independent timer runs while the app stays open or closed. A newer GitHub release alone is insufficient. |
| [AppUpdater](../android-tv/app/src/main/java/cz/stremiooffline/tv/update/AppUpdater.kt) | refresh records the attempt before querying. Exceptions return without a check result. Invalid versions and no upgrade both yield a null target. Current also appears during recovery. | A failed lookup can remain invisible. An invalid version can discard a prepared update. Do not report Current as proof of a successful check. |
| AppUpdater.onStop, onScreenOff, markReady and scheduleCommit | A safe exit only schedules installation if Ready already exists. Finishing the download later publishes Ready without rechecking the exit. | A viewer who leaves during download can miss that installation opportunity. Process suspension can also interrupt the three-second delay. |
| [Installer](../android-tv/app/src/main/java/cz/stremiooffline/tv/update/ApkInstaller.kt) and [APK checks](../android-tv/app/src/main/java/cz/stremiooffline/tv/update/ApkCheck.kt) | API 31+ requests a silent install. Android can still require confirmation. If either signer set is empty the current precheck skips comparison. | Separate eligibility from outcome. Keep Android's installer checks and require verifiable signers before staging. |

## 1. Make one TV reliable and diagnosable

Own the state in the existing AppUpdater. Keep the current server version policy, release URL, package name, 100 MiB cap, automatic update switch and manual install. Never install a lower version. Avoid a second updater for this package.

- Keep last attempt, last successful check, observed server version and failure reason separately. Start unknown. A timeout, malformed version or unavailable server leaves the last good target intact but blocks automatic commit until reconfirmed. Show a local Check now action to bypass the time throttle once, with one request in flight. Updates off cancels pending automatic work and prevents new downloads.
- Scope results, retry state and staged sessions to the selected server and target. Invalidate old callbacks on a server change or sign-out. Revalidate recovered sessions before installation. If the server now matches or trails the installed version, discard obsolete staging. On a new target reset its offer and retry windows. Avoid prompting again for the same target within 24 hours.
- Keep a transient eligible-exit flag for the current foreground visit. Set it at the existing safe leave or screen-off event even while downloading. Reevaluate on that event and when staging completes. Clear on resume, dreaming, playback, account or server change, disable and process death. Never infer a safe exit from a newly created process. Preserve the existing player release policy.
- Serialize manual and automatic commits. At the end of the three-second grace period check the same target, session, eligibility, no active playback, no visible activity, no screensaver and no competing install. A missing session returns to staging. Never commit twice. Once committed, reconcile through the installer callback or next launch.
- On API 26+ consult canRequestPackageInstalls(). Offer the corresponding Android settings from an explicit viewer action and recheck on return. On API 24–30 offer confirmation. On 31+ try silently only when eligible. Pending user action always becomes a visible next step on Home or Settings. Never launch confirmation from the background. Do not share raw installer messages.
- Treat missing, unreadable or mismatched signing details as verification failures. Do not retry the same invalid artifact on a timer. Plan signing key rotation separately. Use bounded retries for transient errors, for example 15 minutes, one hour and six hours, at the next eligible check. Distinguish an unpublished asset, storage shortage, interruption and rejection. Remove partial files and abandoned sessions. Reconcile a lost success callback with the version running on next start.

**Proof.** Add deterministic clock and fake installer tests for both event orders, return during grace, a film still playing, dreaming, toggle off, server change during fetch, invalid version, missing signers, process death, duplicate clicks, denied permission, API 30 confirmation and API 31 pending confirmation. Verify each failure survives restart with the correct reason. Test exact, newer and older installed versions. Update [the installation guide](install-android-tv.md) to avoid promising confirmation only once.

## 2. Report progress through the existing device registry

Ship optional server support before the reporting client. Extend DeviceRow, StoredRow, DeviceView, the existing SQLite read and upsert, and [migrations](../server/src/storage/migrations.ts) with a nullable, validated snapshot. Keep the same memory-only behaviour if persistence is unavailable. Reuse the current device ID and lifetime. Keep one snapshot per real row. No second registration, hardware identifier or background heartbeat.

### Proposed wire contract

On the existing authenticated GET /api/auth/me send an optional X-TV-Update header containing a base64url encoded UTF-8 JSON snapshot, capped at 2 KiB encoded. Follow the X-Device-Name pattern in [ApiClient](../android-tv/app/src/main/java/cz/stremiooffline/tv/data/ApiClient.kt). Send the current snapshot at identification. Start with this path alone for the version inventory. For changes within the same visit, use an optional authenticated PUT /api/auth/devices/current/tv-update with the same JSON body, 2 KiB limit and 204 response. Advertise support on /api/auth/me before using PUT. Keep older servers working without that endpoint.

Example for an illustrative TV awaiting confirmation:

```json
{
  "schema": 1,
  "model": "TPM191E",
  "sdk": 31,
  "installed": "0.7.282",
  "enabled": true,
  "installPermission": "allowed",
  "attemptedAt": 1797710399000,
  "checkedAt": 1797710400000,
  "check": "ok",
  "target": "0.7.283",
  "phase": "confirmation",
  "failure": null
}
```

- Bound model to 80 printable characters, SDK to a positive integer and versions to the existing release parser. Use nullable timestamps in epoch milliseconds. checkedAt is the last successful lookup. Add a nullable attemptedAt for the latest attempt. The server stamps reportedAt. Treat client times and versions as claims. Do not use the report for authorization or selecting an installer.
- Check values are unknown, ok, unavailable and invalid. Installation phases are off, idle, downloading, ready, installing, confirmation and failed. Permission values are unknown, allowed and blocked. Allow only enumerated failure codes such as unpublished, network, storage, verification, cancelled and install. No URLs, account names, stack traces, cookies, file paths or viewing data in the payload.
- Bind writes only to the authenticated session via deviceKeyOf. Never accept a device ID in the body. PUT updates only an existing live row matching its current owner and session. Skip the generic devices.observe middleware for this PUT. Check ownership before observation can move a row. Reject revoked sessions. Prevent delayed writes after a profile switch. Clear the snapshot on owner change in both observe and adopt, and remove it with the row. Never copy it to remembered-only entries. Preserve existing child, restricted and administrator boundaries. Review route allow-lists explicitly. If a mode disallows PUT, continue with identification only.
- Take the identification snapshot at dispatch time. Serialize identification and report writes per session, coalesce rapid changes and discard delayed responses after a session change. Send on meaningful transitions and the next identification after a failed send. Do not poll, renew an expired session or delay playback or installation for reporting. Exclude report-only traffic from recent viewer activity. Ignore missing or malformed optional headers without breaking login. Reject malformed PUTs. Avoid logging the header.
- Compare the running version with the server on read. A new matching report confirms the observed version, even if Android killed the installer process. An installer callback alone cannot prove the next launch. A report predating the latest release only describes the last visit. No report means unknown, including older clients. If an identified TV stops sending reports, show previous data only as a dated observation. Never describe a stale installing phase as ongoing work without its timestamp.

### What the administrator sees

Extend Settings → Users → account → Devices and the existing own-device list. Use the existing device title, network location, playing indicator, rename and sign-out controls. Add a compact second line for reporting TVs and an expandable detail following [UI conventions](ui-conventions.md). Translate via the existing catalogues. Keep other clients unchanged.

| Example row | Detail and next action |
| --- | --- |
| Philips · 0.7.282 → 0.7.283 · Ready | Last report and last check. Leave the app after playback. |
| Shield · 0.7.282 · Confirmation needed | Open Settings on the TV to confirm. |
| Xiaomi · Version unknown | Wait for a compatible client to report. |
| TV · 0.7.283 · Check failed | Show the last successful check and retry guidance independently of the installed version. |

Show updates off, permission needed, waiting for publication and verification failed distinctly. Do not label an inactive device offline. Defer a cross-account administrator view until the per-account flow works. If added, reuse authorized live rows, omit remembered entries and group by current registry identity only.

**Proof.** Test old database migration, restart, memory fallback, malformed and oversized input, old client and server combinations, successive profiles, revoked and renewed sessions, stale PUT, restricted mode, child visibility, remembered entries, administrator access and unchanged playback indicators. Test that a failed report cannot break sign-in or playback. Cover every row state in DeviceList tests and run a browser flow for an administrator and an ordinary account.

## 3. Add background checks only if visits miss releases

Measure two successive releases first. If TVs repeatedly miss checks during long visits, add a foreground check while signed in using the same single-flight policy. If devices also miss releases between visits, evaluate one unique periodic WorkManager job with network and sufficient storage constraints, initially every six hours. Cancel on sign-out, server change or opt-out. Require an existing valid session. Verify the request does not renew the session or mark a viewer active before enabling the worker. Skip if no safe auth path exists. Reuse verification and staging. Background work alone does not grant permission to commit. Recheck on resume regardless of missed schedules. Keep updates functional without the worker.

[Android periodic work](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work) can be delayed or skipped. [PackageInstaller](https://developer.android.com/reference/android/content/pm/PackageInstaller.SessionParams#setRequireUserAction(int)) can require interaction even after a silent request. Neither guarantees an install while powered down.

## Release gate and handoff

1. Implement slice 1 with regression tests first. Keep server API and release publishing unchanged.
2. Implement slice 2 as server and web support, then TV reporting. Verify compatibility in both upgrade orders. Run the repository checks for each shipping change and keep the design separate from shipping version bumps.
3. On Philips API 31, test two signed upgrades after initial authorization, leaving before and after the download completes. On Shield and Xiaomi record the actual SDK first. For API 30 and below expect one guided confirmation per release. Test a sleeping device that reconnects, expired login, low space, a release published late, server rollback and ongoing playback. Confirm settings and login survive. Record installed version on the next launch, time to catch up, reason for any delay and number of prompts. A TV with no observed visit remains unmeasured.
4. Pass when each eligible test TV with permission and a verified download runs the target after a safe exit and subsequent launch, or displays a specific actionable reason. Require zero interrupted playbacks, unintended downgrades and cross-account disclosures. Disable background work first if it regresses behaviour. Optional reporting can be withdrawn independently of local updates.
5. Consider a separate ADB proposal only if measured devices still require repeated manual confirmation and unattended updates are necessary. Lack of power or network access alone does not justify ADB. No debugging access, remote install command, server APK mirror or new network listener ships in these slices.
