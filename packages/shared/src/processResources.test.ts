import { describe, expect, it, vi } from "vitest";
import {
  attributeTree,
  classifyProbeError,
  cpuPercentBetween,
  createProcessTableReader,
  identityKey,
  parseLinuxStat,
  parseMacPs,
  parseWindowsCim,
  type ProcessRow,
} from "./processResources";

describe("process resource tables", () => {
  const mac = " 42 1 2048 61:23.45 Mon Nov  2 12:00:00 2026 /Applications/My App.app/My App";
  it("parses locale-fixed BSD dates and CPU time with optional days and hours", () => {
    const result = parseMacPs(mac + "\n 43 42 16 1-02:03:04 Mon Nov 2 12:00:00 2026 git", 42);
    expect(result.complete).toBe(true);
    expect(result.rows).toMatchObject([
      {
        name: "My App",
        cpuTimeMs: 3_683_450,
        rssBytes: 2_097_152,
        startedAt: Date.UTC(2026, 10, 2, 12),
      },
      { name: "git", cpuTimeMs: 93_784_000 },
    ]);
    expect(parseMacPs(mac + "x".repeat(4 * 1024 * 1024), 42)).toMatchObject({
      complete: false,
      failure: { kind: "tooLarge" },
    });
    expect(parseMacPs((mac + "\n").repeat(8193), 42).failure?.kind).toBe("tooLarge");
    expect(parseMacPs(mac, 2)).toMatchObject({ complete: false, failure: { kind: "parse" } });
  });
  it("marks any unparsed row incomplete and reports how many, never which", () => {
    const row = (pid: number) => ` ${pid} 1 16 0:00.01 Mon Nov 2 12:00:00 2026 worker`;
    const rows = (count: number, broken: number) =>
      [mac, ...Array.from({ length: count - 1 - broken }, (_, i) => row(100 + i))]
        .concat(Array.from({ length: broken }, () => "broken /Users/someone/secret row"))
        .join("\n");
    const oneIn200 = parseMacPs(rows(200, 1), 42);
    expect(oneIn200).toMatchObject({
      complete: false,
      failure: { kind: "parse", detail: "1 of 200 rows could not be parsed" },
    });
    expect(oneIn200.rows).toHaveLength(199);
    expect(oneIn200.failure?.detail).not.toContain("secret");
    expect(parseMacPs(rows(200, 10), 42).failure?.detail).toBe(
      "10 of 200 rows could not be parsed",
    );
  });
  it("reports why a probe failed: exit code with stderr, timeout, spawn error and cancellation", async () => {
    const self = mac.replace("42", String(process.pid));
    const read = (runner: Parameters<typeof createProcessTableReader>[0]) =>
      createProcessTableReader(runner, "darwin")();
    expect(
      await read(async () => ({
        stdout: "",
        code: 1,
        stderr: "ps: operation not permitted\n",
      })),
    ).toMatchObject({
      complete: false,
      failure: { kind: "exit", detail: "exit code 1: ps: operation not permitted" },
    });
    expect(await read(async () => ({ stdout: "", code: 1, stderr: "x".repeat(500) }))).toSatisfy(
      (table: { failure?: { detail: string } }) => table.failure!.detail.length <= 200,
    );
    // A timed-out or failed probe contributes no rows, even when its output parses.
    expect(await read(async () => ({ stdout: self, code: null, timedOut: true }))).toEqual(
      expect.objectContaining({
        rows: [],
        complete: false,
        failure: { kind: "timeout", detail: "no result within 2000 ms" },
      }),
    );
    expect(await read(async () => ({ stdout: self, code: 1 }))).toEqual(
      expect.objectContaining({ rows: [], failure: { kind: "exit", detail: "exit code 1" } }),
    );
    expect(await read(async () => ({ stdout: self, code: null, signal: "SIGKILL" }))).toEqual(
      expect.objectContaining({
        rows: [],
        failure: { kind: "exit", detail: "killed by SIGKILL" },
      }),
    );
    expect(
      await read(async () => {
        throw new Error("Command not found: ps");
      }),
    ).toMatchObject({ failure: { kind: "spawn", detail: "Command not found: ps" } });
    expect(
      await read(async () => {
        throw new Error("Process probe expired");
      }),
    ).toMatchObject({ failure: { kind: "timeout" } });
    // The echoed command line is shortened before classification and bounding.
    expect(
      await read(async () => {
        throw new Error("Failed to run ps -axo pid=,ppid=,rss=,time=,lstart=,comm=: spawn EPERM");
      }),
    ).toMatchObject({ failure: { kind: "permission", detail: "Failed to run ps: spawn EPERM" } });
    const controller = new AbortController();
    controller.abort();
    expect(
      await createProcessTableReader(
        async () => ({ stdout: self, code: 0 }),
        "darwin",
      )(controller.signal),
    ).toMatchObject({ complete: false, failure: { kind: "aborted" } });
    const clean = await read(async () => ({ stdout: self, code: 0 }));
    expect(clean.complete).toBe(true);
    expect(clean.failure).toBeUndefined();
  });
  it("classifies the long Windows query error past its echoed command", async () => {
    const runner = vi.fn(async (command: string, args: string[]) => {
      throw new Error(
        `${[command, ...args].join(" ")} exceeded stdout buffer limit (4194304 bytes).`,
      );
    });
    const table = await createProcessTableReader(runner, "win32")();
    expect(table.failure).toEqual({
      kind: "tooLarge",
      detail: "powershell.exe exceeded stdout buffer limit (4194304 bytes).",
    });
    expect(
      classifyProbeError(Object.assign(new Error("spawn failed"), { code: "EACCES" })).kind,
    ).toBe("permission");
  });
  it("reports which Linux getconf key failed and how", async () => {
    const read = (runner: Parameters<typeof createProcessTableReader>[0]) =>
      createProcessTableReader(runner, "linux")();
    expect(
      await read(async (_command, args) =>
        args[0] === "PAGESIZE"
          ? { stdout: "", code: null, timedOut: true }
          : { stdout: "100\n", code: 0 },
      ),
    ).toMatchObject({
      rows: [],
      complete: false,
      failure: { kind: "timeout", detail: "getconf PAGESIZE: no result within 2000 ms" },
    });
    expect(
      await read(async (_command, args) =>
        args[0] === "CLK_TCK"
          ? { stdout: "", code: 2, stderr: "getconf: invalid" }
          : { stdout: "4096\n", code: 0 },
      ),
    ).toMatchObject({
      failure: { kind: "exit", detail: "getconf CLK_TCK: exit code 2: getconf: invalid" },
    });
  });
  it("requires a clean probe and passes fixed locale and bounds", async () => {
    const runner = vi.fn(async () => ({ stdout: mac.replace("42", String(process.pid)), code: 1 }));
    const probe = createProcessTableReader(runner, "darwin");
    expect((await probe()).complete).toBe(false);
    expect(runner).toHaveBeenCalledExactlyOnceWith(
      "ps",
      ["-axo", "pid=,ppid=,rss=,time=,lstart=,comm="],
      expect.objectContaining({
        timeoutMs: 2000,
        maxBufferBytes: 4 * 1024 * 1024,
        env: expect.objectContaining({ LC_ALL: "C", TZ: "UTC" }),
      }),
    );
  });
  it("uses the last closing parenthesis in a Linux command name and drops zombies", () => {
    const stat = "42 (a ) b) S 1 0 0 0 0 0 0 0 0 0 800 400 0 0 0 0 0 0 520 0 128";
    expect(parseLinuxStat(stat, 4096, 100, 1_000_000)).toMatchObject({
      name: "a ) b",
      ppid: 1,
      cpuTimeMs: 12_000,
      startedAt: 1_005_200,
      rssBytes: 524_288,
    });
    expect(parseLinuxStat(stat.replace(" S ", " Z "), 4096, 100, 1_000_000)).toBeNull();
    expect(parseLinuxStat(stat.replace("a ) b", " "), 4096, 100, 1_000_000)?.name).toBe(
      "(unknown)",
    );
  });
  it("requires both the Windows frame delimiter and the observer row", () => {
    const row = "42|1|test.exe|2048|12345678901234567|400000|1790000000000";
    expect(parseWindowsCim(row + "\r\nEND\r\n", 42)).toMatchObject({
      complete: true,
      rows: [{ name: "test.exe", cpuTimeMs: Number(12345678901634567n) / 10000 }],
    });
    expect(parseWindowsCim(row, 42)).toMatchObject({
      complete: false,
      failure: { kind: "parse", detail: "the process query output ended early" },
    });
    expect(parseWindowsCim(row + "\nEND", 43).complete).toBe(false);
  });
  it("ignores reused PIDs and takes ownership from the nearest registered ancestor", () => {
    const row = (pid: number, ppid: number, name: string, startId = "1"): ProcessRow => ({
      pid,
      ppid,
      name,
      startId,
      cpuTimeMs: 500,
      rssBytes: 1024,
      startedAt: Number(startId),
    });
    const rows = [row(1, 0, "server"), row(2, 1, "shell"), row(3, 2, "codex", "2")];
    const owners = attributeTree(
      rows,
      new Map([
        [1, "server"],
        [2, "terminal"],
      ]),
    );
    expect(owners.get(3)).toBe("terminal");
    const cpu = cpuPercentBetween(
      new Map([
        [identityKey(rows[1]!), 200],
        ["3:1", 200],
      ]),
      rows,
      1000,
    );
    expect([...cpu]).toEqual([["2:1", 30]]);
  });
});
