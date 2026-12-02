#!/usr/bin/env bash
# Prints the release tag that exercises the oldest protocol this checkout still supports on the
# given side ("server" or "client"): the lowest window-aware protocol at or above the floor, and
# the newest tag at that protocol. Prints nothing when the window holds only the current
# protocol. Releases that predate the window are skipped: they only accept exact matches.
set -euo pipefail
side="${1:-}"
case "$side" in
  server) floor_name=F5_PROTOCOL_MIN_SERVER ;;
  client) floor_name=F5_PROTOCOL_MIN_CLIENT ;;
  *)
    echo "usage: $0 server|client" >&2
    exit 2
    ;;
esac
protocol_of() { sed -n 's/^export const F5_PROTOCOL_VERSION = \([0-9]*\);$/\1/p' <<<"$1"; }
current=$(protocol_of "$(cat packages/contracts/src/protocol.ts)")
floor=$(sed -n "s/^export const $floor_name = \([0-9]*\);$/\1/p" packages/contracts/src/protocol.ts)
if [ -z "$current" ] || [ -z "$floor" ]; then
  echo "Could not read the protocol constants." >&2
  exit 1
fi
if [ "$floor" -ge "$current" ]; then exit 0; fi
best_version=""
best_tag=""
# Newest first, so the first tag seen at a protocol is the newest one at it.
for tag in $(git tag --list 'v*' --sort=-creatordate); do
  source=$(git show "$tag:packages/contracts/src/protocol.ts" 2>/dev/null) || continue
  grep -q 'F5_PROTOCOL_MIN_CLIENT' <<<"$source" || continue
  version=$(protocol_of "$source")
  [ -n "$version" ] || continue
  if [ "$version" -ge "$floor" ] && [ "$version" -lt "$current" ]; then
    if [ -z "$best_version" ] || [ "$version" -lt "$best_version" ]; then
      best_version="$version"
      best_tag="$tag"
    fi
  fi
done
if [ -n "$best_tag" ]; then echo "$best_tag"; fi
