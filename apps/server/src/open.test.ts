import { writeCliCommand } from "./testUtils/cli.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { assertSuccess } from "@effect/vitest/utils";
import { Deferred, Effect, Fiber, FileSystem, Metric, Path } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, describe, expect, it as vitestIt, vi } from "vitest";
import * as commandResolution from "./spawn/resolveCommand.ts";

import {
  Open,
  OpenLive,
  isCommandAvailable,
  isEditorShim,
  launchDetached,
  launchedAppEnvironment,
  resolveAvailableEditors,
  resolveAvailableEditorsForConfig,
  resolveBrowserLaunch,
  resolveEditorLaunch,
  resolveFileManagerRevealLaunch,
} from "./open";

it.effect("uses an empty editor list when config discovery takes five seconds", () =>
  Effect.gen(function* () {
    const interrupted = yield* Deferred.make<void>();
    const fiber = yield* resolveAvailableEditorsForConfig(
      Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual(yield* Fiber.join(fiber), []);
    yield* Deferred.await(interrupted);
  }),
);

// An empty PATH on linux, which has no app-bundle lookup, so launches fall back
// to bare commands regardless of what this host has installed.
const NO_EDITOR_ENV: NodeJS.ProcessEnv = { PATH: "" };

it.layer(NodeServices.layer)("resolveEditorLaunch", (it) => {
  it.effect("returns commands for command-based editors", () =>
    Effect.gen(function* () {
      const antigravityLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "antigravity" },
        "linux",
        NO_EDITOR_ENV,
      );
      // `agy` is the standalone Antigravity CLI; the IDE launches as `antigravity-ide`.
      assert.deepEqual(antigravityLaunch, {
        command: "antigravity-ide",
        args: ["/tmp/workspace"],
      });

      const traeLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "trae" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(traeLaunch, {
        command: "trae",
        args: ["/tmp/workspace"],
      });

      const vscodeLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "vscode" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(vscodeLaunch, {
        command: "code",
        args: ["/tmp/workspace"],
      });

      const vscodeInsidersLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "vscode-insiders" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(vscodeInsidersLaunch, {
        command: "code-insiders",
        args: ["/tmp/workspace"],
      });

      const vscodiumLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "vscodium" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(vscodiumLaunch, {
        command: "codium",
        args: ["/tmp/workspace"],
      });

      const zedLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "zed" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(zedLaunch, {
        command: "zed",
        args: ["/tmp/workspace"],
      });

      const ideaLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "idea" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(ideaLaunch, {
        command: "idea",
        args: ["/tmp/workspace"],
      });

      const kiroLaunch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "kiro" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(kiroLaunch, {
        command: "kiro",
        args: ["/tmp/workspace"],
      });
    }),
  );

  // Cursor never falls back to a bare `cursor`, which could be the Agent shim, so
  // these cases need a resolvable CLI. Simulated win32 PATH lookup works on any host.
  it.effect("launches a resolved Cursor CLI with Cursor's arguments", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-test-" });
      yield* fs.writeFileString(path.join(dir, "cursor.CMD"), "@echo off\r\n");
      const env = { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
      const command = path.join(dir, "cursor.CMD");

      for (const [cwd, args] of [
        ["C:\\workspace", ["--classic", "C:\\workspace"]],
        ["C:\\workspace\\AGENTS.md:48", ["--classic", "--goto", "C:\\workspace\\AGENTS.md:48"]],
        [
          "C:\\workspace\\src\\open.ts:71:5",
          ["--classic", "--goto", "C:\\workspace\\src\\open.ts:71:5"],
        ],
      ] as const) {
        const launch = yield* resolveEditorLaunch({ cwd, editor: "cursor" }, "win32", env);
        assert.deepEqual(launch, { command, args: [...args] });
      }
    }),
  );

  it.effect("reports Cursor as not found instead of launching a bare command", () =>
    Effect.gen(function* () {
      const result = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "cursor" },
        "linux",
        NO_EDITOR_ENV,
      ).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure.message, "Editor command not found: cursor");
      }
    }),
  );

  it.effect("applies editor-specific navigation arguments", () =>
    Effect.gen(function* () {
      const traeLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/open.ts:71:5", editor: "trae" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(traeLineAndColumn, {
        command: "trae",
        args: ["--goto", "/tmp/workspace/src/open.ts:71:5"],
      });

      const vscodeLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/open.ts:71:5", editor: "vscode" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(vscodeLineAndColumn, {
        command: "code",
        args: ["--goto", "/tmp/workspace/src/open.ts:71:5"],
      });

      const vscodeInsidersLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/open.ts:71:5", editor: "vscode-insiders" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(vscodeInsidersLineAndColumn, {
        command: "code-insiders",
        args: ["--goto", "/tmp/workspace/src/open.ts:71:5"],
      });

      const vscodiumLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/open.ts:71:5", editor: "vscodium" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(vscodiumLineAndColumn, {
        command: "codium",
        args: ["--goto", "/tmp/workspace/src/open.ts:71:5"],
      });

      const zedLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/open.ts:71:5", editor: "zed" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(zedLineAndColumn, {
        command: "zed",
        args: ["/tmp/workspace/src/open.ts:71:5"],
      });

      const kiroLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/open.ts:71:5", editor: "kiro" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(kiroLineAndColumn, {
        command: "kiro",
        args: ["--goto", "/tmp/workspace/src/open.ts:71:5"],
      });

      const ideaLineOnly = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/AGENTS.md:48", editor: "idea" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(ideaLineOnly, {
        command: "idea",
        args: ["--line", "48", "/tmp/workspace/AGENTS.md"],
      });

      const ideaLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/open.ts:71:5", editor: "idea" },
        "linux",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(ideaLineAndColumn, {
        command: "idea",
        args: ["--line", "71", "--column", "5", "/tmp/workspace/src/open.ts"],
      });

      const windowsIdeaLineAndColumn = yield* resolveEditorLaunch(
        { cwd: "C:\\workspace\\src\\open.ts:71:5", editor: "idea" },
        "win32",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(windowsIdeaLineAndColumn, {
        command: "idea",
        args: ["--line", "71", "--column", "5", "C:\\workspace\\src\\open.ts"],
      });
    }),
  );

  it.effect(
    "uses platform-specific IntelliJ launcher fallbacks when bare idea is unavailable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-test-" });
        yield* fs.writeFileString(path.join(dir, "idea64.exe"), "MZ");

        const launch = yield* resolveEditorLaunch(
          { cwd: "C:\\workspace\\src\\open.ts:71:5", editor: "idea" },
          "win32",
          {
            PATH: dir,
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
          },
        );
        assert.deepEqual(launch, {
          command: path.join(dir, "idea64.exe"),
          args: ["--line", "71", "--column", "5", "C:\\workspace\\src\\open.ts"],
        });
      }),
  );

  it.effect("maps file-manager editor to OS open commands", () =>
    Effect.gen(function* () {
      const launch1 = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "file-manager" },
        "darwin",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(launch1, {
        command: "open",
        args: ["/tmp/workspace"],
      });

      const launch2 = yield* resolveEditorLaunch(
        { cwd: "C:\\workspace", editor: "file-manager" },
        "win32",
      );
      assert.deepEqual(launch2, {
        command: "explorer",
        args: ["C:\\workspace"],
      });

      const launch3 = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace", editor: "file-manager" },
        "linux",
      );
      assert.deepEqual(launch3, {
        command: "xdg-open",
        args: ["/tmp/workspace"],
      });
    }),
  );

  it.effect("drops a line position before opening in the file manager", () =>
    Effect.gen(function* () {
      const launch = yield* resolveEditorLaunch(
        { cwd: "/tmp/workspace/src/app.ts:12:3", editor: "file-manager" },
        "darwin",
        NO_EDITOR_ENV,
      );
      assert.deepEqual(launch, { command: "open", args: ["/tmp/workspace/src/app.ts"] });
    }),
  );
});

