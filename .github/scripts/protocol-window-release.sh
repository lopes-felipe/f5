#!/usr/bin/env bash
# Prints the newest release tag whose protocol is the oldest one this checkout still supports
# on the given side ("server" or "client"), or nothing when the window holds only the current
# protocol. Older releases that predate the window are skipped: they only accept exact matches.
set -euo pipefail
side="$1"
protocol_of() { sed -n 's/^export const F5_PROTOCOL_VERSION = \([0-9]*\);$/\1/p' <<<"$1"; }
current=$(protocol_of "$(cat packages/contracts/src/protocol.ts)")
floor_name=$([ "$side" = server ] && echo F5_PROTOCOL_MIN_SERVER || echo F5_PROTOCOL_MIN_CLIENT)
floor=$(sed -n "s/^export const $floor_name = \([0-9]*\);$/\1/p" packages/contracts/src/protocol.ts)
if [ -z "$floor" ] || [ "$floor" -ge "$current" ]; then exit 0; fi
for tag in $(git tag --list 'v*' --sort=-creatordate); do
  source=$(git show "$tag:packages/contracts/src/protocol.ts" 2>/dev/null) || continue
  grep -q 'F5_PROTOCOL_MIN_CLIENT' <<<"$source" || continue
  version=$(protocol_of "$source")
  if [ -n "$version" ] && [ "$version" -ge "$floor" ] && [ "$version" -lt "$current" ]; then
    echo "$tag"
    exit 0
  fi
done
