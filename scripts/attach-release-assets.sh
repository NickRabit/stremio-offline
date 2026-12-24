#!/usr/bin/env bash
# Attaches files to the release named by GITHUB_REF_NAME, one at a time. A rerun never replaces
# what was published: a name the release already carries is skipped when it holds the same bytes,
# and fails the job when it does not, because SHA256SUMS and the attestations describe the files
# given here. An upload GitHub broke off leaves an unusable asset, which is deleted. A failed
# upload counts as done when the release carries the file afterwards, and is tried once more
# otherwise.
set -euo pipefail

sha256_of() {
  if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

# Succeeds when the release carries this file, fails when it has no such name, and stops the
# script when the name is taken by something else.
has_asset() {
  local assets published state
  assets="$(gh release view "${GITHUB_REF_NAME}" --json assets --jq '.assets[] | "\(.name) \(.state) \(.digest)"')" || exit 1
  read -r state published <<< "$(printf '%s\n' "$assets" | awk -v name="$1" '$1 == name { print $2, $3 }')" || true
  if [ -z "$state" ]; then return 1; fi
  if [ "$state" != uploaded ]; then
    echo "removing the unfinished upload of $1"
    gh release delete-asset "${GITHUB_REF_NAME}" "$1" --yes || exit 1
    return 1
  fi
  if [ "$published" != "sha256:$2" ]; then
    echo "::error::the release already carries a different $1 ($published, expected sha256:$2)" >&2
    exit 1
  fi
}

seen=" "
for file in "$@"; do
  name="$(basename "$file")"
  # Several package jobs stage the same source archives; the checksum step proved them identical.
  case "$seen" in *" $name "*) continue ;; esac
  seen="$seen$name "
  digest="$(sha256_of "$file")"
  if has_asset "$name" "$digest"; then
    echo "the release already carries $name"
    continue
  fi
  for attempt in 1 2; do
    if gh release upload "${GITHUB_REF_NAME}" "$file" 2>"${RUNNER_TEMP:-/tmp}/asset-upload.err"; then
      echo "attached $name"
      break
    fi
    sleep "${ATTACH_RETRY_SECONDS:-5}"
    if has_asset "$name" "$digest"; then
      echo "the release carries $name after all"
      break
    fi
    cat "${RUNNER_TEMP:-/tmp}/asset-upload.err" >&2
    if [ "$attempt" -eq 2 ]; then exit 1; fi
  done
done
