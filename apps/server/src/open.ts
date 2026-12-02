/**
 * Open - Browser/editor launch service interface.
 *
 * Owns process launch helpers for opening URLs in a browser and workspace
 * paths in a configured editor.
 *
 * @module Open
 */
import { execFile, spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import NodeOs from "node:os";
import NodePath from "node:path";
import { promisify } from "node:util";

import { EDITORS, type EditorId } from "@t3tools/contracts";
import { Cause, Effect, Exit, Layer, Option, Schema, ServiceMap } from "effect";

import { editorLaunchTotal, increment } from "./observability/Metrics.ts";
import {
  isCommandAvailable,
  resolveExecutables,
  resolveInvocation,
} from "./spawn/resolveCommand.ts";

export { isCommandAvailable } from "./spawn/resolveCommand.ts";

// ==============================
// Definitions
// ==============================

export class OpenError extends Schema.TaggedErrorClass<OpenError>()("OpenError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect),
}) {}

export interface OpenInEditorInput {
  readonly cwd: string;
  readonly editor: EditorId;
}

interface EditorLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly windowsVerbatimArguments?: boolean;
}

export function resolveFileManagerRevealLaunch(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): EditorLaunch {
  switch (platform) {
    case "darwin":
      return { command: "open", args: ["-R", targetPath] };
    case "win32": {
      const windowsPath = targetPath.replaceAll("/", "\\");
      // Explorer parses /select itself and needs quotes around just the path.
      // A quote is invalid in a Windows filename, so never pass it verbatim.
      if (windowsPath.includes('"')) {
        return { command: "explorer", args: [`/select,${windowsPath}`] };
      }
      return {
        command: "explorer",
        args: [`/select,"${windowsPath}"`],
        windowsVerbatimArguments: true,
      };
    }
    default:
      return { command: "xdg-open", args: [NodePath.posix.dirname(targetPath)] };
  }
}

// Treat a trailing :line[:column] suffix as editor navigation metadata. This is
// intentionally ambiguous for literal paths ending in :<digits>, but it matches
// the existing VS Code-style convention and still handles Windows drive letters
// because the drive colon is not the final colon before the numeric suffix.
const POSITIONAL_TARGET_PATTERN = /^(.*?):(\d+)(?::(\d+))?$/;

function parseTargetPosition(target: string): {
  path: string;
  line: string | undefined;
  column: string | undefined;
} | null {
  const match = POSITIONAL_TARGET_PATTERN.exec(target);
  if (!match?.[1] || !match[2]) {
    return null;
  }

  return {
    path: match[1],
    line: match[2],
    column: match[3],
  };
}

function resolveEditorArgs(editorId: EditorId, target: string): ReadonlyArray<string> {
  const editor = EDITORS.find((entry) => entry.id === editorId);
  if (!editor) {
    return [target];
  }

  if (editor.id === "idea") {
    const parsedTarget = parseTargetPosition(target);
    if (!parsedTarget) {
      return [target];
    }

    return [
      ...(parsedTarget.line ? ["--line", parsedTarget.line] : []),
      ...(parsedTarget.column ? ["--column", parsedTarget.column] : []),
      parsedTarget.path,
    ];
  }

  const baseArgs = editor.id === "cursor" ? ["--classic"] : [];
  const parsedTarget = parseTargetPosition(target);
  if (editor.supportsGoto === true && parsedTarget) {
    return [...baseArgs, "--goto", target];
  }

  return [...baseArgs, target];
}

const macEditorAppNames: Partial<Record<EditorId, readonly string[]>> = {
  vscode: ["Visual Studio Code"],
  "vscode-insiders": ["Visual Studio Code - Insiders"],
  idea: ["IntelliJ IDEA", "IntelliJ IDEA CE", "IntelliJ IDEA Ultimate"],
  // `Antigravity.app` is the separate Hub, not the IDE.
  antigravity: ["Antigravity IDE"],
};

