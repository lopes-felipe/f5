import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { sshControlArgs, sshForwardArgs, sshMasterArgs, sshMuxArgs } from "./command";
import { MAX_UNIX_SOCKET_PATH_BYTES, SSH_CONTROL_SOCKET_SUFFIX } from "./socketPaths";

const exec = promisify(execFile);
const fixtureHost = process.env.F5_TEST_SSH_HOST;
const fixtureConfig = process.env.F5_TEST_SSH_CONFIG;

// The fixture is a disposable SSH host with a pinned host key and Python 3.
it.skipIf(!fixtureHost || !fixtureConfig || process.platform === "win32")(
  "opens a real OpenSSH control socket and stream-local forward at the 103-byte boundary",
  async () => {
    const host = fixtureHost!;
    const scratch = await mkdtemp("/tmp/f5-ssh-");
    const socketAt = (name: string, bytes: number) =>
      join(scratch, "x".repeat(bytes - Buffer.byteLength(scratch) - name.length - 2), name);
    const control = socketAt("ctl", MAX_UNIX_SOCKET_PATH_BYTES - SSH_CONTROL_SOCKET_SUFFIX.length);
    const forward = socketAt("fwd", MAX_UNIX_SOCKET_PATH_BYTES);
    let master: ChildProcess | undefined;
    let listener: ChildProcess | undefined;
    const run = (args: string[]) => exec("ssh", args, { timeout: 5000 });
    try {
      await mkdir(dirname(control), { mode: 0o700 });
      await mkdir(dirname(forward), { mode: 0o700 });
      let masterError = "";
      master = spawn("ssh", ["-F", fixtureConfig!, ...sshMasterArgs(host, control, "yes")], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      master.stderr?.on("data", (chunk) => {
        masterError += chunk.toString();
      });
      await expect
        .poll(
          async () => {
            if (master?.exitCode !== null) throw new Error(masterError);
            return run(sshControlArgs(host, control, "check")).then(
              () => true,
              () => false,
            );
          },
          { timeout: 5000 },
        )
        .toBe(true);

      const source = [
        "import os, socket, tempfile",
        "with tempfile.TemporaryDirectory(prefix='f5-ssh-', dir='/tmp') as root:",
        "    path = os.path.join(root, 'sock')",
        "    with socket.socket(socket.AF_UNIX) as server:",
        "        server.settimeout(10)",
        "        server.bind(path)",
        "        server.listen(1)",
        "        print(path, flush=True)",
        "        with server.accept()[0] as client:",
        "            client.sendall(b'socket-ok')",
      ].join("\n");
      // Send the script via stdin so the mux command contains only validated words.
      const remote = spawn("ssh", sshMuxArgs(host, control, ["python3", "-"]), { stdio: "pipe" });
      listener = remote;
      remote.stdin.end(source);
      const lines = createInterface({ input: remote.stdout });
      const address = await lines[Symbol.asyncIterator]().next();
      lines.close();
      if (address.done) throw new Error("SSH fixture exited before publishing its socket.");
      await writeFile(forward, "", { flag: "wx" });
      await run(sshForwardArgs(host, control, forward, address.value));
      const payload = await new Promise<string>((resolve, reject) => {
        const client = createConnection(forward);
        let chunks = "";
        client.setTimeout(3000, () => client.destroy(new Error("Forward timed out")));
        client.on("data", (chunk) => {
          chunks += chunk.toString();
        });
        client.once("error", reject);
        client.once("end", () => resolve(chunks));
      });
      expect(payload).toBe("socket-ok");
      const stopped = once(master, "exit");
      await run(sshControlArgs(host, control, "exit"));
      await stopped;
      await expect(run(sshMuxArgs(host, control, ["true"]))).rejects.toThrow();
    } finally {
      if (master?.exitCode === null) {
        await run(sshControlArgs(host, control, "exit")).catch(() => undefined);
        master.kill();
      }
      listener?.kill();
      await delay(50);
      await rm(scratch, { recursive: true, force: true });
    }
  },
  20_000,
);
