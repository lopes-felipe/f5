/** Opt-in candidates for the live suite only. Production certification is separate. */
export function acceptsWorkflowCandidate(
  expected: string,
  launched: string | undefined,
  target: string | undefined,
) {
  return (
    launched === expected &&
    (expected === "1.5.32" ||
      expected === "1.6.0" ||
      (target === "win32-x64" && expected === "1.5.21"))
  );
}

export function workflowShellProbes(platform: NodeJS.Platform) {
  // PowerShell treats braces as script blocks and does not understand POSIX if/then.
  // Keep both commands in one request so a disallowed second command vetoes the whole list.
  return platform === "win32"
    ? {
        read: "echo F5_COMPOUND_BEGIN; cat README.md",
        trap: "cat README.md; npm --version",
        write: "echo changed > shell-ran.txt",
      }
    : {
        read: "if [ -f README.md ]; then { echo F5_COMPOUND_BEGIN; cat README.md; }; else echo missing; fi",
        trap: "{ cat README.md; npm --version; }",
        write: "touch shell-ran.txt",
      };
}