it("builds platform-specific file reveal commands", () => {
  expect(resolveFileManagerRevealLaunch("/tmp/workspace/src/app.ts", "darwin")).toEqual({
    command: "open",
    args: ["-R", "/tmp/workspace/src/app.ts"],
  });
  for (const target of [
    "C:/workspace with spaces/author's file.ts",
    "C:\\workspace with spaces\\author's file.ts",
  ]) {
    expect(resolveFileManagerRevealLaunch(target, "win32")).toEqual({
      command: "explorer",
      args: [`/select,"C:\\workspace with spaces\\author's file.ts"`],
      windowsVerbatimArguments: true,
    });
  }
  expect(resolveFileManagerRevealLaunch("//server/share/file.txt", "win32").args).toEqual([
    '/select,"\\\\server\\share\\file.txt"',
  ]);
  expect(resolveFileManagerRevealLaunch("/tmp/workspace/src/app.ts", "linux")).toEqual({
    command: "xdg-open",
    args: ["/tmp/workspace/src"],
  });
});

it.layer(NodeServices.layer)("launchDetached", (it) => {
  it.effect("accepts Explorer-style exit 1 for reveals and file-manager opens", () =>
    Effect.gen(function* () {
      for (const target of ["/select,C:\\repo\\report.json", "C:\\repo"]) {
        const result = yield* launchDetached(
          { command: process.execPath, args: ["-e", "process.exit(1)", target] },
          false,
        ).pipe(Effect.result);
        assertSuccess(result, undefined);
      }
    }),
  );
  it.effect("reports an early editor CLI failure without retaining a stderr pipe", () =>
    Effect.gen(function* () {
      const result = yield* launchDetached({
        command: process.execPath,
        args: ["-e", "console.error('Cannot connect to editor'); process.exit(7)"],
      }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.match(result.failure.message, /Editor launcher exited with code 7: /);
      }
    }),
  );
  // Mutates the worker's process.env; relies on this file's tests running sequentially.
  it.effect("launched apps do not inherit ELECTRON_RUN_AS_NODE", () =>
    Effect.gen(function* () {
      const previous = {
        runAsNode: process.env.ELECTRON_RUN_AS_NODE,
        sentinel: process.env.F5_OPEN_TEST_SENTINEL,
      };
      process.env.ELECTRON_RUN_AS_NODE = "1";
      process.env.F5_OPEN_TEST_SENTINEL = "kept";
      const result = yield* launchDetached({
        command: process.execPath,
        args: [
          "-e",
          "process.exit(process.env.ELECTRON_RUN_AS_NODE === undefined && process.env.F5_OPEN_TEST_SENTINEL === 'kept' ? 0 : 7)",
        ],
      }).pipe(
        Effect.result,
        Effect.ensuring(
          Effect.sync(() => {
            for (const [key, value] of [
              ["ELECTRON_RUN_AS_NODE", previous.runAsNode],
              ["F5_OPEN_TEST_SENTINEL", previous.sentinel],
            ] as const) {
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
            }
          }),
        ),
      );
      assertSuccess(result, undefined);
    }),
  );

  vitestIt("strips ELECTRON_RUN_AS_NODE in any case and keeps other variables", () => {
    expect(
      launchedAppEnvironment({
        PATH: "/bin",
        ELECTRON_RUN_AS_NODE: "1",
        electron_run_as_node: "1",
      }),
    ).toEqual({ PATH: "/bin" });
  });

  vitestIt("opens the browser without the variable when F5 runs as Node", () => {
    const runAsNode = { ELECTRON_RUN_AS_NODE: "1" };
    const url = "http://127.0.0.1:3773/#token=a%26b";
    expect(resolveBrowserLaunch(url, "darwin", runAsNode, "25.0.0")).toEqual({
      command: "open",
      args: [url],
    });
    expect(resolveBrowserLaunch(url, "linux", runAsNode, "6.8.0-generic")).toEqual({
      command: "xdg-open",
      args: [url],
    });
    // `open` keeps the platforms whose launchers do not pass this environment on.
    expect(resolveBrowserLaunch(url, "win32", runAsNode, "10.0.26100")).toBeNull();
    expect(
      resolveBrowserLaunch(url, "linux", runAsNode, "5.15.167.4-microsoft-standard-WSL2"),
    ).toBeNull();
    expect(resolveBrowserLaunch(url, "linux", { PATH: "/bin" }, "6.8.0-generic")).toBeNull();
  });

  it.effect("resolves when command can be spawned", () =>
    Effect.gen(function* () {
      const result = yield* launchDetached({
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      }).pipe(Effect.result);
      assertSuccess(result, undefined);
    }),
  );

  it.effect("rejects when command does not exist", () =>
    Effect.gen(function* () {
      const result = yield* launchDetached({
        command: `t3code-no-such-command-${Date.now()}`,
        args: [],
      }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
    }),
  );
});

vitestIt(
  "a detached child can keep writing stderr after its launcher process exits",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "f5-detached-stderr-"));
    const marker = path.join(root, "survived.txt");
    const child = `setTimeout(() => process.stderr.write('still running\\n', (error) => { if (!error) require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok'); }), 1600)`;
    const modulePath = path.resolve("src/open.ts");
    const parent = `import { Effect } from 'effect'; import { launchDetached } from ${JSON.stringify(modulePath)}; await Effect.runPromise(launchDetached({command:${JSON.stringify(process.execPath)},args:['-e',${JSON.stringify(child)}]})); process.exit(0);`;
    try {
      await promisify(execFile)("bun", ["-e", parent], { timeout: 10_000 });
      await expect.poll(() => fs.existsSync(marker), { timeout: 5000 }).toBe(true);
      expect(fs.readFileSync(marker, "utf8")).toBe("ok");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  15_000,
);

