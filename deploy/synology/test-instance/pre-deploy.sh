#!/bin/sh
#
# Replaces this test instance's data with a fresh copy of the real instance's, right
# before the instance is redeployed. auto-update.sh runs it from the project folder,
# as root, only when a new image is about to be deployed; it can also be run by hand.
#
# Nothing is changed until the copy is complete and its database checks out, so a
# failure leaves the running test instance as it was and the next run tries again.
# The real instance is only read: its database through SQLite's online backup, which
# gives a consistent snapshot while the server keeps writing.
#
# The swap happens while the old container still runs. It keeps the folder it was
# started with, now named data.previous; the redeploy then starts on the new data,
# and the next run deletes data.previous.

set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
[ -f "$HERE/.env" ] && SOURCE_DATA_PATH=${SOURCE_DATA_PATH:-$(sed -n 's/^SOURCE_DATA_PATH=//p' "$HERE/.env" | tail -n 1)}
SOURCE=${SOURCE_DATA_PATH:-}
SQLITE=${SQLITE:-sqlite3}
TARGET="$HERE/data"
INCOMING="$HERE/data.incoming"
PREVIOUS="$HERE/data.previous"

[ -n "$SOURCE" ] || { echo "SOURCE_DATA_PATH is not set in $HERE/.env" >&2; exit 1; }
[ -f "$SOURCE/state.json" ] || { echo "no instance data at $SOURCE" >&2; exit 1; }
[ "$(cd "$SOURCE" && pwd)" != "$TARGET" ] || { echo "the source is this instance's own data" >&2; exit 1; }
owner=$(stat -c '%u:%g' "$SOURCE/state.json")

rm -rf "$INCOMING" "$PREVIOUS"
mkdir "$INCOMING"

# Left out: the database (backed up below), caches that refill on demand, the log, and
# the state that would make the copy resume work the real instance had in progress.
for entry in "$SOURCE"/* "$SOURCE"/.[!.]*; do
	[ -e "$entry" ] || continue
	case "${entry##*/}" in
		application.sqlite|application.sqlite-wal|application.sqlite-shm) ;;
		images|remote-images|title-extras|client-logs|playback|migration-backup) ;;
		app.log|app.log.*|*.cpuprofile) ;;
		library-ops.json|library-rename-intents|library-scan.json) ;;
		*) cp -a --reflink=auto "$entry" "$INCOMING/" ;;
	esac
done

"$SQLITE" -readonly "$SOURCE/application.sqlite" ".backup '$INCOMING/application.sqlite'"
check=$("$SQLITE" "$INCOMING/application.sqlite" "PRAGMA quick_check")
[ "$check" = "ok" ] || { echo "the copied database failed its check: $check" >&2; exit 1; }

chown -R "$owner" "$INCOMING"

if [ -d "$TARGET" ]; then mv "$TARGET" "$PREVIOUS"; fi
if ! mv "$INCOMING" "$TARGET"; then
	[ -d "$PREVIOUS" ] && mv "$PREVIOUS" "$TARGET"
	exit 1
fi
echo "data copied from $SOURCE"
