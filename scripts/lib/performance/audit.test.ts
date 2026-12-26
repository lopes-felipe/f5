import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("../../performance.ts", import.meta.url));
const launch = (file: string, command: string[]) =>
  spawn("bun", [script, "audit", "--output=" + file, "--", ...command], {
    stdio: ["ignore", "pipe", "pipe"],
  });

it("preserves a failed command's exit code and refuses to overwrite its report", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "f5-audit-"));
  try {
    const file = path.join(directory, "audit.json");
    const command = ["bun", "-e", "process.exit(7)"];
    const child = launch(file, command);
    expect((await once(child, "exit"))[0]).toBe(7);
    const written = await readFile(file, "utf8");
    expect(JSON.parse(written)).toMatchObject({ exitCode: 7, command, interrupted: null });
    const duplicate = launch(file, command);
    expect((await once(duplicate, "exit"))[0]).not.toBe(0);
    expect(await readFile(file, "utf8")).toBe(written);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32").each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)(
  "writes an interrupted audit on %s and stops the workload process group",
  async (signal, code) => {
    const directory = await mkdtemp(path.join(tmpdir(), "f5-audit-signal-"));
    const file = path.join(directory, "audit.json");
    const child = launch(file, ["/bin/sh", "-c", "(echo ready; exec sleep 15) & wait"]);
    try {
      const exited = once(child, "exit");
      const ready = once(child.stdout!, "data", { signal: AbortSignal.timeout(3000) });
      expect(String((await ready)[0])).toContain("ready");
      // The workload grandchild owns a copy of the pipe. An audit exit alone
      // would leave the pipe open until the grandchild also stopped.
      const closed = once(child, "close", { signal: AbortSignal.timeout(4000) });
      child.kill(signal);
      const [status] = await Promise.all([exited, closed]);
      expect(status[0]).toBe(code);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
        interrupted: signal,
        exitCode: code,
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await rm(directory, { recursive: true, force: true });
    }
  },
  10_000,
);

it.skipIf(process.platform !== "darwin")(
  "does not mistake a denied probe for zero usage",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "f5-audit-denied-"));
    try {
      const file = path.join(directory, "audit.json");
      const bun = spawnSync("which", ["bun"], { encoding: "utf8" }).stdout.trim();
      const child = spawn(bun, [script, "audit", "--output=" + file, "--", "/bin/sleep", "0.5"], {
        env: { ...process.env, PATH: directory },
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect((await once(child, "exit"))[0]).toBe(0);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
        peakProcessCount: null,
        peakResidentBytes: null,
        observedCpuSecondsByClass: null,
        coverage: { identitiesRemainingAtEnd: null },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "samples an already observed worker after its launcher exits",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "f5-audit-drain-"));
    try {
      const file = path.join(directory, "audit.json");
      const child = launch(file, ["/bin/sh", "-c", "sleep 4 >/dev/null 2>&1 & sleep 2"]);
      expect((await once(child, "exit"))[0]).toBe(0);
      const report = JSON.parse(await readFile(file, "utf8")) as {
        samples: Array<{ processes: Array<{ orphaned: boolean }> }>;
      };
      expect(report.samples.some((sample) => sample.processes.some((row) => row.orphaned))).toBe(
        true,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  12_000,
);

it.skipIf(process.platform !== "linux")(
  "stops an identified process group when interrupted during the drain",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "f5-audit-drain-signal-"));
    const file = path.join(directory, "audit.json");
    const child = launch(file, ["/bin/sh", "-c", "sleep 15 & sleep 1.5; echo leaving"]);
    try {
      const closed = once(child, "close", { signal: AbortSignal.timeout(6000) });
      await once(child.stdout!, "data", { signal: AbortSignal.timeout(4000) });
      await new Promise((resolve) => setTimeout(resolve, 300));
      child.kill("SIGINT");
      expect((await closed)[0]).toBe(130);
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
        interrupted: "SIGINT",
        exitCode: 130,
        cleanupIncomplete: false,
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await rm(directory, { recursive: true, force: true });
    }
  },
  10_000,
);
