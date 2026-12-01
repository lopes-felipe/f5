#!/bin/bash
# Remote environments release gate, Terminal phase.
#
#   scripts/remote-gate/terminal.sh ALIAS [ALIAS...]
#
# Run from a Terminal window that does not host F5: it opens SSH sessions and moves test data
# with the user's own SSH setup, which endpoint security tools judge by the parent process.
# Then continue with `node scripts/remote-gate/agent.ts` from an F5 agent shell.
#
# Results: $F5_REMOTE_GATE_DIR (default ~/.f5-remote-gate)/results/terminal-<alias>.tsv
# Each line is: check <TAB> pass|fail|info|skip <TAB> evidence. Nothing else is written.
set -u
if [ "$#" -eq 0 ]; then
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi
GATE="${F5_REMOTE_GATE_DIR:-$HOME/.f5-remote-gate}"
RES="$GATE/results"
mkdir -p "$RES"
UPLOAD_MB="${F5_REMOTE_GATE_UPLOAD_MB:-64}"

now() { perl -MTime::HiRes=time -e 'printf "%.3f\n", time'; }
elapsed() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.1f", b - a }'; }
ask() {
  local answer
  printf '%s [y/n/s] ' "$1" >/dev/tty
  read -r answer </dev/tty
  case "$answer" in y | Y) echo pass ;; n | N) echo fail ;; *) echo skip ;; esac
}

for alias in "$@"; do
  case "$alias" in -* | *[!A-Za-z0-9._@-]*) echo "Skipping invalid alias: $alias" >&2; continue ;; esac
  TSV="$RES/terminal-$alias.tsv"
  : >"$TSV"
  record() {
    printf '%s\t%s\t%s\n' "$1" "$2" "$3" >>"$TSV"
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

  config=$(ssh -G -T -- "$alias" 2>&1)
  strict=$(printf '%s\n' "$config" | awk '$1 == "stricthostkeychecking" { print $2; exit }')
  proxy=$(printf '%s\n' "$config" | awk '($1 == "proxycommand" || $1 == "proxyjump") && $2 != "none" { print $1; exit }')
  case "$strict" in
    yes | true | ask | accept-new) record host-key-policy pass "StrictHostKeyChecking $strict" ;;
    no | off | false) record host-key-policy info "StrictHostKeyChecking $strict: F5 needs explicit consent" ;;
    *) record host-key-policy fail "Unrecognized StrictHostKeyChecking: ${strict:-missing}" ;;
  esac
  record route info "${proxy:-direct}"

  start=$(now)
  if login=$(ssh -o BatchMode=yes -o ConnectTimeout=20 -- "$alias" 'printf ok' 2>&1) && [ "$login" = ok ]; then
    record batch-login pass "Non-interactive login in $(elapsed "$start" "$(now)") s"
  else
    record batch-login fail "$(printf '%s' "$login" | tail -n 1)"
    continue
  fi

  facts=$(ssh -o BatchMode=yes -- "$alias" 'uname -sm; getconf GNU_LIBC_VERSION 2>/dev/null || echo none; df -Pk "$HOME" | awk "NR == 2 { print \$4 }"; for tool in flock sha256sum tar curl; do command -v "$tool" >/dev/null && printf "%s " "$tool"; done; echo' 2>&1)
  platform=$(printf '%s\n' "$facts" | sed -n 1p)
  libc=$(printf '%s\n' "$facts" | sed -n 2p | sed 's/^glibc //')
  free=$(printf '%s\n' "$facts" | sed -n 3p)
  tools=$(printf '%s\n' "$facts" | sed -n 4p)
  case "$platform" in
    "Linux aarch64" | "Linux arm64" | "Linux x86_64") record platform pass "$platform" ;;
    *) record platform fail "$platform" ;;
  esac
  libc_major=${libc%%.*}
  libc_minor=${libc#*.}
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
  case " $tools" in
    *" flock "*" sha256sum "*" tar "*) record host-tools pass "$tools" ;;
    *) record host-tools fail "Found: $tools" ;;
  esac

  start=$(now)
  if head -c "$((UPLOAD_MB * 1024 * 1024))" /dev/urandom | ssh -o BatchMode=yes -- "$alias" 'cat >/dev/null'; then
    seconds=$(elapsed "$start" "$(now)")
    rate=$(awk -v mb="$UPLOAD_MB" -v s="$seconds" 'BEGIN { printf "%.1f", (s > 0 ? mb / s : 0) }')
    full=$(awk -v r="$rate" 'BEGIN { printf "%.0f", (r > 0 ? 650 / r : 0) }')
    record upload-throughput info "$UPLOAD_MB MB in $seconds s ($rate MB/s); a 650 MB first install takes about $full s"
  else
    record upload-throughput fail "The upload stream failed"
  fi

  echo
  echo "Sleep and resume check for $alias:"
  echo "  1. In F5, open a project on $alias and start a turn that runs for a few minutes."
  echo "  2. Put this Mac to sleep for at least two minutes, then wake it."
  echo "  3. Return to F5 without reloading."
  record sleep-resume-reconnect "$(ask 'Did the remote reconnect within about 10 seconds of waking?')" "manual"
  record sleep-resume-turn "$(ask 'Did the turn keep its state (finished or still running, no lost messages)?')" "manual"
  record finished info "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "Wrote $TSV"
done
echo
echo "Next, from an F5 agent shell: node scripts/remote-gate/agent.ts check $*"