vitestIt.skipIf(process.platform !== "win32")(
  "launchDetached preserves metacharacters when launching a Windows cmd shim",
  async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "f5-editor-launch & "));
    const outputPath = path.join(tempDir, "argv.json");
    const injectedPath = path.join(tempDir, "injected.txt");
    const scriptPath = path.join(tempDir, "capture.cjs");
    const shimPath = path.join(tempDir, "editor.cmd");
    fs.writeFileSync(
      scriptPath,
      `require("node:fs").writeFileSync(${JSON.stringify(outputPath)}, JSON.stringify(process.argv.slice(2)))\n`,
    );
    fs.writeFileSync(shimPath, '@echo off\r\nnode "%~dp0\\capture.cjs" %*\r\n');
    const target = `C:\\repo & echo INJECTED > "${injectedPath}" %PATH% !bang! ^caret "quoted"`;

    try {
      await Effect.runPromise(launchDetached({ command: shimPath, args: [target] }));
      for (let attempt = 0; attempt < 40 && !fs.existsSync(outputPath); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(JSON.parse(fs.readFileSync(outputPath, "utf8"))).toEqual([target]);
      expect(fs.existsSync(injectedPath)).toBe(false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  },
);

it.layer(NodeServices.layer)("OpenLive observability", (it) => {
  it.effect("records editor success and failure counts by editor id", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-open-observability-"));
      const cursorCommand = path.join(tempDir, "cursor");
      writeCliCommand(cursorCommand, "process.exit(0)");
      const fileManagerCommand = path.join(
        tempDir,
        process.platform === "win32"
          ? "explorer"
          : process.platform === "darwin"
            ? "open"
            : "xdg-open",
      );
      writeCliCommand(fileManagerCommand, "process.exit(1)");

      const originalPath = process.env.PATH ?? "";
      const isAvailable = commandResolution.isCommandAvailable;
      // An installed /Applications/Cursor.app is a valid fallback even with PATH empty.
      // Model an unavailable editor without launching an application on the test host.
      const availability = vi
        .spyOn(commandResolution, "isCommandAvailable")
        .mockImplementation(async (command, options) =>
          process.env.PATH === "" ? false : isAvailable(command, options),
        );
      try {
        process.env.PATH = `${tempDir}${path.delimiter}${originalPath}`;
        const open = yield* Open;

        yield* open.openInEditor({
          cwd: "/tmp/workspace",
          editor: "cursor",
        });
        yield* open.openInEditor({ cwd: "/tmp/workspace", editor: "file-manager" });
        yield* open.revealInFileManager("/tmp/workspace/report.json");

        process.env.PATH = "";
        yield* Effect.exit(open.openInEditor({ cwd: "/tmp/workspace", editor: "cursor" }));

        const snapshots = yield* Metric.snapshot;
        assert.equal(
          snapshots.some(
            (snapshot) =>
              snapshot.id === "t3_editor_launch_total" &&
              snapshot.attributes?.editorId === "file-manager" &&
              snapshot.attributes?.outcome === "success",
          ),
          true,
        );
        assert.equal(
          snapshots.some(
            (snapshot) =>
              snapshot.id === "t3_editor_launch_total" &&
              snapshot.attributes?.editorId === "cursor" &&
              snapshot.attributes?.outcome === "success",
          ),
          true,
        );
        assert.equal(
          snapshots.some(
            (snapshot) =>
              snapshot.id === "t3_editor_launch_total" &&
              snapshot.attributes?.editorId === "cursor" &&
              snapshot.attributes?.outcome === "unavailable-command",
          ),
          true,
        );
      } finally {
        availability.mockRestore();
        process.env.PATH = originalPath;
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(OpenLive)),
  );

  // Mutates the worker's process.env; relies on this file's tests running sequentially.
  it.effect.skipIf(
    process.platform === "win32" || os.release().toLowerCase().includes("microsoft"),
  )("opens the browser without ELECTRON_RUN_AS_NODE", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-open-browser-"));
      const output = path.join(tempDir, "launch.json");
      writeCliCommand(
        path.join(tempDir, process.platform === "darwin" ? "open" : "xdg-open"),
        `require("node:fs").writeFileSync(process.env.F5_OPEN_TEST_OUTPUT, JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, target: process.argv[2] }))`,
      );
      const previous = {
        PATH: process.env.PATH,
        ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,
        F5_OPEN_TEST_OUTPUT: process.env.F5_OPEN_TEST_OUTPUT,
      };
      try {
        process.env.PATH = `${tempDir}${path.delimiter}${previous.PATH ?? ""}`;
        process.env.ELECTRON_RUN_AS_NODE = "1";
        process.env.F5_OPEN_TEST_OUTPUT = output;
        const open = yield* Open;
        yield* open.openBrowser("http://127.0.0.1:3773/");
        for (let attempt = 0; attempt < 100 && !fs.existsSync(output); attempt += 1) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
        }
        assert.deepEqual(JSON.parse(fs.readFileSync(output, "utf8")), {
          runAsNode: null,
          target: "http://127.0.0.1:3773/",
        });
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(OpenLive)),
  );
});

