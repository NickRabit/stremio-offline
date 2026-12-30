#!/bin/sh
# walk.sh DEVICE_ID DERIVED_DATA OUT_FOLDER [TEST] ; ATV_SERVER and ATV_COOKIES as for bench. Build first with build-for-testing.
set -u
here=$(cd "$(dirname "$0")/.." && pwd); result="$3/walk-$(date +%H%M%S).xcresult"
TEST_RUNNER_ATV_SERVER=$ATV_SERVER TEST_RUNNER_ATV_COOKIES=$(cat "$ATV_COOKIES") xcodebuild -project "$here/app/StremioTrial.xcodeproj" -scheme StremioTrial -destination "id=$1" -derivedDataPath "$2" \
  -resultBundlePath "$result" -only-testing:"Walk/TrialWalk${4:+/$4}" test-without-building 2>&1 | grep -E "SHOWN|error:|Test Case.*(passed|failed)|TEST "
rm -rf "$3/pictures"; xcrun xcresulttool export attachments --path "$result" --output-path "$3/pictures" >/dev/null
