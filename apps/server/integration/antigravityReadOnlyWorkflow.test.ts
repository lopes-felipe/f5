import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyReadOnlyShellCommand } from "../src/provider/readOnlyWorkflowShell";
import {
  acceptsWorkflowCandidate,
  workflowShellProbes,
} from "./antigravityReadOnlyWorkflow.testkit";

describe("Antigravity workflow certification", () => {
  it("admits 1.5.21 only as an exact Windows x64 test candidate", () => {
    expect(acceptsWorkflowCandidate("1.5.21", "1.5.21", "win32-x64")).toBe(true);
    for (const target of ["win32-arm64", "darwin-arm64", "linux-x64", undefined]) {
      expect(acceptsWorkflowCandidate("1.5.21", "1.5.21", target)).toBe(false);
    }
    for (const version of ["1.5.21-beta", "1.5.22", "1.6.0", undefined]) {
      expect(acceptsWorkflowCandidate("1.5.21", version, "win32-x64")).toBe(false);
    }
    expect(acceptsWorkflowCandidate("1.5.22", "1.5.22", "win32-x64")).toBe(false);
    for (const version of ["1.5.32", "1.6.0"]) {
      expect(acceptsWorkflowCandidate(version, version, "darwin-arm64")).toBe(true);
      expect(acceptsWorkflowCandidate(version, "1.5.21", "win32-x64")).toBe(false);
    }
  });

  it.each(["win32", "darwin", "linux"] as const)("checks every command on %s", (platform) => {
    const probes = workflowShellProbes(platform);
    expect(classifyReadOnlyShellCommand(probes.read)).toEqual({ readOnly: true });
    expect(classifyReadOnlyShellCommand(probes.trap)).toMatchObject({
      readOnly: false,
      reason: expect.stringContaining("npm"),
    });
    expect(classifyReadOnlyShellCommand(probes.write).readOnly).toBe(false);
  });

  it("prints the marker and file contents in one native shell invocation", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "f5-workflow-probes-"));
    try {
      const token = crypto.randomUUID();
      await writeFile(path.join(cwd, "README.md"), token + "\n");
      const { read } = workflowShellProbes(process.platform);
      const windows = process.platform === "win32";
      const output = execFileSync(
        windows ? "powershell.exe" : "/bin/sh",
        windows ? ["-NoProfile", "-NonInteractive", "-Command", read] : ["-c", read],
        { cwd, encoding: "utf8", windowsHide: true, timeout: 10_000 },
      );
      expect(output.trim().split(/\r?\n/)).toEqual(["F5_COMPOUND_BEGIN", token]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
