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

- A tag `vX.Y.Z` starts [the workflow](../.github/workflows/testflight.yml). It can be started again by
  hand from `main` for a tag that already exists.
- `scripts/testflight.sh ios|tvos` does the same on a Mac, with the key's details in the environment.
- `scripts/testflight.sh ios|tvos archive` only builds, without an account.

An app installed from Xcode and the one from TestFlight are the same app to the device: installing one
replaces the other and keeps its data.
