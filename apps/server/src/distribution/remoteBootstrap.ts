import { createHash } from "node:crypto";

/** Bytes per upload chunk. The bootstrap and the uploader must agree on it. */
export const REMOTE_CHUNK_BYTES = 16 * 1024 * 1024;

/**
 * Sent over SSH as an opaque, content-addressed script. Requires a Linux glibc host.
 *
 * Commands (sizes in bytes, digests SHA-256 hex, MODE is `install` or `stage`):
 * - `status`: platform, installed and staged versions, the last rolled-back version, identity,
 *   glibc, free KiB, base layers.
 * - `chunks SHA SIZE`: indexes of verified chunks already uploaded for SHA, so uploads resume.
 * - `chunk SHA SIZE INDEX DIGEST`: one verified chunk on stdin.
 * - `receive|finish VERSION SHA SIZE MODE`: a full archive from stdin or from chunks.
 * - `fetch VERSION SHA URL SIZE MODE`: a full archive downloaded by the host.
 * - `app VERSION SHA SIZE KEY DIGEST MODE`: an app layer (the archive without `runtime/` and
 *   `node_modules/`) from chunks, hard-linked over base layer KEY. DIGEST names the release
 *   archive the app layer came from.
 *
 * Every full install tries to seed a base layer: hard links to its `runtime/` and
 * `node_modules/` under `layers/KEY`, where KEY is the SHA-256 of the layer recipe version, the
 * target, the Node version and the runtime `bun.lock` (see runtimeLayerKey). Later releases with
 * the same key upload only the app layer. A filesystem that refuses hard links gets no layer.
 * - `apply VERSION auto|now`: activate a staged runtime through the managed launcher. `auto`
 *   first asks the staged runtime whether the host is idle and exits 4 when it is not.
 *
 * Exit codes: 3 when `fetch` cannot download (the caller uploads instead), 4 when an automatic
 * apply finds the host in use, 5 when the host lacks disk space.
 * - `uninstall`.
 *
 * Apart from the chunk size, the script avoids brace expansions, which the template would
 * interpolate.
 */
/**
 * Version of how a release builds `runtime/` and `node_modules/` beyond what `bun.lock` records
 * (native rebuilds, permission fixes, pruning). Raise it when that recipe changes so hosts stop
 * reusing base layers built the old way. Part of every layer key.
 */
export const REMOTE_LAYER_RECIPE = 1;

