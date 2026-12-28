#!/bin/sh
# Puts the built web into the app, which shows it from the device when the server is not there.
set -e
from="$SRCROOT/../web/dist"; to="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/web"
if [ ! -f "$from/index.html" ]; then
  [ "$CONFIGURATION" = Debug ] && { echo "warning: web/dist is missing, run npm run build; the app will have no pages of its own"; exit 0; }
  echo "error: web/dist is missing, run npm run build"; exit 1
fi
rsync -a --delete --exclude "*.br" --exclude "*.gz" --exclude "*.map" --exclude sw.js "$from/" "$to/"