function resolveEditorCommandCandidates(
  editor: (typeof EDITORS)[number],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  if (!editor.command) {
    return [];
  }

  if (platform === "darwin") {
    const roots = [...(env.HOME ? [NodePath.join(env.HOME, "Applications")] : []), "/Applications"];
    return [
      editor.command,
      ...roots.flatMap((root) =>
        (macEditorAppNames[editor.id] ?? [editor.label]).flatMap((name) => {
          const contents = NodePath.join(root, `${name}.app`, "Contents");
          return editor.id === "idea" || editor.id === "zed"
            ? [NodePath.join(contents, "MacOS", editor.id === "zed" ? "cli" : editor.command)]
            : [
                NodePath.join(contents, "Resources/app/bin", editor.command),
                NodePath.join(contents, "Resources/app/bin/code"),
              ];
        }),
      ),
    ];
  }
  if (editor.id !== "idea") {
    return [editor.command];
  }

  // IntelliJ installs do not always expose a bare `idea` launcher on PATH.
  switch (platform) {
    case "win32":
      return [editor.command, "idea64.exe"];
    case "linux":
      return [editor.command, "idea.sh"];
    default:
      return [editor.command];
  }
}

/**
 * Launchers that share an editor's command name but do not open the editor.
 * Cursor Agent installs `~/.local/bin/cursor`, which forwards to the IDE's CLI
 * when another `cursor` is on PATH and otherwise prints this message and exits 1.
 */
const EDITOR_SHIM_MARKERS: Partial<Record<EditorId, string>> = {
  cursor: "No Cursor IDE installation found",
};
const MAX_EDITOR_SHIM_BYTES = 4096;

export async function isEditorShim(editorId: EditorId, filePath: string): Promise<boolean> {
  const marker = EDITOR_SHIM_MARKERS[editorId];
  if (!marker) return false;
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > MAX_EDITOR_SHIM_BYTES) return false;
    return (await readFile(filePath, "utf8")).includes(marker);
  } catch {
    return false;
  }
}

