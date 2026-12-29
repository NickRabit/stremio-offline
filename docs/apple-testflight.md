# TestFlight for the Apple apps

Every release tag can send the apps for iPhone, iPad and Apple TV to TestFlight, and the devices then
update by themselves. It needs a paid Apple developer account. Without the four secrets below the
workflow passes and sends nothing.

Builds are marked for internal testing only: they go to people with a role in the App Store Connect
account, not to the public and not to the App Store. A build works for 90 days, so a release at least
that often keeps the apps alive.

## Once

1. In [App Store Connect](https://appstoreconnect.apple.com), Apps, add two apps. Any free name will do;
   the name under the icon comes from the app.

   | Platform | Bundle ID | SKU |
   | --- | --- | --- |
   | iOS | `cz.stremiooffline.phone` | `stremio-offline-phone` |
   | tvOS | `cz.stremiooffline.appletv` | `stremio-offline-appletv` |

   A bundle ID missing from the list is registered first in the developer account under
   Identifiers, as an explicit App ID.
2. In each app, TestFlight, Internal Testing: add a group with automatic distribution and add yourself.
3. Users and Access, Integrations, Team Keys: make a key with the Admin role, which signing without a
   certificate on the builder needs. The file can be downloaded only once.
4. Store it in the repository's secrets, with the file itself read from disk:

   ```bash
   gh secret set APPLE_API_KEY < ~/Downloads/AuthKey_XXXXXXXXXX.p8
   gh secret set APPLE_API_KEY_ID
   gh secret set APPLE_API_ISSUER_ID
   gh secret set APPLE_TEAM_ID
   ```

5. On each device install TestFlight, accept the invitation and leave automatic updates on.

## Sending

Every pull request that touches the apps already builds both of them without a signature
([`apple.yml`](../.github/workflows/apple.yml)), so a build that cannot be made shows before the release.

- A tag `vX.Y.Z` starts [the workflow](../.github/workflows/testflight.yml). It sends the app for iPhone
  and iPad first and the one for Apple TV after it, both from one of GitHub's Macs, because a second
  one is often not free. Together it takes about a quarter of an hour once a Mac is found. When none
  is, [another workflow](../.github/workflows/retry-lost-runners.yml) starts it again by itself.
- If one app fails, the other is still sent and the run ends as failed. The names of the steps say
  which one it was. To send only that one, start the workflow by hand:

  ```bash
  gh workflow run testflight.yml --ref main -f tag=vX.Y.Z -f app=ios
  ```

  `app` is `ios`, `tvos` or `both`; without it both are sent. The same choice is on the Actions page
  under Run workflow. "Re-run jobs" on the failed run repeats what that run was started for, so after
  a tag it sends both apps again. That does no harm, TestFlight only gets one more build of the app
  it already has.
- The run writes the key to a file only after the web is built and removes it at the end, even after
  a failure.
- `scripts/testflight.sh ios|tvos` does the same on a Mac, with the key's details in the environment.
- `scripts/testflight.sh ios|tvos archive` only builds, without an account.

An app installed from Xcode and the one from TestFlight are the same app to the device: installing one
replaces the other and keeps its data.
