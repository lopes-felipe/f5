import { createHash } from "node:crypto";

/** Sent over SSH as an opaque, content-addressed script. Requires a Linux glibc host. */
export const REMOTE_BOOTSTRAP_SCRIPT = String.raw`#!/bin/sh
set -eu
umask 077
export LC_ALL=C
unset TAR_OPTIONS

fail() { printf '%s\n' "$*" >&2; exit 1; }
platform=$(uname -m)
[ "$(uname -s)" = Linux ] && getconf GNU_LIBC_VERSION >/dev/null 2>&1 ||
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
status() {
  identity=null
  id_file=$root/state/environment-id
  if [ -f "$id_file" ] && [ ! -L "$id_file" ] && [ "$(wc -c < "$id_file")" -eq 37 ]; then
    value=$(cat "$id_file")
    if printf '%s\n' "$value" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'; then
      identity=\"$value\"
    fi
  fi
  if [ -f "$cli/current.json" ]; then
    version=$(sed -n 's/^.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*$/\1/p' "$cli/current.json")
    valid_version "$version" || fail "The installed runtime returned an invalid version."
    printf '{"platform":"%s","version":"%s","environmentId":%s}\n' "$target" "$version" "$identity"
  else
    printf '{"platform":"%s","version":null,"environmentId":%s}\n' "$target" "$identity"
  fi
}

action=
[ "$#" -eq 0 ] || action=$1
case "$action" in
  status) [ "$#" -eq 1 ] || fail "Invalid status arguments."; status; exit ;;
  uninstall) [ "$#" -eq 1 ] || fail "Invalid uninstall arguments." ;;
  receive|finish) [ "$#" -eq 4 ] || fail "Invalid upload arguments." ;;
  fetch) [ "$#" -eq 5 ] || fail "Invalid fetch arguments." ;;
  chunk) [ "$#" -eq 6 ] || fail "Invalid chunk arguments." ;;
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

# BusyBox ash may select its tar applet even with GNU tar on PATH.
tar_bin=/usr/bin/tar
[ -x "$tar_bin" ] || tar_bin=/bin/tar
"$tar_bin" --version 2>/dev/null | grep -q 'GNU tar' ||
  fail "Remote runtime installation requires GNU tar."
if [ -f "$cli/current.json" ] && [ ! -f "$cli/launcher.json" ]; then
  fail "Start the managed remote server before uploading a runtime update."
fi

version=$2
sha=$3
size=$4
if [ "$action" = fetch ]; then size=$5; fi
valid_version "$version" && valid_sha "$sha" && valid_size "$size" ||
  fail "Invalid archive metadata."
chunk_size=16777216
chunks=$(((size + chunk_size - 1) / chunk_size))
upload=$run/upload-$sha
stage=$(mktemp -d "$run/stage.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
archive=$stage/archive.tar.gz

if [ "$action" = chunk ]; then
  index=$5
  digest=$6
  case "$index" in ''|0[0-9]*|*[!0-9]*) fail "Invalid chunk index." ;; esac
  [ "$(printf '%s' "$index" | wc -c)" -le 2 ] && [ "$index" -lt "$chunks" ] && valid_sha "$digest" ||
    fail "Invalid chunk metadata."
  remaining=$((size - index * chunk_size))
  length=$chunk_size
  [ "$remaining" -ge "$length" ] || length=$remaining
  head -c "$((length + 1))" > "$archive"
  verified "$archive" "$length" "$digest" || fail "Chunk integrity verification failed."
  for previous in "$run"/upload-*; do
    [ "$previous" = "$upload" ] || [ ! -d "$previous" ] || rm -rf -- "$previous"
  done
  private_dir "$upload"
  mv -f -- "$archive" "$upload/$index"
  exit
fi

case "$action" in
  receive) head -c "$((size + 1))" > "$archive" ;;
  fetch)
    case "$4" in https://*) ;; *) fail "Runtime URLs require HTTPS." ;; esac
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --max-filesize "$size" --connect-timeout 15 --max-time 300 --output "$archive" -- "$4" || exit 3
    ;;
  finish)
    private_dir "$upload"
    index=0
    while [ "$index" -lt "$chunks" ]; do
      [ -f "$upload/$index" ] || fail "The archive upload is incomplete."
      cat "$upload/$index"
      index=$((index + 1))
    done > "$archive"
    ;;
esac
verified "$archive" "$size" "$sha" || fail "Archive integrity verification failed."

stem=f5-$version-$target
"$tar_bin" --quoting-style=escape -tzf "$archive" > "$stage/paths"
"$tar_bin" --quoting-style=escape -tvzf "$archive" > "$stage/types"
[ "$(wc -l < "$stage/paths")" -eq "$(wc -l < "$stage/types")" ] ||
  fail "Invalid archive listing."
awk -v stem="$stem" '
  NR > 100000 || /[[:cntrl:]\\:]/ || /(^|\/)(\.|\.\.)(\/|$)/ ||
    !($0 == stem || index($0, stem "/") == 1) { exit 1 }
  END { if (NR == 0) exit 1 }
' "$stage/paths" || fail "Unsafe archive path."
awk '
  (substr($0, 1, 1) != "-" && substr($0, 1, 1) != "d") ||
    $3 !~ /^[0-9]+$/ || $3 > 805306368 { exit 1 }
  { total += $3; if (total > 2147483648) exit 1 }
' "$stage/types" || fail "Runtime archive entry type or expanded size is invalid."
"$tar_bin" --no-same-owner --no-same-permissions -xzf "$archive" -C "$stage"
verb=install
[ ! -f "$cli/current.json" ] || verb=update
"$stage/$stem/f5" "$verb" --install-dir "$cli" --archive "$archive" --sha256 "$sha" --size "$size" 9<&-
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