/** Absolute paths of usable editor executables, in preference order, shims removed. */
async function resolveEditorExecutables(
  editor: (typeof EDITORS)[number],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyArray<string>> {
  const executables: string[] = [];
  for (const candidate of resolveEditorCommandCandidates(editor, platform, env)) {
    for (const executable of await resolveExecutables(candidate, env, { platform })) {
      if (!(await isEditorShim(editor.id, executable))) executables.push(executable);
    }
  }
  return executables;
}

async function resolveEditorCommand(
  editor: (typeof EDITORS)[number],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  // Launch the accepted path itself: a bare command would resolve through PATH
  // again and could land on a skipped shim.
  const executable = (await resolveEditorExecutables(editor, platform, env))[0];
  if (executable) return executable;
  // The bare name would only reach a shim; report the editor as missing instead.
  return EDITOR_SHIM_MARKERS[editor.id] ? null : editor.command!;
}

function fileManagerCommandForPlatform(platform: NodeJS.Platform): string {
  switch (platform) {
    case "darwin":
      return "open";
    case "win32":
      return "explorer";
    default:
      return "xdg-open";
  }
}

export async function resolveAvailableEditors(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReadonlyArray<EditorId>> {
  const available: EditorId[] = [];

  for (const editor of EDITORS) {
    const commandAvailable = editor.command
      ? (await resolveEditorExecutables(editor, platform, env)).length > 0
      : await isCommandAvailable(fileManagerCommandForPlatform(platform), {
          platform,
          env,
        });
    if (commandAvailable) {
      available.push(editor.id);
    }
  }

  return available;
}

export function resolveAvailableEditorsForConfig(
  discovery: Effect.Effect<ReadonlyArray<EditorId>, OpenError> = Effect.tryPromise({
    try: () => resolveAvailableEditors(),
    catch: (cause) => new OpenError({ message: "Editor discovery failed", cause }),
  }),
) {
  return discovery.pipe(
    Effect.timeoutOption("5 seconds"),
    Effect.map(Option.getOrElse(() => [])),
    Effect.catch(() => Effect.succeed([])),
  );
}

/**
 * OpenShape - Service API for browser and editor launch actions.
 */
export interface OpenShape {
  /**
   * Open a URL target in the default browser.
   */
  readonly openBrowser: (target: string) => Effect.Effect<void, OpenError>;

  /**
   * Open a workspace path in a selected editor integration.
   *
   * Launches the editor as a detached process so server startup is not blocked.
   */
  readonly openInEditor: (input: OpenInEditorInput) => Effect.Effect<void, OpenError>;

  /** Reveal a file in the platform file manager without opening the file itself. */
  readonly revealInFileManager: (targetPath: string) => Effect.Effect<void, OpenError>;
}

/**
 * Open - Service tag for browser/editor launch operations.
 */
export class Open extends ServiceMap.Service<Open, OpenShape>()("t3/open") {}

// ==============================
// Implementations
// ==============================

export const resolveEditorLaunch = Effect.fnUntraced(function* (
  input: OpenInEditorInput,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<EditorLaunch, OpenError> {
  const parsed = parseTargetPosition(input.cwd);
  const path = parsed?.path ?? input.cwd;
  if (!path || path.startsWith("-") || path.includes("\0")) {
    return yield* new OpenError({ message: "Invalid editor target." });
  }
  // Resolve with the target platform's rules, not the host's: bare `node:path` on a Windows host
  // would turn a POSIX target like `/tmp/workspace` into `D:\tmp\workspace`.
  const pathFormat = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const absolutePath = pathFormat.resolve(path);
  const target = parsed
    ? absolutePath + ":" + parsed.line + (parsed.column ? ":" + parsed.column : "")
    : absolutePath;
  yield* Effect.annotateCurrentSpan({
    "open.editor": input.editor,
    "open.targetKind": parsed ? "file-position" : "path",
    "open.platform": platform,
  });
  const editorDef = EDITORS.find((editor) => editor.id === input.editor);
  if (!editorDef) {
    return yield* new OpenError({ message: `Unknown editor: ${input.editor}` });
  }

  if (editorDef.command) {
    const command = yield* Effect.promise(() => resolveEditorCommand(editorDef, platform, env));
    if (!command) {
      return yield* new OpenError({ message: `Editor command not found: ${editorDef.command}` });
    }
    return { command, args: resolveEditorArgs(editorDef.id, target) };
  }

  if (editorDef.id !== "file-manager") {
    return yield* new OpenError({ message: `Unsupported editor: ${input.editor}` });
  }

  // A file manager has no line to jump to, and `file.ts:12` is not a path.
  return { command: fileManagerCommandForPlatform(platform), args: [absolutePath] };
});

/**
 * The desktop app runs this server with ELECTRON_RUN_AS_NODE. A launched editor
 * or file manager passes its environment on to everything started from it, so
 * any Electron app opened from there would start as plain Node and exit.
 */
export function launchedAppEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !isRunAsNodeKey(key)));
}

function isRunAsNodeKey(key: string): boolean {
  return key.toUpperCase() === "ELECTRON_RUN_AS_NODE";
}

/**
 * `open` always spawns with this process's environment. Under ELECTRON_RUN_AS_NODE
 * (the desktop `f5` CLI launcher) it would pick the system `open` or `xdg-open`, so
 * launch that opener here instead, without the variable. Windows, and WSL's
 * PowerShell handoff, do not pass this environment on, so `open` keeps them.
 */
export function resolveBrowserLaunch(
  target: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  osRelease: string = NodeOs.release(),
): EditorLaunch | null {
  if (!Object.keys(env).some(isRunAsNodeKey)) return null;
  if (platform === "darwin") return { command: "open", args: [target] };
  if (platform === "win32" || osRelease.toLowerCase().includes("microsoft")) return null;
  return { command: "xdg-open", args: [target] };
}

const decodeManagerEnvironment = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.String) })),
);
const graphicalSessionKeys = new Set(["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"]);
const execFileAsync = promisify(execFile);

