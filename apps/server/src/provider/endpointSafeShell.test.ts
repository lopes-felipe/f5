import { describe, expect, it } from "vitest";

import { endpointSafeShellRefusal } from "./endpointSafeShell.ts";

const worktree = "/Users/dev/.f5/worktrees/f5-abc123";
const context = { cwd: worktree, homeDirectory: "/Users/dev" };
const refused = (command: string) => endpointSafeShellRefusal(command, context);

describe("endpointSafeShellRefusal", () => {
  describe("process enumeration", () => {
    it.each([
      "ps -Ao pid,pcpu,etime,comm | sort -k2 -nr | head -20",
      "ps -Ao pid,pcpu,etime,command | rg 'tsc|vitest' | cut -c1-162 | head -18",
      "ps aux",
      "ps -ef | grep node",
      "pgrep -fl vitest",
      "top -l 1",
      "pkill -f vite",
      "launchctl list",
      "lsof | head",
    ])("refuses %s", (command) => {
      expect(refused(command)).toBeDefined();
    });

    it.each([
      "ps -p 4242",
      "ps -o etime= -p 4242",
      "ps -p$$ -o comm=",
      "lsof -i :3000",
      "lsof -p 4242",
      "rg 'ps -Ao' docs",
      "echo 'pgrep is banned'",
    ])("allows %s", (command) => {
      expect(refused(command)).toBeUndefined();
    });
  });

  describe("inspecting another vendor's executable", () => {
    it.each([
      "LC_ALL=C rg -ao --no-line-number 'CLAUDE_CODE_PROJECT_DIR_NAME' \"$BIN\"",
      "rg -aon 'x' file",
      "rg --text foo bin",
      "rg --binary foo bin",
      "grep -a foo file",
      "grep -ia foo file",
      "strings /usr/bin/ssh",
      "otool -L ./thing",
      "xxd thing | head",
      "node_modules/.bun/@anthropic-ai+claude-agent-sdk-darwin-arm64@0.3.326/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude --version",
      "rg foo /Applications/F5.app/Contents/Resources/app.asar.unpacked/node_modules/x",
      "/Applications/Warp.app/Contents/MacOS/stable --version",
      "bun -e 'import {resolveBundledClaudeExecutable} from \"./x.ts\"; console.log(resolveBundledClaudeExecutable())'",
    ])("refuses %s", (command) => {
      expect(refused(command)).toBeDefined();
    });

    it.each([
      "rg -n 'foo' apps/server/src",
      "rg -tjava foo",
      "rg -A 3 -B 3 foo src",
      "rg -g '*.ts' -i foo",
      "rg -m 5 foo",
      "grep -rn foo src",
      "rg -- -a src",
      "ls node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
      "rg resolveBundledClaudeExecutable apps/server/src",
      "rg 'claude-agent-sdk' package.json",
    ])("allows %s", (command) => {
      expect(refused(command)).toBeUndefined();
    });
  });

  describe("secrets and other agents' homes", () => {
    it.each([
      "cat ~/.ssh/id_ed25519",
      "ls ~/.claude/projects",
      "rg token $HOME/.codex",
      'cat "${HOME}/.gemini/GEMINI.md"',
      "cat /Users/dev/.aws/credentials",
      "cat /Users/someone/.claude/settings.json",
      "cp ~/Library/Keychains/login.keychain-db /tmp/x",
      "security find-generic-password -s foo",
      "cd /tmp && cat ~/.config/gh/hosts.yml",
    ])("refuses %s", (command) => {
      expect(refused(command)).toBeDefined();
    });

    it.each([
      "cat ~/.zshrc",
      "ls ~/.f5/userdata",
      "cat .claude/settings.json",
      "rg foo .codex/config.toml",
      "git config --get user.name",
      "security --help",
    ])("allows %s", (command) => {
      expect(refused(command)).toBeUndefined();
    });
  });

  describe("bulk deletes", () => {
    it.each([
      "rm -rf ~/Library/Caches",
      "find ~/Library/Caches -mindepth 1 -maxdepth 1 -exec rm -rf {} +",
      "rm -rf $HOME/.npm/_cacache",
      "rm -rf /Users/dev/.gradle/daemon",
      "rm -rf ../other-worktree/node_modules",
      "rm -rf /",
      "rm -r /Users/dev/dev",
      "find /Users/dev/dev -type d -name node_modules -prune -exec rm -rf {} +",
      "find ~ -name '*.log' -delete",
      "cd /tmp && rm -rf ~/Downloads",
    ])("refuses %s", (command) => {
      expect(refused(command)).toBeDefined();
    });

    it.each([
      "rm -rf node_modules",
      "rm -rf apps/web/dist apps/server/dist",
      `rm -rf ${worktree}/apps/web/node_modules`,
      "rm -rf /tmp/f5-test-abc",
      "rm -rf /private/tmp/claude-502/x",
      'rm -rf "$TMPDIR/scratch"',
      "rm -f stale.log",
      "rm stale.txt ../outside-but-not-recursive.txt",
      "find . -name '*.tmp' -delete",
      "find . -type f -newer x -print",
      "tr '\\n' '\\0' < list.txt | xargs -0 rm -f",
    ])("allows %s", (command) => {
      expect(refused(command)).toBeUndefined();
    });
  });

  describe("compound and wrapped commands", () => {
    it("refuses a banned command after && and ;", () => {
      expect(refused("git status && ps aux")).toBeDefined();
      expect(refused("echo hi; strings x")).toBeDefined();
    });

    it("refuses a banned command inside a subshell or substitution", () => {
      expect(refused("echo $(ps aux)")).toBeDefined();
      expect(refused("(cd /tmp && pgrep node)")).toBeDefined();
    });

    it("unwraps a lone zsh -lc invocation", () => {
      expect(refused(`/bin/zsh -lc 'ps -Ao pid,comm | sort | head'`)).toBeDefined();
      expect(refused(`/bin/zsh -lc "rg -n foo src"`)).toBeUndefined();
    });

    it("looks through env assignments and wrapper programs", () => {
      expect(refused("LC_ALL=C strings x")).toBeDefined();
      expect(refused("sudo -E pgrep node")).toBeDefined();
      expect(refused("time ps aux")).toBeDefined();
    });

    it("does not read a quoted separator as a command boundary", () => {
      expect(refused("rg 'foo|ps -A bar' src")).toBeUndefined();
      expect(refused('echo "a; strings x"')).toBeUndefined();
    });

    it("allows the ordinary commands a coding thread runs", () => {
      for (const command of [
        "bun fmt && bun lint && bun typecheck",
        "bun run test:full > /tmp/log 2>&1",
        "git diff --stat origin/main...HEAD",
        "gh pr view 1084 --json state",
        "sed -n '1,80p' apps/server/src/provider/ClaudeAdapter.ts",
        "node scripts/plan-testflight-release.ts",
      ]) {
        expect(refused(command), command).toBeUndefined();
      }
    });
  });

  it("falls back to the process cwd rules when no cwd is given", () => {
    expect(endpointSafeShellRefusal("rm -rf ../x")).toBeDefined();
    expect(endpointSafeShellRefusal("rm -rf build")).toBeUndefined();
  });

  describe("the thread's folder is the only allowed root", () => {
    const from = (command: string, workingDirectory: string) =>
      endpointSafeShellRefusal(command, { ...context, workingDirectory });

    it("does not let the directory a command runs in widen the allowed root", () => {
      expect(from("rm -rf build", "/Users/dev/other")).toBeDefined();
      expect(from("rm -rf Library/Caches", "/Users/dev")).toBeDefined();
      expect(from("find . -delete", "/Users/dev/other")).toBeDefined();
    });

    it("resolves a relative delete from the directory it runs in, inside the thread's folder", () => {
      expect(from("rm -rf build", `${worktree}/apps/web`)).toBeUndefined();
      expect(from("rm -rf ../web/dist", `${worktree}/apps/web`)).toBeUndefined();
      expect(from("rm -rf ../../..", `${worktree}/apps/web`)).toBeDefined();
    });

    it("follows cd to a directory outside the thread's folder", () => {
      expect(refused("cd /Users/dev/projects/other && rm -rf build")).toBeDefined();
      expect(refused("cd .. && rm -rf other-worktree")).toBeDefined();
      expect(refused("cd ~/Library/Caches && rm -rf *")).toBeDefined();
    });

    it("allows cd within the thread's folder, and to a temporary directory", () => {
      expect(refused("cd apps/web && rm -rf dist")).toBeUndefined();
      expect(refused("cd /tmp/scratch && rm -rf out")).toBeUndefined();
      expect(refused("cd apps/web && cd .. && rm -rf node_modules")).toBeUndefined();
    });

    it("refuses a relative delete after a cd it cannot resolve", () => {
      expect(refused('cd "$TARGET" && rm -rf build')).toBeDefined();
      expect(refused("cd - && rm -rf build")).toBeDefined();
      expect(refused("popd && rm -rf build")).toBeDefined();
    });

    it("expands ~ before checking the allowed root", () => {
      expect(refused(`rm -rf ~${worktree.replace("/Users/dev", "")}/node_modules`)).toBeUndefined();
      expect(refused("rm -rf ~/Downloads")).toBeDefined();
      expect(refused("rm -rf ~")).toBeDefined();
    });
  });

  describe("wrappers, shells and quoting", () => {
    it.each([
      "sudo -u root pgrep node",
      "env -u DEBUG ps aux",
      "timeout 5 ps aux",
      "nice -n 5 strings x",
      "xargs -n 1 pgrep",
      "cd x && zsh -lc 'ps aux'",
      "zsh -lc 'ps aux' && echo done",
      "bash -c 'strings x' | head",
      "sh -c \"bash -c 'pgrep node'\"",
      'PIDS="$(pgrep -f vite)"',
      'echo "$(ps aux)"',
      'echo "`pgrep node`"',
    ])("refuses %s", (command) => {
      expect(refused(command)).toBeDefined();
    });

    it.each([
      "env -u DEBUG bun typecheck",
      "sudo -u root ls",
      "timeout 5 bun test",
      "rg 'ps aux' src",
      "bash -c 'bun typecheck'",
      'echo "$(date)"',
      "echo '$(pgrep node)'",
    ])("allows %s", (command) => {
      expect(refused(command)).toBeUndefined();
    });

    it("ignores a shell comment", () => {
      expect(refused("echo ok # note; ps aux")).toBeUndefined();
      expect(refused("echo ok\n# ps aux\nbun test")).toBeUndefined();
      expect(refused("echo ok #; ps aux\nps aux")).toBeDefined();
      expect(refused("echo a#b; ps aux")).toBeDefined();
      expect(refused("echo 'a #b'; ps aux")).toBeDefined();
    });
  });

  describe("search tools", () => {
    it.each([
      "grep -ra token ./bin",
      "grep -ar token ./bin",
      "grep -rna token ./bin",
      "rg -uuu token ./bin",
      "rg -uuuA 2 token ./bin",
    ])("refuses %s", (command) => {
      expect(refused(command)).toBeDefined();
    });

    it.each(["rg -rbar token src", "rg -uu token src", "grep -rn token src", "rg -A 2 token src"])(
      "allows %s",
      (command) => {
        expect(refused(command)).toBeUndefined();
      },
    );

    it("treats the pattern as text and the other words as paths", () => {
      expect(refused("rg -n '~/.claude/' apps/server/src")).toBeUndefined();
      expect(refused("rg -e '~/.codex' -e foo src")).toBeUndefined();
      expect(refused("grep -rn '.ssh' src")).toBeUndefined();
      expect(refused("rg token ~/.claude")).toBeDefined();
      expect(refused("rg -e foo ~/.codex/auth.json")).toBeDefined();
      expect(refused("grep -rn token -- ~/.ssh")).toBeDefined();
    });
  });

  describe("a bundle built in the thread's folder", () => {
    it("allows running it, and still refuses another vendor's", () => {
      expect(refused(`${worktree}/release/mac/F5.app/Contents/MacOS/F5 --version`)).toBeUndefined();
      expect(refused("release/mac/F5.app/Contents/MacOS/F5 --version")).toBeUndefined();
      expect(refused("/Applications/Warp.app/Contents/MacOS/stable --version")).toBeDefined();
      expect(refused("../other/F5.app/Contents/MacOS/F5 --version")).toBeDefined();
    });

    it("still refuses the Claude SDK binary inside the thread's folder", () => {
      expect(
        refused("node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude --version"),
      ).toBeDefined();
    });
  });
});
