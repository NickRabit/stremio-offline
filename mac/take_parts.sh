#!/bin/sh
# Puts into the app what is not compiled with it: the web for kept films, the pages of the app itself, the server,
# Node and FFmpeg. Each comes from its own build; mac/build.sh makes them all.
set -e
root="$SRCROOT/.."; to="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH"
need() {
  [ -e "$1" ] && return 0
  echo "error: $1 is missing, run mac/build.sh"; exit 1
}
run() {
  need "$1"; [ -x "$1" ] && return 0
  echo "error: $1 cannot be run, run mac/build.sh"; exit 1
}
need "$root/web/dist/index.html"
need "$root/desktop/renderer/desktop.html"
need "$root/desktop/runtime/server/dist/index.js"
need "$root/desktop/dist/i18n.js"
run "$SRCROOT/parts/node"
run "$SRCROOT/parts/ffmpeg/ffmpeg"
run "$SRCROOT/parts/ffmpeg/ffprobe"
need "$SRCROOT/parts/ffmpeg/BUILDINFO.txt"
mkdir -p "$to"
rsync -a --delete --exclude "*.br" --exclude "*.gz" --exclude "*.map" --exclude sw.js "$root/web/dist/" "$to/web/"
rsync -a --delete --exclude "*.map" "$root/desktop/renderer/" "$to/shell/"
rsync -a --delete "$root/desktop/runtime/" "$to/runtime/"
rsync -a "$SRCROOT/Server/boot.mjs" "$to/boot.mjs"
rsync -a --delete "$SRCROOT/parts/ffmpeg/" "$to/ffmpeg/"
rsync -a "$SRCROOT/parts/node" "$to/node"
rsync -a "$root/desktop/build/icon.icns" "$to/icon.icns"
"$SRCROOT/parts/node" "$SRCROOT/strings.mjs" "$root/desktop/dist/i18n.js" > "$to/strings.json"
