#!/bin/bash
# Builds, signs and notarises the Mac app of a release on this Mac: release-mac.sh vX.Y.Z
# The result waits in desktop/release/signed/vX.Y.Z to be tried. release-mac.sh vX.Y.Z attach then
# puts those very files on the release.
#
# It needs the Developer ID Application certificate in the keychain, and Apple's notary key stored
# there as the profile "stremio-offline-notary" (see desktop/README.md).
# DRY_RUN=1 signs as nobody and sends nothing to Apple; such a result cannot be attached.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
tag=${1:-}
action=${2:-build}
if [[ ! "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || [[ "$action" != build && "$action" != attach ]]; then
  echo "usage: release-mac.sh vX.Y.Z [attach]" >&2
  exit 2
fi
profile=${NOTARY_PROFILE:-stremio-offline-notary}
name="Stremio-Offline-${tag#v}-arm64"
out="$root/desktop/release/signed/$tag${DRY_RUN:+-dry-run}"
cd "$root"

fail() { echo "release-mac: $*" >&2; exit 1; }

work=$(mktemp -d)
cleanup() {
  if [ -d "$work/volume" ]; then hdiutil detach "$work/volume" -force -quiet || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

# Takes the app out of a finished file the way a downloader gets it, and asks the system about it.
check() {
  local app=$1
  codesign --verify --deep --strict "$app"
  # macOS refuses a dry run marked as a download, with a dialog on the screen.
  if [ -n "${DRY_RUN:-}" ]; then return; fi
  xattr -w com.apple.quarantine "0083;$(printf '%x' "$(date +%s)");Safari;$(uuidgen)" "$app"
  # Without the right certificate electron-builder may take the one for development.
  grep -q '^Authority=Developer ID Application: ' <<< "$(codesign --display --verbose=2 "$app" 2>&1)" || fail "not signed with a Developer ID"
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=4 "$app"
}
check_files() {
  hdiutil attach "$out/$name.dmg" -mountpoint "$work/volume" -nobrowse -noautoopen -quiet
  mkdir -p "$work/dmg" "$work/zip"
  ditto "$work/volume/Stremio Offline.app" "$work/dmg/Stremio Offline.app"
  # A volume the system still looks at must not throw away what Apple has already notarised.
  hdiutil detach "$work/volume" -quiet || hdiutil detach "$work/volume" -force -quiet
  ditto -x -k "$out/$name.zip" "$work/zip"
  check "$work/dmg/Stremio Offline.app"
  check "$work/zip/Stremio Offline.app"
}

if [ "$action" = attach ]; then
  if [ -n "${DRY_RUN:-}" ]; then fail "a dry run is never attached"; fi
  [ -f "$out/$name.dmg" ] || fail "nothing built for $tag yet"
  (cd "$out" && shasum -a 256 --check SHA256SUMS-macos-signed) || fail "the files changed since they were checked"
  check_files
  # The disk image goes last: the app announces a release once it is there.
  GITHUB_REF_NAME="$tag" bash scripts/attach-release-assets.sh "$out"/sources/* "$out/SHA256SUMS-macos-signed" "$out/$name.zip" "$out/$name.dmg"
  gh release view "$tag" --json body --jq .body > "$work/notes.md"
  if ! grep -qF "## Signed app for macOS" "$work/notes.md"; then
    cat >> "$work/notes.md" <<NOTES

## Signed app for macOS

\`$name.dmg\` is signed and notarised by Apple. It opens without the detour through **System Settings** that a file named \`-unsigned\` needs.
NOTES
    gh release edit "$tag" --notes-file "$work/notes.md"
  fi
  exit 0
fi

# What is built is the tag as GitHub has it, on main, and not what this checkout happens to hold.
git fetch --quiet origin main
commit=$(git ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}" | tail -1 | cut -f1)
[ -n "$commit" ] || fail "GitHub has no tag $tag"
git cat-file -e "$commit^{commit}" 2> /dev/null || git fetch --quiet origin "$commit"
git merge-base --is-ancestor "$commit" origin/main || fail "$tag is not on main"
source="$work/source"
git clone --quiet --shared --no-checkout "$root" "$source"
# FFmpeg's build writes this address into the app; a clone would give it the path on this Mac.
git -C "$source" remote set-url origin https://github.com/NickRabit/stremio-offline
git -C "$source" checkout --quiet --detach "$commit"
[ "$(node -p "require('$source/desktop/package.json').version")" = "${tag#v}" ] || fail "$tag carries another version"

# FFmpeg takes minutes to build; its script knows whether this copy is current. The copy comes only from
# here, never from desktop/ffmpeg: it names the revision it was built from, which has to be a public one.
ffmpeg="$root/desktop/release/ffmpeg-of-releases"
if [ -d "$ffmpeg" ]; then ditto "$ffmpeg" "$source/desktop/ffmpeg"; fi

entitlements="$root/desktop/entitlements.mac.plist"
if [ -n "${DRY_RUN:-}" ]; then
  # A signature of nobody belongs to no team, so the app could not load its own frameworks.
  cp "$entitlements" "$work/entitlements.plist"
  entitlements="$work/entitlements.plist"
  /usr/libexec/PlistBuddy -c "Add :com.apple.security.cs.disable-library-validation bool true" "$entitlements"
  signing=(-c.mac.identity=- -c.mac.notarize=false)
else
  xcrun notarytool history --keychain-profile "$profile" > /dev/null || fail "Apple does not accept the notary key \"$profile\""
  signing=(-c.mac.type=distribution -c.mac.notarize=true -c.forceCodeSigning=true)
fi
cd "$source"
npm ci
# Apple may take long over its answer, and the Mac must not fall asleep meanwhile.
env -u APPLE_ID -u APPLE_API_KEY APPLE_KEYCHAIN_PROFILE="$profile" caffeinate -i npm run package:mac:arm64 -w desktop -- \
  "${signing[@]}" "-c.mac.entitlements=$entitlements" "-c.mac.entitlementsInherit=$entitlements"
cd "$root"
rm -rf "$ffmpeg"
ditto "$source/desktop/ffmpeg" "$ffmpeg"

rm -rf "$out"
mkdir -p "$out/sources"
cp "$source/desktop/release/$name.dmg" "$source/desktop/release/$name.zip" "$out/"
cp "$source"/desktop/ffmpeg/sources/* "$out/sources/"
check_files

# The app that is started is the one from the disk image, without the mark of a download: macOS would
# ask about it on the screen.
rm -rf "$source/desktop/release/mac-arm64"
mkdir "$source/desktop/release/mac-arm64"
ditto "$work/dmg/Stremio Offline.app" "$source/desktop/release/mac-arm64/Stremio Offline.app"
xattr -dr com.apple.quarantine "$source/desktop/release/mac-arm64/Stremio Offline.app"
(cd "$source" && npm run verify:fuses -w desktop && npm run smoke:packaged -w desktop)

(cd "$out" && shasum -a 256 "$name.dmg" "$name.zip" > SHA256SUMS-macos-signed)
echo "ready to be tried: $out/$name.dmg"
