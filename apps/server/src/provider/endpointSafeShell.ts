import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { unwrapShellInvocation } from "./readOnlyWorkflowShell.ts";

/**
 * A guardrail for the "Endpoint-safe commands" setting: shell commands that corporate
 * endpoint-security software (behavioral threat protection) tends to read as hostile, and that an
 * agent rarely needs. It refuses the plain forms an agent writes by accident. It is NOT a security
 * boundary: a script or an obfuscated command gets past it, and the sandbox and approval modes stay
 * what keep an agent contained.
 *
 * It refuses four kinds of command:
 *
 * - listing every process (`ps -ax`, `pgrep`, `top`, `launchctl`);
 * - inspecting another vendor's executable (`strings`, `rg -a` or `grep -a`, anything that names
 *   the Claude SDK binary or something inside a `.app/Contents/MacOS`);
 * - reaching secrets and other agents' homes (`~/.ssh`, `~/.aws`, `~/.claude`, `~/.codex`,
 *   keychains, `security find-*`);
 * - a recursive `rm` or `find -delete` outside the thread's folder and the temporary directories.
 */
export interface EndpointSafeShellContext {
  /** The thread's working directory; a recursive delete may target anything inside it. */
  readonly cwd?: string | undefined;
  /** The user's home directory, matched in absolute form besides `~` and `$HOME`. */
  readonly homeDirectory?: string | undefined;
  /** Directories a recursive delete may target besides `cwd`. */
  readonly temporaryDirectories?: ReadonlyArray<string> | undefined;
}

const WRAPPER_PROGRAMS = new Set([
  "sudo",
  "env",
  "command",
  "builtin",
  "exec",
  "time",
  "nice",
  "nohup",
  "xargs",
]);
const SHELL_SEPARATORS = new Set([";", "&", "|", "\n", "(", ")", "`"]);

/** Programs that read another executable's bytes. */
const BINARY_INSPECTORS = new Set([
  "strings",
  "otool",
  "nm",
  "objdump",
  "lldb",
  "gdb",
  "xxd",
  "hexdump",
]);
const TEXT_SEARCHERS = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack"]);
/** Short options of `rg`/`grep`/`ag` that take a value, so the rest of a cluster is that value. */
const VALUE_TAKING_SHORT_FLAGS = new Set("ABCDEMTdefgjmrt");
const PROCESS_MONITORS = new Set(["top", "htop", "btop", "atop", "pgrep", "pkill", "killall"]);

const VENDOR_BINARY_PATH =
  /claude-agent-sdk-[a-z0-9-]+\/(?:[^/\s]+\/)*claude(?:\.exe)?$|\.app\/Contents\/(?:MacOS|Frameworks)\/|\.app\/Contents\/Resources\/app\.asar\.unpacked\//;
const HOME_PREFIX = String.raw`(?:~|\$HOME|\$\{HOME\}|/Users/[^/\s]+|/home/[^/\s]+)`;
const SENSITIVE_HOME_ENTRIES = String.raw`(?:\.ssh|\.aws|\.gnupg|\.netrc|\.config/gh|\.claude|\.codex|\.gemini|\.cursor|Library/Keychains)`;
const SENSITIVE_PATH = new RegExp(`^${HOME_PREFIX}/${SENSITIVE_HOME_ENTRIES}(?:/|$)`);
const HOME_ROOTED = /^(?:~|\$HOME|\$\{HOME\})(?:\/|$)/;

