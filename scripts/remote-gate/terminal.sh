#!/bin/bash
# Remote environments release gate, Terminal phase.
#
#   scripts/remote-gate/terminal.sh ALIAS [ALIAS...]
#
# Add each host in F5 and open a project on it first: the sleep and resume step needs one.
# Run from a Terminal window that does not host F5: it opens SSH sessions and moves test data
# with the user's own SSH setup, which endpoint security tools judge by the parent process.
# Then continue with `node scripts/remote-gate/agent.ts` from an F5 agent shell.
#
# Each run writes $F5_REMOTE_GATE_DIR (default ~/.f5-remote-gate)/results/<run>/terminal-<alias>.tsv
# and makes <run> the current run for agent.ts. Lines are: check <TAB> status <TAB> evidence.
set -u -o pipefail
if [ "$#" -eq 0 ]; then
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi
GATE="${F5_REMOTE_GATE_DIR:-$HOME/.f5-remote-gate}"
RUN="${F5_REMOTE_GATE_RUN:-$(date -u +%Y%m%dT%H%M%SZ)}"
case "$RUN" in "" | *[!A-Za-z0-9-]*) echo "Invalid run id: $RUN" >&2; exit 2 ;; esac
RES="$GATE/results/$RUN"
mkdir -p "$RES" || exit 2
printf '%s\n' "$RUN" >"$GATE/current-run"
UPLOAD_MB="${F5_REMOTE_GATE_UPLOAD_MB:-64}"
case "$UPLOAD_MB" in "" | *[!0-9]* | 0) echo "F5_REMOTE_GATE_UPLOAD_MB must be a positive integer" >&2; exit 2 ;; esac
ERR=$(mktemp) || exit 2
trap 'rm -f "$ERR"' EXIT
# Warnings (first contact, banners, key exchange notices) stay out of parsed output.
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=20 -o LogLevel=ERROR)

now() { perl -MTime::HiRes=time -e 'printf "%.3f\n", time'; }
elapsed() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.1f", b - a }'; }
oneline() { printf '%s' "$1" | tr '\t\r\n' '   '; }
last_error() { tail -n 1 "$ERR" 2>/dev/null; }
ask() {
  local answer=""
  if [ -n "${F5_REMOTE_GATE_NO_PROMPT:-}" ] || ! { : </dev/tty; } 2>/dev/null; then
    echo skip
    return
  fi
  printf '%s [y/n/s] ' "$1" >/dev/tty
  read -r answer </dev/tty || answer=""
  case "$answer" in y | Y) echo pass ;; n | N) echo fail ;; *) echo skip ;; esac
}

# Host facts, one "key value" line each. Runs under sh -s, so the login shell does not matter.
FACTS_SCRIPT='
echo "platform $(uname -sm)"
echo "glibc $(getconf GNU_LIBC_VERSION 2>/dev/null || echo none)"
echo "free $(df -Pk "$HOME" | awk "NR == 2 { print \$4 }")"
for tool in flock sha256sum curl; do command -v "$tool" >/dev/null 2>&1 && echo "tool $tool"; done
tar_bin=/usr/bin/tar
[ -x "$tar_bin" ] || tar_bin=/bin/tar
"$tar_bin" --version 2>/dev/null | grep -q "GNU tar" && echo "tool gnu-tar"
echo end
'