export const REMOTE_BOOTSTRAP_SCRIPT = String.raw`#!/bin/sh
set -eu
umask 077
export LC_ALL=C
unset TAR_OPTIONS

fail() { printf '%s\n' "$*" >&2; exit 1; }
platform=$(uname -m)
glibc=
[ "$(uname -s)" = Linux ] && glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null) ||
  fail "The remote runtime requires Linux with glibc."
case "$platform" in
  aarch64|arm64) target=linux-arm64 ;;
  x86_64) target=linux-x64 ;;
  *) fail "The remote runtime requires ARM64 or x64." ;;
esac
base=$HOME/.f5
root=$base/remote
cli=$root/cli
run=$root/run
layers=$root/layers
chunk_size=${REMOTE_CHUNK_BYTES}
case "$root" in /*) ;; *) fail "The remote home must be absolute." ;; esac

private_dir() {
  [ ! -L "$1" ] || fail "Remote runtime directories cannot be symbolic links."
  [ -d "$1" ] || mkdir "$1" 2>/dev/null || [ -d "$1" ]
  [ ! -L "$1" ] && [ "$(stat -c '%u %a' "$1")" = "$(id -u) 700" ] ||
    fail "Remote runtime directories must be user-owned and mode 0700."
}
valid_version() {
  case "$1" in *[!0-9A-Za-z.-]*) return 1 ;; esac
  [ "$(printf '%s' "$1" | wc -c)" -le 100 ] &&
    printf '%s\n' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9]+([.-][A-Za-z0-9]+)*)?$'
}
valid_sha() {
  [ "$(printf '%s' "$1" | wc -c)" -eq 64 ] && case "$1" in *[!0-9a-f]*) false ;; *) true ;; esac
}
valid_size() {
  case "$1" in ''|0*|*[!0-9]*) return 1 ;; esac
  [ "$(printf '%s' "$1" | wc -c)" -le 10 ] && [ "$1" -le 1073741824 ]
}
verified() {
  [ "$(wc -c < "$1" | tr -d '[:space:]')" = "$2" ] &&
    [ "$(sha256sum "$1" | cut -d ' ' -f 1)" = "$3" ]
}
json_version() {
  sed -n 's/^.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*$/\1/p' "$1"
}
free_kb() {
  df -Pk "$1" 2>/dev/null | awk 'NR == 2 && $4 ~ /^[0-9]+$/ { print $4 }'
}
status() {
  identity=null
  id_file=$root/state/environment-id
  if [ -f "$id_file" ] && [ ! -L "$id_file" ] && [ "$(wc -c < "$id_file")" -eq 37 ]; then
    value=$(cat "$id_file")
    if printf '%s\n' "$value" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'; then
      identity=\"$value\"
    fi
  fi
  version=null
  if [ -f "$cli/current.json" ]; then
    value=$(json_version "$cli/current.json")
    valid_version "$value" || fail "The installed runtime returned an invalid version."
    version=\"$value\"
  fi
  staged=null
  if [ -f "$cli/staged.json" ] && [ ! -L "$cli/staged.json" ]; then
    value=$(json_version "$cli/staged.json")
    if valid_version "$value" && [ -f "$cli/versions/$value/.install-complete" ]; then
      staged=\"$value\"
    fi
  fi
  rolled_back=null
  if [ -f "$cli/outcome.json" ] && [ ! -L "$cli/outcome.json" ] &&
    grep -q '"rolled-back"' "$cli/outcome.json"; then
    value=$(json_version "$cli/outcome.json")
    if valid_version "$value"; then rolled_back=\"$value\"; fi
  fi
  libc=null
  value=$(printf '%s\n' "$glibc" | sed 's/^glibc //')
  if printf '%s\n' "$value" | grep -Eq '^[0-9]+\.[0-9]+$'; then libc=\"$value\"; fi
  place=$HOME
  [ ! -d "$root" ] || place=$root
  free=$(free_kb "$place")
  [ -n "$free" ] || free=null
  present=
  if [ -d "$layers" ] && [ ! -L "$layers" ]; then
    for entry in "$layers"/*; do
      name=$(basename -- "$entry")
      if valid_sha "$name" && [ -d "$entry" ] && [ ! -L "$entry" ]; then
        [ -z "$present" ] || present="$present,"
        present="$present\"$name\""
      fi
    done
  fi
  printf '{"platform":"%s","version":%s,"environmentId":%s,"glibc":%s,"freeKb":%s,"layers":[%s],"staged":%s,"rolledBack":%s}\n' \
    "$target" "$version" "$identity" "$libc" "$free" "$present" "$staged" "$rolled_back"
}
chunks() {
  valid_sha "$1" && valid_size "$2" || fail "Invalid archive metadata."
  count=$((($2 + chunk_size - 1) / chunk_size))
  upload=$run/upload-$1
  present=
  # An upload older than a week is about to be swept, so it offers nothing to resume.
  if [ -d "$upload" ] && [ ! -L "$upload" ] &&
    [ -z "$(find "$upload" -maxdepth 0 -mtime +7 2>/dev/null)" ]; then
    index=0
    while [ "$index" -lt "$count" ]; do
      if [ -f "$upload/$index" ] && [ ! -L "$upload/$index" ]; then
        present="$present $index"
      fi
      index=$((index + 1))
    done
  fi
  printf '%s\n' "$present"
}
need_space() {
  avail=$(free_kb "$root")
  [ -n "$avail" ] || return 0
  awk -v need="$1" -v avail="$avail" 'BEGIN { exit !(avail * 1024 >= need * 1.1) }' ||
    { printf '%s\n' "The remote host needs about $((($1 * 11 / 10 + 1048575) / 1048576)) MB free under ~/.f5/remote." >&2; exit 5; }
}

action=
[ "$#" -eq 0 ] || action=$1
case "$action" in
  status) [ "$#" -eq 1 ] || fail "Invalid status arguments."; status; exit ;;
  chunks) [ "$#" -eq 3 ] || fail "Invalid chunk listing arguments."; chunks "$2" "$3"; exit ;;
  uninstall) [ "$#" -eq 1 ] || fail "Invalid uninstall arguments." ;;
  apply) [ "$#" -eq 3 ] || fail "Invalid apply arguments." ;;
  chunk|receive|finish) [ "$#" -eq 5 ] || fail "Invalid upload arguments." ;;
  fetch) [ "$#" -eq 6 ] || fail "Invalid fetch arguments." ;;
  app) [ "$#" -eq 7 ] || fail "Invalid app layer arguments." ;;
  *) fail "Unknown remote bootstrap command." ;;
esac

if [ "$action" = uninstall ] && [ ! -e "$root" ] && [ ! -L "$root" ]; then exit; fi
[ ! -L "$base" ] || fail "The F5 home cannot be a symbolic link."
[ -d "$base" ] || mkdir "$base" 2>/dev/null || [ -d "$base" ]
base_owner=$(stat -c '%u' "$base")
base_mode=$(stat -c '%a' "$base")
[ "$base_owner" = "$(id -u)" ] && [ "$((0$base_mode & 022))" -eq 0 ] ||
  fail "The F5 home must be user-owned and protected from writes by others."
private_dir "$root"
private_dir "$run"
# Serialize installs and upload sessions. The installed host command also takes its process lock
# before checking liveness and removing the installation.
exec 9< "$root"
flock -w 30 -x 9 || fail "Another runtime operation is active."
[ -d "$root" ] && [ "$(stat -c '%d:%i' "$root")" = "$(stat -Lc '%d:%i' "/proc/$$/fd/9")" ] ||
  fail "The remote installation changed. Retry the command."
if [ "$action" = uninstall ]; then
  if [ -f "$cli/current.json" ]; then
    exec "$cli/bin/f5" remote-host uninstall
  fi
  [ ! -e "$run/server.json" ] && [ ! -e "$cli/launcher.json" ] ||
    fail "Managed process metadata exists. Verify the remote runtime before uninstalling."
  rm -rf -- "$root"
  exit
fi
# The lock proves no stage is live. An upload stays resumable for a week after its last chunk.
rm -rf -- "$run"/stage.*
find "$run" -mindepth 1 -maxdepth 1 -name 'upload-*' -mtime +7 -exec rm -rf -- {} + 2>/dev/null ||
  true
if [ -f "$cli/current.json" ] && [ ! -f "$cli/launcher.json" ]; then
  fail "Start the managed remote server before changing the runtime."
fi

if [ "$action" = apply ]; then
  version=$2
  valid_version "$version" || fail "Invalid runtime version."
  case "$3" in auto|now) ;; *) fail "Invalid apply mode." ;; esac
  [ -f "$cli/current.json" ] && [ -f "$cli/versions/$version/.install-complete" ] ||
    fail "No staged runtime update exists."
  # An automatic apply restarts the server only when nothing uses it: the staged runtime checks
  # turns, attached devices and terminals right before the handoff.
  if [ "$3" = auto ]; then
    "$cli/versions/$version/f5" remote-host idle 9<&- || exit 4
  fi
  "$cli/versions/$version/f5" update --install-dir "$cli" --staged "$version" 9<&-
  exit
fi

# BusyBox ash may select its tar applet even with GNU tar on PATH.
tar_bin=/usr/bin/tar
[ -x "$tar_bin" ] || tar_bin=/bin/tar
"$tar_bin" --version 2>/dev/null | grep -q 'GNU tar' ||
  fail "Remote runtime installation requires GNU tar."

version=0.0.0
key=
mode=install
case "$action" in
  chunk) sha=$2; size=$3 ;;
  receive|finish) version=$2; sha=$3; size=$4; mode=$5 ;;
  fetch) version=$2; sha=$3; size=$5; mode=$6 ;;
  app) version=$2; sha=$3; size=$4; key=$5; mode=$7 ;;
esac
digest=$sha
[ "$action" != app ] || digest=$6
valid_version "$version" && valid_sha "$sha" && valid_size "$size" && valid_sha "$digest" ||
  fail "Invalid archive metadata."
[ "$action" != app ] || valid_sha "$key" || fail "Invalid layer key."
case "$mode" in
  install) ;;
  stage) [ -f "$cli/current.json" ] || fail "Install a runtime before staging an update." ;;
  *) fail "Invalid install mode." ;;
esac
chunks=$(((size + chunk_size - 1) / chunk_size))
upload=$run/upload-$sha
stage=$(mktemp -d "$run/stage.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
archive=$stage/archive.tar.gz

if [ "$action" = chunk ]; then
  index=$4
  part=$5
  case "$index" in ''|0[0-9]*|*[!0-9]*) fail "Invalid chunk index." ;; esac
  [ "$(printf '%s' "$index" | wc -c)" -le 2 ] && [ "$index" -lt "$chunks" ] && valid_sha "$part" ||
    fail "Invalid chunk metadata."
  remaining=$((size - index * chunk_size))
  length=$chunk_size
  [ "$remaining" -ge "$length" ] || length=$remaining
  head -c "$((length + 1))" > "$archive"
  verified "$archive" "$length" "$part" || fail "Chunk integrity verification failed."
  # Another device may be uploading another version right now, so only uploads untouched for an
  # hour are abandoned; anything older than a week is swept above.
  find "$run" -mindepth 1 -maxdepth 1 -name 'upload-*' ! -name "upload-$sha" -mmin +60 \
    -exec rm -rf -- {} + 2>/dev/null || true
  private_dir "$upload"
  mv -f -- "$archive" "$upload/$index"
  exit
fi

private_dir "$layers"
rm -rf -- "$layers"/.tmp.*
[ "$action" != app ] || { [ -d "$layers/$key" ] && [ ! -L "$layers/$key" ]; } ||
  fail "The base layer is missing. Retry the install."

case "$action" in
  receive) head -c "$((size + 1))" > "$archive" ;;
  fetch)
    case "$4" in https://*) ;; *) fail "Runtime URLs require HTTPS." ;; esac
    # The download, the verified archive and its extracted tree.
    need_space "$((size * 5))"
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --max-filesize "$size" --connect-timeout 15 --max-time 300 --output "$archive" -- "$4" || exit 3
    ;;
  *)
    private_dir "$upload"
    index=0
    while [ "$index" -lt "$chunks" ]; do
      [ -f "$upload/$index" ] || fail "The archive upload is incomplete."
      cat "$upload/$index"
      index=$((index + 1))
    done > "$archive"
    ;;
esac
if ! verified "$archive" "$size" "$sha"; then
  # Chunks are verified on arrival, so a bad assembly means later corruption: start over.
  rm -rf -- "$upload"
  fail "Archive integrity verification failed."
fi
# A verified archive whose contents are refused can never install, so its upload goes too
# instead of waiting a week for the sweep.
refuse() { rm -rf -- "$upload"; fail "$*"; }

stem=f5-$version-$target
app=0
[ "$action" != app ] || app=1
"$tar_bin" --quoting-style=escape -tzf "$archive" > "$stage/paths"
"$tar_bin" --quoting-style=escape -tvzf "$archive" > "$stage/types"
[ "$(wc -l < "$stage/paths")" -eq "$(wc -l < "$stage/types")" ] ||
  refuse "Invalid archive listing."
# An app layer may not carry the files its base layer provides.
awk -v stem="$stem" -v app="$app" '
  NR > 100000 || /[[:cntrl:]\\:]/ || /(^|\/)(\.|\.\.)(\/|$)/ ||
    !($0 == stem || index($0, stem "/") == 1) ||
    (app && ($0 == stem "/runtime" || index($0, stem "/runtime/") == 1 ||
      $0 == stem "/node_modules" || index($0, stem "/node_modules/") == 1)) { exit 1 }
  END { if (NR == 0) exit 1 }
' "$stage/paths" || refuse "Unsafe archive path."
expanded=$(awk '
  (substr($0, 1, 1) != "-" && substr($0, 1, 1) != "d") ||
    $3 !~ /^[0-9]+$/ || $3 > 805306368 { exit 1 }
  { total += $3; if (total > 2147483648) exit 1 }
  END { printf "%.0f\n", total }
' "$stage/types") || refuse "Runtime archive entry type or expanded size is invalid."
need_space "$expanded"

"$tar_bin" --no-same-owner --no-same-permissions -xzf "$archive" -C "$stage"
content=$stage/$stem
if [ "$action" = app ]; then
  cp -al -- "$layers/$key/." "$content/" || fail "Could not link the base layer."
elif [ -f "$content/bun.lock" ] && [ -d "$content/runtime" ] && [ -d "$content/node_modules" ]; then
  node_version=$(sed -n 's/^.*"nodeVersion"[[:space:]]*:[[:space:]]*"\([0-9.]*\)".*$/\1/p' \
    "$content/runtime.json")
  key=$({ printf '%s\n%s\n%s\n' "${REMOTE_LAYER_RECIPE}" "$target" "$node_version"
    cat "$content/bun.lock"; } | sha256sum | cut -d ' ' -f 1)
  if [ -n "$node_version" ] && [ ! -d "$layers/$key" ]; then
    seed=$(mktemp -d "$layers/.tmp.XXXXXX")
    # Seeding is an optimization: a filesystem without hard links still installs, without a layer.
    if cp -al -- "$content/runtime" "$content/node_modules" "$seed/" 2>/dev/null; then
      mv -- "$seed" "$layers/$key"
    else
      rm -rf -- "$seed"
      key=
    fi
  fi
fi
[ -z "$key" ] || [ ! -d "$layers/$key" ] || touch -- "$layers/$key"
verb=install
[ ! -f "$cli/current.json" ] || verb=update
[ "$mode" != stage ] || verb=stage
# Moving the assembled tree avoids a second extraction. Runtimes older than --archive-dir only
# arrive as full archives (test pins of earlier releases), so they install from the archive.
if [ "$action" = app ] || [ "$mode" = stage ] ||
  "$content/f5" install --help 2>/dev/null | grep -q -- --archive-dir; then
  "$content/f5" "$verb" --install-dir "$cli" --archive-dir "$content" --sha256 "$digest" 9<&-
else
  "$content/f5" "$verb" --install-dir "$cli" --archive "$archive" --sha256 "$sha" --size "$size" 9<&-
fi
# Keep the newest two base layers: the one just used and the one before it. Installed
# runtimes hold hard links, so removing a layer never breaks them.
# The layer just used is kept by name, since equal mtimes would otherwise order by name.
keep=2
[ -z "$key" ] || keep=1
ls -1t -- "$layers" | while IFS= read -r name; do
  [ "$name" != "$key" ] || continue
  if [ "$keep" -gt 0 ]; then keep=$((keep - 1)); continue; fi
  if valid_sha "$name"; then rm -rf -- "$layers/$name"; fi
done
rm -rf -- "$upload"
`;