/** Splits on unquoted `; & | ( ) \`` and newlines, so a quoted `a|b` stays in one segment. */
function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (char === "\\" && quote !== "'") {
      current += char + (command[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (SHELL_SEPARATORS.has(char)) {
      segments.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments;
}

/** Words of one segment with quotes and escapes removed. */
function tokenize(segment: string): string[] {
  const words: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    if (char === "\\" && quote !== "'") {
      current += segment[index + 1] ?? "";
      started = true;
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) words.push(current);
      current = "";
      started = false;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) words.push(current);
  return words;
}

/** Drops leading `VAR=value` words and wrapper programs (`sudo`, `env`, `xargs`, …) with their flags. */
function programAndArguments(words: ReadonlyArray<string>): {
  readonly program: string;
  /** The program as written, with its directory: a path can be the thing that is refused. */
  readonly programWord: string;
  readonly args: ReadonlyArray<string>;
} | null {
  let rest = [...words];
  for (;;) {
    while (rest.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]!)) rest.shift();
    const first = rest[0];
    if (first === undefined) return null;
    if (!WRAPPER_PROGRAMS.has(NodePath.basename(first))) break;
    rest.shift();
    while (rest.length > 0 && (rest[0]!.startsWith("-") || /^\d+$/.test(rest[0]!))) rest.shift();
  }
  const [programWord, ...args] = rest;
  return programWord === undefined
    ? null
    : { program: NodePath.basename(programWord), programWord, args };
}

function isAllowedProcessLookup(program: string, args: ReadonlyArray<string>): boolean {
  if (program === "ps") {
    return args.some((arg, index) => {
      if (/^-p\S+$/.test(arg) || /^--pid=\S+$/.test(arg)) return true;
      return (arg === "-p" || arg === "--pid") && args[index + 1] !== undefined;
    });
  }
  // `lsof -i :3000` finds who holds a port; `lsof -p <pid>` inspects one process.
  if (program === "lsof") return args.some((arg) => /^-(?:i|p)/.test(arg));
  return false;
}

/** `-a`, `--text` or `--binary` on a searcher, which makes it read executables as text. */
function readsBinaryAsText(args: ReadonlyArray<string>): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === "--text" || arg === "--binary") return true;
    if (arg.startsWith("--") || !arg.startsWith("-") || arg.length < 2) continue;
    for (const flag of arg.slice(1)) {
      if (flag === "a") return true;
      if (VALUE_TAKING_SHORT_FLAGS.has(flag)) break;
    }
  }
  return false;
}

function isRecursive(args: ReadonlyArray<string>): boolean {
  return args.some(
    (arg) =>
      arg === "--recursive" ||
      (/^-[A-Za-z]+$/.test(arg) && (arg.includes("r") || arg.includes("R"))),
  );
}

function isInside(parent: string, child: string): boolean {
  const relative = NodePath.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
}

/** Why deleting `target` recursively is refused, or undefined when it stays inside the allowed roots. */
function deleteTargetRefusal(
  target: string,
  context: EndpointSafeShellContext,
): string | undefined {
  if (HOME_ROOTED.test(target) || target === "~") {
    return `it deletes inside the home directory (${target})`;
  }
  const roots = [
    ...(context.cwd ? [context.cwd] : []),
    ...(context.temporaryDirectories ?? []),
    NodeOs.tmpdir(),
    "/tmp",
    "/private/tmp",
    "/private/var/folders",
    "/var/folders",
  ];
  if (target.startsWith("$")) return undefined;
  if (NodePath.isAbsolute(target)) {
    return roots.some((root) => isInside(root, target))
      ? undefined
      : `it deletes ${target}, outside the thread's folder and the temporary directories`;
  }
  if (!context.cwd) {
    return target.split("/").includes("..")
      ? `it deletes ${target}, which can leave the thread's folder`
      : undefined;
  }
  return isInside(context.cwd, NodePath.resolve(context.cwd, target))
    ? undefined
    : `it deletes ${target}, which leaves the thread's folder`;
}

