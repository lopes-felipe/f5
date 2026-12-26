import { expect, it } from "vitest";
import { hasTerminalDescendant, parseProcStat } from "./remoteHost";

it("reads the parent and terminal from a proc stat line, even with spaces in the name", () => {
  expect(parseProcStat("4242 (node) S 4100 4242 4242 34816 4300 4194560 0")).toEqual({
    pid: 4242,
    ppid: 4100,
    tty: 34816,
  });
  expect(parseProcStat("77 (my (odd) name) R 1 77 77 0 -1 0")).toEqual({
    pid: 77,
    ppid: 1,
    tty: 0,
  });
  expect(parseProcStat("garbage")).toBeUndefined();
});

it("finds a terminal anywhere below the managed launcher and nowhere else", () => {
  const launcher = 100;
  const tree = [
    { pid: launcher, ppid: 1, tty: 0 },
    { pid: 101, ppid: launcher, tty: 0 }, // server
    { pid: 102, ppid: 101, tty: 0 }, // provider CLI on pipes
    { pid: 900, ppid: 1, tty: 34817 }, // the user's own SSH shell, not ours
  ];
  expect(hasTerminalDescendant(tree, launcher)).toBe(false);
  // A terminal shell the server spawned on a pty, and a build running under it.
  const withTerminal = [
    ...tree,
    { pid: 103, ppid: 101, tty: 34818 },
    { pid: 104, ppid: 103, tty: 34818 },
  ];
  expect(hasTerminalDescendant(withTerminal, launcher)).toBe(true);
  // A parent cycle in a racing snapshot cannot loop forever.
  expect(
    hasTerminalDescendant(
      [
        { pid: 5, ppid: 6, tty: 0 },
        { pid: 6, ppid: 5, tty: 0 },
      ],
      5,
    ),
  ).toBe(false);
});
