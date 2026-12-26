# Push and sign

## Push

- Always push with `--no-verify` (`git push --no-verify`, `git push --no-verify -u origin <branch>`).
  The machine's global pre-push hooks are slow and duplicate CI.
- Keep commit and push in separate commands, so a stalled signature does not hide a failed push.
- After every push, confirm the remote head matches: `git ls-remote origin refs/heads/<branch>`
  must print `git rev-parse HEAD`. Never report "pushed" from a truncated or piped log.

## When SSH fails or hangs

The origin may be an SSH URL whose key lives in an agent that can refuse to sign mid-session
("agent refused operation"), or hang with no output. A global `insteadOf` rule can also rewrite
plain HTTPS GitHub URLs back to SSH. Push over HTTPS with the GitHub CLI's credentials, adding a
`user@` prefix so the rewrite does not apply:

```sh
git -c credential.helper= -c credential.helper='!gh auth git-credential' \
  push --no-verify https://<login>@github.com/<owner>/<repo>.git HEAD:refs/heads/<branch>
```

Fetch `main` the same way before trusting "up to date": a failed fetch leaves `origin/main` stale.

That token usually lacks the `workflow` scope, so GitHub rejects HTTPS pushes that change
`.github/workflows/*`. For those, try SSH with a timeout (`timeout 60 git push --no-verify`), and
hand the user the exact command only if both fail.

## Signed commits

Commits may be GPG-signed. When the key's passphrase has left the cache, `git commit` waits for a
pinentry prompt that appears outside F5:

- Do not kill a waiting commit and do not switch to unsigned commits. Wait, or tell the user a
  passphrase prompt is up.
- On `gpg: signing failed: Timeout`, the files stay staged. Retry the same `git commit` once.
- Before committing after a stall, probe the agent:
  `perl -e 'alarm 10; exec @ARGV' gpg-connect-agent 'getinfo version' /bye`. A non-zero exit means
  it is wedged: ask the user to run `gpgconf --kill gpg-agent` in Terminal.