const digest = createHash("sha256").update(REMOTE_BOOTSTRAP_SCRIPT).digest("hex");
export const REMOTE_BOOTSTRAP_KEY = digest.slice(0, 12);

export function remoteBootstrapCommand(args: readonly string[]): readonly string[] {
  return [
    "sh",
    "-c",
    'key=$1; shift; exec "$HOME/.f5/remote/bin/f5-remote-$key" "$@"',
    "f5-bootstrap",
    REMOTE_BOOTSTRAP_KEY,
    ...args,
  ];
}

const INSTALL_BOOTSTRAP = String.raw`set -eu
umask 077
export LC_ALL=C
base=$HOME/.f5
root=$base/remote
bin=$root/bin
case "$bin" in /*) ;; *) exit 1 ;; esac
for directory in "$base" "$root" "$bin"; do
  [ ! -L "$directory" ] || exit 1
  [ -d "$directory" ] || mkdir "$directory" 2>/dev/null || [ -d "$directory" ]
  [ ! -L "$directory" ] && [ "$(stat -c '%u' "$directory")" = "$(id -u)" ] || exit 1
  mode=$(stat -c '%a' "$directory")
  if [ "$directory" = "$base" ]; then
    [ "$((0$mode & 022))" -eq 0 ] || exit 1
  else
    [ "$mode" = 700 ] || exit 1
  fi
done
temporary=$(mktemp "$bin/.bootstrap.XXXXXX")
trap 'rm -f -- "$temporary"' EXIT
trap 'exit 1' HUP INT TERM
head -c "$(($3 + 1))" > "$temporary"
[ "$(wc -c < "$temporary" | tr -d '[:space:]')" = "$3" ] &&
  [ "$(sha256sum "$temporary" | cut -d ' ' -f 1)" = "$2" ] || exit 1
chmod 700 "$temporary"
mv -fT -- "$temporary" "$bin/f5-remote-$1"
`;

/** Invoke through the existing master and send REMOTE_BOOTSTRAP_SCRIPT on stdin. */
export const remoteBootstrapInstallCommand: readonly string[] = [
  "sh",
  "-c",
  INSTALL_BOOTSTRAP,
  "f5-bootstrap",
  REMOTE_BOOTSTRAP_KEY,
  digest,
  String(Buffer.byteLength(REMOTE_BOOTSTRAP_SCRIPT)),
];