const readGraphicalSessionEnvironment = Effect.fn("open.read-graphical-session")(function* (
  env: NodeJS.ProcessEnv,
) {
  if (process.platform !== "linux" || env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim()) {
    return env;
  }

  // A boot-started server can miss the display imported into systemd at login.
  // busctl returns raw values, including paths that systemctl would shell-quote.
  return yield* Effect.gen(function* () {
    const { stdout } = yield* Effect.tryPromise((signal) =>
      execFileAsync(
        "busctl",
        [
          "--user",
          "--json=short",
          "get-property",
          "org.freedesktop.systemd1",
          "/org/freedesktop/systemd1",
          "org.freedesktop.systemd1.Manager",
          "Environment",
        ],
        { env, signal },
      ),
    );
    const { data } = yield* decodeManagerEnvironment(stdout);
    const recovered = { ...env };
    for (const entry of data) {
      const separator = entry.indexOf("=");
      if (separator < 0) continue;
      const key = entry.slice(0, separator);
      if (graphicalSessionKeys.has(key)) recovered[key] = entry.slice(separator + 1);
    }
    return recovered;
  }).pipe(
    Effect.timeout("2 seconds"),
    Effect.catch(() => Effect.succeed(env)),
    Effect.tap((result) =>
      Effect.annotateCurrentSpan(
        "open.graphical_session",
        result.DISPLAY?.trim() || result.WAYLAND_DISPLAY?.trim() ? "recovered" : "unavailable",
      ),
    ),
  );
});

export const launchDetached = (
  launch: EditorLaunch,
  checkEarlyExit = true,
  env?: NodeJS.ProcessEnv,
) =>
  Effect.gen(function* () {
    yield* Effect.annotateCurrentSpan({
      "open.command": launch.command,
      "open.args_count": launch.args.length,
    });
    if (!(yield* Effect.promise(() => isCommandAvailable(launch.command)))) {
      return yield* new OpenError({ message: `Editor command not found: ${launch.command}` });
    }

    const launchEnv = env ?? launchedAppEnvironment();
    const invocation = yield* Effect.tryPromise({
      try: () => resolveInvocation(launch.command, launch.args, launchEnv),
      catch: (cause) => new OpenError({ message: "failed to spawn detached process", cause }),
    });
    yield* Effect.callback<void, OpenError>((resume) => {
      let child;
      try {
        child = spawn(invocation.file, [...invocation.args], {
          detached: true,
          env: launchEnv,
          stdio: "ignore",
          windowsHide: true,
          windowsVerbatimArguments:
            launch.windowsVerbatimArguments === true && invocation.kind === "native",
        });
      } catch (error) {
        return resume(
          Effect.fail(new OpenError({ message: "failed to spawn detached process", cause: error })),
        );
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearTimeout(timer);
        child.removeListener("spawn", handleSpawn);
        child.removeListener("exit", handleExit);
        child.removeListener("error", handleError);
        child.once("error", ignoreDetachedError);
        child.unref();
      };
      const finish = (error?: OpenError) => {
        if (finished) return;
        finished = true;
        cleanup();
        resume(error ? Effect.fail(error) : Effect.void);
      };
      // CLI launchers can spawn successfully and then immediately fail. Observe
      // that handoff briefly without waiting for a long-running editor to close.
      const handleSpawn = () => {
        if (checkEarlyExit) timer = setTimeout(() => finish(), 1000);
        else finish();
      };
      const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
        finish(
          code === 0
            ? undefined
            : new OpenError({
                message: signal
                  ? `Editor launcher terminated by ${signal}: ${launch.command}`
                  : `Editor launcher exited with code ${code}: ${launch.command}`,
              }),
        );
      };
      child.once("spawn", handleSpawn);
      child.once("exit", handleExit);
      const handleError = (cause: Error) =>
        finish(new OpenError({ message: "failed to spawn detached process", cause }));
      child.once("error", handleError);
      return Effect.sync(() => {
        finished = true;
        cleanup();
      });
    });
  });