for alias in "$@"; do
  case "$alias" in -* | *[!A-Za-z0-9._@-]*) echo "Skipping invalid alias: $alias" >&2; continue ;; esac
  TSV="$RES/terminal-$alias.tsv"
  : >"$TSV"
  record() {
    printf '%s\t%s\t%s\n' "$1" "$2" "$(oneline "$3")" >>"$TSV"
    printf '[%s] %s: %s\n' "$2" "$1" "$3"
  }
  echo "== $alias"
  record started info "$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  version=$(ssh -V 2>&1)
  major=$(printf '%s' "$version" | sed -n 's/^OpenSSH_\([0-9]*\)\.\([0-9]*\).*/\1/p')
  minor=$(printf '%s' "$version" | sed -n 's/^OpenSSH_\([0-9]*\)\.\([0-9]*\).*/\2/p')
  if [ -n "$major" ] && { [ "$major" -gt 8 ] || { [ "$major" -eq 8 ] && [ "$minor" -ge 7 ]; }; }; then
    record openssh-version pass "$version"
  else
    record openssh-version fail "$version"
  fi

  config=$(ssh -G -T -- "$alias" 2>"$ERR") || config=""
  strict=$(printf '%s\n' "$config" | awk '$1 == "stricthostkeychecking" { print $2; exit }')
  proxy=$(printf '%s\n' "$config" | awk '($1 == "proxycommand" || $1 == "proxyjump") && tolower($2) != "none" { print $1; exit }')
  # Kept beside the results for summarize to redact; never part of the committed record.
  printf '%s\n' "$config" | awk '$1 == "hostname" || $1 == "user" { print $1 "\t" $2 }' >"$RES/identity-$alias.txt"
  case "$strict" in
    yes | true | ask | accept-new) record host-key-policy pass "StrictHostKeyChecking $strict" ;;
    no | off | false) record host-key-policy info "StrictHostKeyChecking $strict: F5 needs explicit consent" ;;
    *) record host-key-policy fail "Unrecognized StrictHostKeyChecking: ${strict:-missing} $(last_error)" ;;
  esac
  record route info "${proxy:-direct}"

  start=$(now)
  if login=$("${SSH[@]}" -- "$alias" 'printf ok' 2>"$ERR") && [ "$login" = ok ]; then
    record batch-login pass "Non-interactive login in $(elapsed "$start" "$(now)") s"
  else
    record batch-login fail "$(last_error)"
    continue
  fi

  if facts=$("${SSH[@]}" -- "$alias" sh -s <<<"$FACTS_SCRIPT" 2>"$ERR") &&
    [ "$(printf '%s\n' "$facts" | tail -n 1)" = end ]; then
    fact() { printf '%s\n' "$facts" | sed -n "s/^$1 //p" | head -n 1; }
    has_tool() { printf '%s\n' "$facts" | grep -qx "tool $1"; }
    platform=$(fact platform)
    libc=$(fact glibc)
    libc=${libc#glibc }
    free=$(fact free)
    case "$platform" in
      "Linux aarch64" | "Linux arm64" | "Linux x86_64") record platform pass "$platform" ;;
      *) record platform fail "$platform" ;;
    esac
    libc_major=${libc%%.*}
    libc_minor=${libc#*.}
    libc_minor=${libc_minor%%.*}
    if [ "$libc" != none ] && { [ "$libc_major" -gt 2 ] || { [ "$libc_major" -eq 2 ] && [ "$libc_minor" -ge 28 ]; }; } 2>/dev/null; then
      record glibc pass "glibc $libc"
    else
      record glibc fail "glibc $libc"
    fi
    if [ "${free:-0}" -ge 4194304 ] 2>/dev/null; then
      record disk pass "$((free / 1024)) MB free in the remote home"
    else
      record disk fail "${free:-unknown} KB free in the remote home; a first install needs about 4 GB"
    fi
    missing=""
    for tool in flock sha256sum gnu-tar; do has_tool "$tool" || missing="$missing $tool"; done
    if [ -z "$missing" ]; then
      record host-tools pass "flock, sha256sum and GNU tar at /usr/bin/tar or /bin/tar"
    else
      record host-tools fail "Missing:$missing (GNU tar must be /usr/bin/tar or /bin/tar)"
    fi
  else
    record platform fail "Could not read host facts: $(last_error)"
  fi

  start=$(now)
  if head -c "$((UPLOAD_MB * 1024 * 1024))" /dev/urandom | "${SSH[@]}" -- "$alias" 'cat >/dev/null' 2>"$ERR"; then
    seconds=$(elapsed "$start" "$(now)")
    rate=$(awk -v mb="$UPLOAD_MB" -v s="$seconds" 'BEGIN { printf "%.1f", (s > 0 ? mb / s : 0) }')
    full=$(awk -v r="$rate" 'BEGIN { printf "%.0f", (r > 0 ? 650 / r : 0) }')
    record upload-throughput pass "$UPLOAD_MB MB in $seconds s ($rate MB/s); a 650 MB first install takes about $full s"
  else
    record upload-throughput fail "The upload stream failed: $(last_error)"
  fi

  echo
  echo "Sleep and resume check for $alias:"
  echo "  1. In F5, open the project on $alias and start a turn that runs for a few minutes."
  echo "  2. Put this Mac to sleep for at least two minutes, then wake it."
  echo "  3. Return to F5 without reloading."
  record sleep-resume-reconnect "$(ask 'Did the remote reconnect within about 10 seconds of waking?')" "manual"
  record sleep-resume-turn "$(ask 'Did the turn keep its state (finished or still running, no lost messages)?')" "manual"
  record finished info "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "Wrote $TSV"
done
echo
echo "Run $RUN. Next, from an F5 agent shell: node scripts/remote-gate/agent.ts check $* --idle-minutes 60"