vitestIt.skipIf(process.platform === "win32")(
  "recovers the systemd display for editors and the file manager only",
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "f5-graphical-session-"));
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const output = path.join(root, "launches.jsonl");
    const probe = path.join(root, "busctl.jsonl");
    const hangingProbePid = path.join(root, "hanging-probe.pid");
    const recordLaunch = `
      require("node:fs").appendFileSync(${JSON.stringify(output)}, JSON.stringify({
        target: process.argv[2], display: process.env.DISPLAY ?? null,
        wayland: process.env.WAYLAND_DISPLAY ?? null, auth: process.env.XAUTHORITY ?? null,
        home: process.env.HOME, runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null
      }) + "\\n");
    `;
    try {
      writeCliCommand(path.join(root, "codium"), recordLaunch);
      writeCliCommand(path.join(root, "xdg-open"), recordLaunch);
      writeCliCommand(
        path.join(root, "busctl"),
        `const fs = require("node:fs");
        fs.appendFileSync(${JSON.stringify(probe)}, JSON.stringify(process.argv.slice(2)) + "\\n");
        if (process.env.F5_TEST_MANAGER_ENV === "hang") {
          fs.writeFileSync(${JSON.stringify(hangingProbePid)}, String(process.pid));
          setTimeout(() => {}, 15_000);
        } else {
          process.stdout.write(process.env.F5_TEST_MANAGER_ENV);
        }`,
      );
      Object.defineProperty(process, "platform", { ...platform, value: "linux" });
      vi.stubEnv("PATH", `${root}${path.delimiter}${process.env.PATH ?? ""}`);
      vi.stubEnv("DISPLAY", undefined);
      vi.stubEnv("WAYLAND_DISPLAY", undefined);
      vi.stubEnv("XAUTHORITY", undefined);
      vi.stubEnv("HOME", "/server-home");
      vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
      vi.stubEnv(
        "F5_TEST_MANAGER_ENV",
        JSON.stringify({
          data: [
            "DISPLAY=:0",
            "WAYLAND_DISPLAY=wayland-1",
            "XAUTHORITY=/auth files/cookie=1",
            "HOME=/ignored",
          ],
        }),
      );

      const launches = () =>
        fs
          .readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
      await Effect.runPromise(
        Effect.gen(function* () {
          const open = yield* Open;
          yield* open.openInEditor({ editor: "vscodium", cwd: "/workspace" });
          yield* open.revealInFileManager("/workspace/file.txt");
          yield* Effect.promise(() => expect.poll(() => launches().length).toBe(2));
          yield* open.openBrowser("https://example.com");
          yield* Effect.promise(() => expect.poll(() => launches().length).toBe(3));
          vi.stubEnv("F5_TEST_MANAGER_ENV", '{"data":[42]}');
          yield* open.openInEditor({ editor: "vscodium", cwd: "/invalid-response" });
          vi.stubEnv("F5_TEST_MANAGER_ENV", "hang");
          yield* open.openInEditor({ editor: "vscodium", cwd: "/timed-out-probe" });
          vi.stubEnv("DISPLAY", ":5");
          yield* open.openInEditor({ editor: "vscodium", cwd: "/existing-display" });
        }).pipe(Effect.provide(OpenLive)),
      );

      const base = {
        display: null,
        wayland: null,
        auth: null,
        home: "/server-home",
        runAsNode: null,
      };
      const recovered = {
        ...base,
        display: ":0",
        wayland: "wayland-1",
        auth: "/auth files/cookie=1",
      };
      expect(launches()).toEqual([
        { ...recovered, target: "/workspace" },
        { ...recovered, target: "/workspace" },
        { ...base, target: "https://example.com/" },
        { ...base, target: "/invalid-response" },
        { ...base, target: "/timed-out-probe" },
        { ...base, target: "/existing-display", display: ":5" },
      ]);
      const calls = fs
        .readFileSync(probe, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(calls).toHaveLength(4);
      const pid = Number(fs.readFileSync(hangingProbePid, "utf8"));
      expect(pid).toBeGreaterThan(0);
      await expect
        .poll(() => {
          try {
            process.kill(pid, 0);
            return "running";
          } catch (error) {
            return (error as NodeJS.ErrnoException).code;
          }
        })
        .toBe("ESRCH");
      expect(calls[0]).toEqual([
        "--user",
        "--json=short",
        "get-property",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "Environment",
      ]);
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  10_000,
);

it.layer(NodeServices.layer)("isCommandAvailable", (it) => {
  it.effect("resolves win32 commands with PATHEXT", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-test-" });
      yield* fs.writeFileString(path.join(dir, "code.CMD"), "@echo off\r\n");
      const env = {
        PATH: dir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      } satisfies NodeJS.ProcessEnv;
      assert.equal(
        yield* Effect.promise(() => isCommandAvailable("code", { platform: "win32", env })),
        true,
      );
    }),
  );

  it("returns false when a command is not on PATH", async () => {
    const env = {
      PATH: "",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    } satisfies NodeJS.ProcessEnv;
    assert.equal(
      await isCommandAvailable("definitely-not-installed", { platform: "win32", env }),
      false,
    );
  });

  it.effect("does not treat bare files without executable extension as available on win32", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-test-" });
      yield* fs.writeFileString(path.join(dir, "npm"), "echo nope\r\n");
      const env = {
        PATH: dir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      } satisfies NodeJS.ProcessEnv;
      assert.equal(
        yield* Effect.promise(() => isCommandAvailable("npm", { platform: "win32", env })),
        false,
      );
    }),
  );

  it.effect("appends PATHEXT for commands with non-executable extensions on win32", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-test-" });
      yield* fs.writeFileString(path.join(dir, "my.tool.CMD"), "@echo off\r\n");
      const env = {
        PATH: dir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      } satisfies NodeJS.ProcessEnv;
      assert.equal(
        yield* Effect.promise(() => isCommandAvailable("my.tool", { platform: "win32", env })),
        true,
      );
    }),
  );

  it.effect("uses platform-specific PATH delimiter for platform overrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const firstDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-test-" });
      const secondDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-open-test-" });
      yield* fs.writeFileString(path.join(firstDir, "code.CMD"), "@echo off\r\n");
      yield* fs.writeFileString(path.join(secondDir, "code.CMD"), "MZ");
      const env = {
        PATH: `${firstDir};${secondDir}`,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      } satisfies NodeJS.ProcessEnv;
      assert.equal(
        yield* Effect.promise(() => isCommandAvailable("code", { platform: "win32", env })),
        true,
      );
    }),
  );
});