// An interrupted spawn may still fail later, after its waiting fiber has gone.
function ignoreDetachedError(): void {
  /* No owner remains to notify. */
}

function classifyEditorLaunchFailure(error: OpenError): string {
  if (error.message.startsWith("Unknown editor:")) {
    return "unknown-editor";
  }
  if (error.message.startsWith("Unsupported editor:")) {
    return "unsupported-editor";
  }
  if (error.message.startsWith("Editor command not found:")) {
    return "unavailable-command";
  }
  return "spawn-failure";
}

const make = Effect.gen(function* () {
  const open = yield* Effect.tryPromise({
    try: () => import("open"),
    catch: (cause) => new OpenError({ message: "failed to load browser opener", cause }),
  });

  const openInEditor = Effect.fn("open.in-editor")(function* (input: OpenInEditorInput) {
    const launchExit = yield* Effect.exit(resolveEditorLaunch(input));
    if (Exit.isFailure(launchExit)) {
      const error = Cause.squash(launchExit.cause) as OpenError;
      yield* increment(editorLaunchTotal, {
        editorId: input.editor,
        outcome: classifyEditorLaunchFailure(error),
      });
      return yield* Effect.failCause(launchExit.cause);
    }

    const env = yield* readGraphicalSessionEnvironment(launchedAppEnvironment());
    const detachedExit = yield* Effect.exit(
      launchDetached(launchExit.value, input.editor !== "file-manager", env),
    );
    if (Exit.isFailure(detachedExit)) {
      const error = Cause.squash(detachedExit.cause) as OpenError;
      yield* increment(editorLaunchTotal, {
        editorId: input.editor,
        outcome: classifyEditorLaunchFailure(error),
      });
      return yield* Effect.failCause(detachedExit.cause);
    }

    yield* increment(editorLaunchTotal, {
      editorId: input.editor,
      outcome: "success",
    });
  });

  const revealInFileManager = Effect.fn("open.reveal-in-file-manager")(function* (
    targetPath: string,
  ) {
    const path = targetPath;
    if (!path || path.startsWith("-") || path.includes("\0"))
      return yield* new OpenError({ message: "Invalid file manager target." });
    const env = yield* readGraphicalSessionEnvironment(launchedAppEnvironment());
    const detachedExit = yield* Effect.exit(
      // Explorer can exit 1 after a successful handoff. File-manager launchers
      // retain spawn-only semantics on every platform.
      launchDetached(resolveFileManagerRevealLaunch(NodePath.resolve(path)), false, env),
    );
    if (Exit.isFailure(detachedExit)) {
      const error = Cause.squash(detachedExit.cause) as OpenError;
      yield* increment(editorLaunchTotal, {
        editorId: "file-manager",
        outcome: classifyEditorLaunchFailure(error),
      });
      return yield* Effect.failCause(detachedExit.cause);
    }
    yield* increment(editorLaunchTotal, { editorId: "file-manager", outcome: "success" });
  });

  return {
    openBrowser: (target) => {
      let url: URL;
      try {
        url = new URL(target);
      } catch {
        return Effect.fail(new OpenError({ message: "Invalid browser URL." }));
      }
      if (!/^https?:\/\//iu.test(target) || /\p{Cc}/u.test(target) || url.username || url.password)
        return Effect.fail(new OpenError({ message: "Invalid browser URL." }));
      const launch = resolveBrowserLaunch(url.href);
      return launch
        ? launchDetached(launch, false)
        : Effect.tryPromise({
            try: () => open.default(url.href),
            catch: () => new OpenError({ message: "Browser auto-open failed" }),
          }).pipe(Effect.asVoid);
    },
    openInEditor: (input) => openInEditor(input).pipe(Effect.withSpan("open.in-editor")),
    revealInFileManager: (targetPath) =>
      revealInFileManager(targetPath).pipe(Effect.withSpan("open.reveal-in-file-manager")),
  } satisfies OpenShape;
});

export const OpenLive = Layer.effect(Open, make);
