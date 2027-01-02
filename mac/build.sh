#!/bin/bash
# Makes the Mac app with everything inside it: the web, the server, Node and FFmpeg.
#   mac/build.sh            the app to try, in mac/build/Build/Products/Release
#   SIGN="Apple Development" mac/build.sh   signed, so that macOS remembers what it was allowed
# Node and FFmpeg are not made again when the right ones are there.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$here/.."

node_version=26.15.1
node_sum=61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515

if [ "$("$here/parts/node" --version 2>/dev/null || true)" != "v$node_version" ]; then
  work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
  name="node-v$node_version-darwin-arm64"
  curl -fsSL -o "$work/node.tar.gz" "https://nodejs.org/dist/v$node_version/$name.tar.gz"
  echo "$node_sum  $work/node.tar.gz" | shasum -a 256 -c -
  tar -xzf "$work/node.tar.gz" -C "$work"
  mkdir -p "$here/parts"; cp "$work/$name/bin/node" "$here/parts/node"
fi
# Does nothing when the one that is there was made the same way.
npm run build:ffmpeg --prefix "$root/desktop"
mkdir -p "$here/parts"; rsync -a --delete "$root/desktop/ffmpeg/" "$here/parts/ffmpeg/"
npm run build --prefix "$root"
npm run build --prefix "$root/desktop"
npm run build:renderer --prefix "$root/desktop"
npm run stage:local-backend --prefix "$root/desktop"

sign=()
if [ -n "${SIGN:-}" ]; then
  team="$(security find-certificate -c "$SIGN" -p | openssl x509 -noout -subject -nameopt multiline | sed -n 's/ *organizationalUnitName *= //p')"
  sign=(CODE_SIGN_IDENTITY="$SIGN" DEVELOPMENT_TEAM="$team")
fi
xcodebuild -project "$here/StremioOfflineMac.xcodeproj" -scheme StremioOfflineMac -configuration Release -derivedDataPath "$here/build" ${sign[@]+"${sign[@]}"} -quiet build
echo "$here/build/Build/Products/Release/Stremio Offline Preview.app"
