#!/bin/bash
# Builds an Apple app for TestFlight: testflight.sh ios|tvos [archive]
# `archive` stops before signing and sending and needs no account. Otherwise it takes from the environment
# APPLE_TEAM_ID, APPLE_API_KEY_ID, APPLE_API_ISSUER_ID and APPLE_API_KEY_PATH, the App Store Connect key.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
case "${1:-}" in
  ios) project=ios platform=iOS ;;
  tvos) project=apple-tv platform=tvOS ;;
  *) echo "usage: testflight.sh ios|tvos [archive]" >&2; exit 2 ;;
esac
out=${TESTFLIGHT_OUT:-$(mktemp -d)}/$1
version=$(node -p "require('$root/package.json').version")
# TestFlight takes only a number higher than the last one of the same version.
number=$(date -u +%Y%m%d%H%M)

rm -rf "$out"
mkdir -p "$out"
echo "Building $platform $version ($number)"
# The signature is added on export, so building needs neither a certificate nor a registered device.
xcodebuild -project "$root/$project/StremioOffline.xcodeproj" -scheme StremioOffline -configuration Release \
  -destination "generic/platform=$platform" -archivePath "$out/app.xcarchive" -derivedDataPath "$out/build" -quiet \
  MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="$number" CODE_SIGNING_ALLOWED=NO archive
[ "${2:-}" = archive ] && { echo "$out/app.xcarchive"; exit 0; }

cat > "$out/options.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>method</key><string>app-store-connect</string>
<key>destination</key><string>upload</string>
<key>signingStyle</key><string>automatic</string>
<key>teamID</key><string>${APPLE_TEAM_ID:?}</string>
<key>testFlightInternalTestingOnly</key><true/>
<key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath "$out/app.xcarchive" -exportPath "$out/export" -exportOptionsPlist "$out/options.plist" \
  -allowProvisioningUpdates -authenticationKeyPath "${APPLE_API_KEY_PATH:?}" \
  -authenticationKeyID "${APPLE_API_KEY_ID:?}" -authenticationKeyIssuerID "${APPLE_API_ISSUER_ID:?}"
echo "Sent $platform $version ($number)"