function bulkDeleteRefusal(
  program: string,
  args: ReadonlyArray<string>,
  context: EndpointSafeShellContext,
): string | undefined {
  if (program === "rm" && isRecursive(args)) {
    for (const target of args.filter((arg) => !arg.startsWith("-"))) {
      const reason = deleteTargetRefusal(target, context);
      if (reason) return reason;
    }
  }
  if (program === "find") {
    const deletes =
      args.includes("-delete") ||
      args.some((arg, index) => arg === "-exec" && /(?:^|\/)rm$/.test(args[index + 1] ?? ""));
    if (deletes) {
      const roots = [];
      for (const arg of args) {
        if (arg.startsWith("-") || arg === "(" || arg === "!") break;
        roots.push(arg);
      }
      for (const target of roots.length > 0 ? roots : ["."]) {
        const reason = deleteTargetRefusal(target, context);
        if (reason) return reason;
      }
    }
  }
  return undefined;
}

function sensitivePathMatcher(context: EndpointSafeShellContext): (word: string) => boolean {
  const home = context.homeDirectory?.replace(/\/+$/, "");
  const absolute = home
    ? new RegExp(`^${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/${SENSITIVE_HOME_ENTRIES}(?:/|$)`)
    : undefined;
  return (word) => SENSITIVE_PATH.test(word) || absolute?.test(word) === true;
}

/**
 * Why the endpoint-safe policy refuses `command`, or undefined when it may run. Every segment of a
 * compound command is checked, and a lone `bash -c '…'` is unwrapped first.
 */
export function endpointSafeShellRefusal(
  command: string,
  context: EndpointSafeShellContext = {},
): string | undefined {
  const isSensitivePath = sensitivePathMatcher(context);
  for (const segment of splitSegments(unwrapShellInvocation(command))) {
    const parsed = programAndArguments(tokenize(segment));
    if (!parsed) continue;
    const { program, programWord, args } = parsed;

    if (PROCESS_MONITORS.has(program) || program === "launchctl")
      return `\`${program}\` lists or signals processes beyond the ones you started. Track the process you started by its pid and use \`ps -p <pid>\` or \`kill <pid>\` for it`;
    if ((program === "ps" || program === "lsof") && !isAllowedProcessLookup(program, args))
      return `\`${program}\` without a pid lists every process on the machine. Use \`ps -p <pid>\`, or \`lsof -i :<port>\` for a port`;

    if (BINARY_INSPECTORS.has(program))
      return `\`${program}\` reads another executable's bytes. Read its documentation, \`--help\` output or the source instead`;
    if (TEXT_SEARCHERS.has(program) && readsBinaryAsText(args))
      return `\`${program}\` with \`-a\`/\`--text\` reads binaries as text. Search source files without it, or read the tool's documentation`;
    if (
      ["bun", "node", "deno", "tsx"].includes(program) &&
      args.some((arg) => arg === "-e" || arg === "--eval" || arg === "-p" || arg === "-pe") &&
      args.some((arg) => arg.includes("resolveBundledClaudeExecutable"))
    )
      return "resolving and then running or scanning the bundled Claude executable is refused. Read the SDK's package metadata or documentation instead";
    if (
      program !== "ls" &&
      [programWord, ...args].some((word) => VENDOR_BINARY_PATH.test(word) && !word.startsWith("-"))
    )
      return "it runs or reads another vendor's bundled executable. Read the SDK's package metadata or documentation instead";

    if (program === "security" && /^(?:find|dump|export|delete)-/.test(args[0] ?? ""))
      return "`security` reads or changes the keychain";
    const sensitive = [programWord, ...args].find((word) => isSensitivePath(word));
    if (sensitive)
      return `${sensitive} holds credentials or another agent's data. Work inside the thread's folder and ask the user to provide what you need`;

    const deletion = bulkDeleteRefusal(program, args, context);
    if (deletion) return `a recursive delete is refused because ${deletion}`;
  }
  return undefined;
}

/** What an agent is told when the policy refuses its command: it did not run, and why. */
export function endpointSafeRefusalMessage(reason: string): string {
  return `F5 refused this command, so it did not run: ${reason}. "Endpoint-safe commands" is on for this machine because its security software terminates F5 for this kind of command. Do not retry it or work around it: choose another approach, or tell the user what you need.`;
}