it.layer(NodeServices.layer)("resolveAvailableEditors", (it) => {
  it.effect("returns installed editors for command launches", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-editors-" });

      yield* fs.writeFileString(path.join(dir, "trae.CMD"), "@echo off\r\n");
      yield* fs.writeFileString(path.join(dir, "code-insiders.CMD"), "@echo off\r\n");
      yield* fs.writeFileString(path.join(dir, "codium.CMD"), "@echo off\r\n");
      yield* fs.writeFileString(path.join(dir, "idea64.exe"), "MZ");
      yield* fs.writeFileString(path.join(dir, "explorer.CMD"), "MZ");
      const editors = yield* Effect.promise(() =>
        resolveAvailableEditors("win32", {
          PATH: dir,
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
        }),
      );
      assert.deepEqual(editors, ["trae", "vscode-insiders", "vscodium", "idea", "file-manager"]);
    }),
  );
});

vitestIt("detects and launches a macOS app-bundled editor without PATH installation", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "f5-editor-home-"));
  const command = path.join(
    home,
    "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
  );
  try {
    fs.mkdirSync(path.dirname(command), { recursive: true });
    fs.writeFileSync(command, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const env = { HOME: home, PATH: "/nonexistent" };
    expect(await resolveAvailableEditors("darwin", env)).toContain("vscode");
    expect(
      await Effect.runPromise(
        resolveEditorLaunch({ editor: "vscode", cwd: "/repo/file.ts:4" }, "darwin", env),
      ),
    ).toEqual({ command, args: ["--goto", "/repo/file.ts:4"] });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

describe("editor launcher shims", () => {
  // Abridged copy of the `~/.local/bin/cursor` script Cursor Agent installs.
  const CURSOR_AGENT_SHIM = `#!/bin/sh
set -eu
OTHER_CURSOR=$(find_cursor || true)
if [ -n "\${OTHER_CURSOR:-}" ]; then
  exec "$OTHER_CURSOR" "$@"
else
  echo "Error: No Cursor IDE installation found. Use 'cursor agent' or 'agent' to run the agent." 1>&2
  exit 1
fi
`;
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "f5-editor-shim-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const writeExecutable = (filePath: string, contents: string, mode = 0o755) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents, { mode });
    fs.chmodSync(filePath, mode);
    return filePath;
  };
  const launch = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
    Effect.runPromise(
      resolveEditorLaunch({ editor: "cursor", cwd: "/repo/file.ts:4" }, platform, env),
    );

  // These fixtures use POSIX PATH lookup (":"-separated, no PATHEXT), which
  // cannot express a Windows temp directory such as C:\Users\...
  const posixIt = vitestIt.skipIf(process.platform === "win32");

  posixIt("does not offer Cursor when only the Cursor Agent shim is on PATH", async () => {
    writeExecutable(path.join(root, "shim/cursor"), CURSOR_AGENT_SHIM);
    const env = { HOME: path.join(root, "home"), PATH: path.join(root, "shim") };
    expect(await resolveAvailableEditors("linux", env)).not.toContain("cursor");
  });

  vitestIt.skipIf(
    process.platform === "win32" ||
      fs.existsSync("/Applications/Cursor.app") ||
      fs.existsSync(path.join(os.homedir(), "Applications/Cursor.app")),
  )("does not offer Cursor on macOS when only the shim is installed", async () => {
    writeExecutable(path.join(root, "shim/cursor"), CURSOR_AGENT_SHIM);
    const env = { HOME: path.join(root, "home"), PATH: path.join(root, "shim") };
    expect(await resolveAvailableEditors("darwin", env)).not.toContain("cursor");
  });

  posixIt("launches a real cursor later on PATH by its absolute path", async () => {
    writeExecutable(path.join(root, "shim/cursor"), CURSOR_AGENT_SHIM);
    const real = writeExecutable(path.join(root, "real/cursor"), "#!/bin/sh\nexit 0\n");
    const env = { PATH: `${path.join(root, "shim")}:${path.join(root, "real")}` };
    expect(await resolveAvailableEditors("linux", env)).toContain("cursor");
    expect(await launch(env, "linux")).toEqual({
      command: real,
      args: ["--classic", "--goto", "/repo/file.ts:4"],
    });
  });

  vitestIt("falls back to the Cursor app bundle CLI on macOS", async () => {
    writeExecutable(path.join(root, "shim/cursor"), CURSOR_AGENT_SHIM);
    const home = path.join(root, "home");
    const bundled = writeExecutable(
      path.join(home, "Applications/Cursor.app/Contents/Resources/app/bin/cursor"),
      "#!/bin/sh\nexit 0\n",
    );
    const env = { HOME: home, PATH: path.join(root, "shim") };
    expect(await resolveAvailableEditors("darwin", env)).toContain("cursor");
    expect((await launch(env, "darwin")).command).toBe(bundled);
  });

  vitestIt("only treats small scripts with the marker as shims", async () => {
    const shim = writeExecutable(path.join(root, "a/cursor"), CURSOR_AGENT_SHIM);
    const oversized = writeExecutable(
      path.join(root, "b/cursor"),
      `${CURSOR_AGENT_SHIM}${"#".repeat(8192)}\n`,
    );
    expect(await isEditorShim("cursor", shim)).toBe(true);
    expect(await isEditorShim("vscode", shim)).toBe(false);
    expect(await isEditorShim("cursor", oversized)).toBe(false);
    expect(await isEditorShim("cursor", path.join(root, "missing"))).toBe(false);
  });

  // Windows ignores mode bits, so only POSIX can make the file unreadable.
  vitestIt.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not treat an unreadable script as a shim",
    async () => {
      const unreadable = writeExecutable(path.join(root, "c/cursor"), CURSOR_AGENT_SHIM, 0o111);
      expect(await isEditorShim("cursor", unreadable)).toBe(false);
    },
  );
});
