#!/usr/bin/env bash
# Starts a disposable sshd for the remote-environment jobs and writes an SSH config with a
# direct and a ProxyCommand route. Prints the fixture directory; source "$fixture/env" for
# PATH and F5_TEST_SSH_CONFIG. Linux runners only.
set -euo pipefail
port="${1:-54569}"
fixture=$(mktemp -d /tmp/f5-ssh-ci.XXXXXX)
chmod 755 "$fixture"
user="f5ssh$port"
sudo useradd --create-home --home-dir "$fixture/home" --shell /bin/sh "$user"
sudo usermod --password '*' "$user"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/host-key"
ssh-keygen -q -t ed25519 -N '' -f "$fixture/client-key"
sudo install -d -o "$user" -m 700 "$fixture/home/.ssh"
sudo install -o "$user" -m 600 "$fixture/client-key.pub" "$fixture/home/.ssh/authorized_keys"
sudo mkdir -p /run/sshd
printf 'fixture-key %s\n' "$(cat "$fixture/host-key.pub")" > "$fixture/known-hosts"
cat > "$fixture/sshd-config" <<EOF
ListenAddress 127.0.0.1
Port $port
HostKey $fixture/host-key
PidFile $fixture/sshd.pid
UsePAM yes
PasswordAuthentication no
AuthenticationMethods publickey
AllowUsers $user
EOF
sudo /usr/sbin/sshd -f "$fixture/sshd-config"
cat > "$fixture/config" <<EOF
Host fixture-direct fixture-proxy
  HostName 127.0.0.1
  Port $port
  HostKeyAlias fixture-key
  User $user
  IdentityFile $fixture/client-key
  UserKnownHostsFile $fixture/known-hosts
  GlobalKnownHostsFile /dev/null
  StrictHostKeyChecking yes
  IdentitiesOnly yes
Host fixture-proxy
  ProxyCommand /usr/bin/nc %h %p
EOF
mkdir "$fixture/bin"
cat > "$fixture/bin/ssh" <<'EOF'
#!/bin/sh
if [ "$1" = -F ]; then exec /usr/bin/ssh "$@"; fi
exec /usr/bin/ssh -F "$(dirname "$0")/../config" "$@"
EOF
chmod +x "$fixture/bin/ssh"
cat > "$fixture/env" <<EOF
export PATH="$fixture/bin:\$PATH"
export F5_TEST_SSH_CONFIG="$fixture/config"
EOF
echo "$fixture"
