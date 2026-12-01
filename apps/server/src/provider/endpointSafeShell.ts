import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { isShellProgram } from "./readOnlyWorkflowShell.ts";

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
  /**
   * The thread's folder, the only project root a recursive delete may target. A request's own
   * directory never widens it.
   */
  readonly cwd?: string | undefined;
  /** Where the command runs, which relative paths resolve against. Defaults to `cwd`. */
  readonly workingDirectory?: string | undefined;
  /** The user's home directory, matched in absolute form besides `~` and `$HOME`. */
  readonly homeDirectory?: string | undefined;
  /** Directories a recursive delete may target besides `cwd`. */
  readonly temporaryDirectories?: ReadonlyArray<string> | undefined;
}

/**
 * Programs that run the command that follows them. `valueFlags` take the next word as an operand,
 * and `operands` counts the positional words before the command (`timeout 5 cmd`).
 */
const WRAPPER_PROGRAMS: Record<
  string,
  { readonly valueFlags: ReadonlySet<string>; readonly operands: number }
> = {
  sudo: {
    valueFlags: new Set([
      "-u",
      "-g",
      "-h",
      "-p",
      "-C",
      "-D",
      "-R",
      "-T",
      "-U",
      "--user",
      "--group",
    ]),
    operands: 0,
  },
  env: { valueFlags: new Set(["-u", "-C", "--unset", "--chdir"]), operands: 0 },
  command: { valueFlags: new Set(), operands: 0 },
  builtin: { valueFlags: new Set(), operands: 0 },
  exec: { valueFlags: new Set(["-a"]), operands: 0 },
  time: { valueFlags: new Set(["-f", "-o"]), operands: 0 },
  nice: { valueFlags: new Set(["-n", "--adjustment"]), operands: 0 },
  nohup: { valueFlags: new Set(), operands: 0 },
  timeout: { valueFlags: new Set(["-s", "-k", "--signal", "--kill-after"]), operands: 1 },
  xargs: {
    valueFlags: new Set([
      "-I",
      "-n",
      "-P",
      "-L",
      "-s",
      "-E",
      "-d",
      "-a",
      "--max-args",
      "--max-procs",
    ]),
    operands: 0,
  },
};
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
/** Short options that take a value, so the rest of a cluster is that value. They differ by tool. */
const VALUE_TAKING_SHORT_FLAGS: Record<string, ReadonlySet<string>> = {
  rg: new Set("ABCEMTdefgjmrt"),
  ag: new Set("ABCGgmpQ"),
  ack: new Set("ABCmx"),
  grep: new Set("ABCDdefm"),
};
const valueTakingShortFlags = (program: string): ReadonlySet<string> =>
  VALUE_TAKING_SHORT_FLAGS[program] ?? VALUE_TAKING_SHORT_FLAGS.grep!;
const PROCESS_MONITORS = new Set(["top", "htop", "btop", "atop", "pgrep", "pkill", "killall"]);

const CLAUDE_SDK_BINARY_PATH = /claude-agent-sdk-[a-z0-9-]+\/(?:[^/\s]+\/)*claude(?:\.exe)?$/;
/** An application bundle's executable. One built inside the thread's folder is the thread's own. */
const APP_BUNDLE_PATH =
  /\.app\/Contents\/(?:MacOS|Frameworks)\/|\.app\/Contents\/Resources\/app\.asar\.unpacked\//;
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
    // An unquoted `#` at the start of a word comments out the rest of the line.
    if (char === "#" && (current === "" || /\s$/.test(current))) {
      while (index + 1 < command.length && command[index + 1] !== "\n") index += 1;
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

/** The bodies of `$(…)` and backtick substitutions inside double quotes, which `splitSegments` keeps whole. */
function quotedSubstitutions(command: string): string[] {
  const bodies: string[] = [];
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (char === "\\" && quote !== "'") {
      index += 1;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (char === '"') {
      quote = quote === '"' ? undefined : '"';
      continue;
    }
    if (quote !== '"') {
      if (char === "'") quote = "'";
      continue;
    }
    if (char === "$" && command[index + 1] === "(") {
      let depth = 1;
      let end = index + 2;
      for (; end < command.length && depth > 0; end += 1) {
        if (command[end] === "(") depth += 1;
        else if (command[end] === ")") depth -= 1;
      }
      bodies.push(command.slice(index + 2, depth === 0 ? end - 1 : end));
    } else if (char === "`") {
      const end = command.indexOf("`", index + 1);
      bodies.push(command.slice(index + 1, end === -1 ? command.length : end));
    }
  }
  return bodies;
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

/**
 * Drops leading `VAR=value` words and wrapper programs (`sudo -u root`, `env -u X`, `timeout 5`,
 * `xargs`, …) with their options and operands, so the program that actually runs is classified.
 */
function programAndArguments(words: ReadonlyArray<string>): {
  readonly program: string;
  /** The program as written, with its directory: a path can be the thing that is refused. */
  readonly programWord: string;
  readonly args: ReadonlyArray<string>;
} | null {
  const rest = [...words];
  for (;;) {
    while (rest.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]!)) rest.shift();
    const first = rest[0];
    if (first === undefined) return null;
    const wrapper = WRAPPER_PROGRAMS[NodePath.basename(first)];
    if (!wrapper) break;
    rest.shift();
    while (rest.length > 0 && rest[0]!.startsWith("-") && rest[0] !== "--") {
      const flag = rest.shift()!;
      if (wrapper.valueFlags.has(flag)) rest.shift();
    }
    if (rest[0] === "--") rest.shift();
    if (rest.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]!)) continue;
    rest.splice(0, wrapper.operands);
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

/**
 * `-a`, `--text` or `--binary` on a searcher (or ripgrep's `-uuu`), which makes it read executables
 * as text.
 */
function readsBinaryAsText(program: string, args: ReadonlyArray<string>): boolean {
  const valueTaking = valueTakingShortFlags(program);
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === "--text" || arg === "--binary") return true;
    if (arg.startsWith("--") || !arg.startsWith("-") || arg.length < 2) continue;
    let unrestricted = 0;
    for (const flag of arg.slice(1)) {
      if (flag === "a") return true;
      if (flag === "u" && program === "rg" && ++unrestricted >= 3) return true;
      if (valueTaking.has(flag)) break;
    }
  }
  return false;
}

/**
 * The words of a search command that are paths, leaving out the pattern: `rg -n '~/.claude/' src`
 * searches source for a string and reads nothing under `~/.claude`.
 */
function searchPathWords(program: string, args: ReadonlyArray<string>): string[] {
  const valueTaking = valueTakingShortFlags(program);
  const words: string[] = [];
  let patternGiven = false;
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!positionalOnly && arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (!positionalOnly && arg.startsWith("-") && arg.length > 1) {
      if (/^--(?:regexp|file)$/.test(arg)) {
        patternGiven = true;
        index += 1;
      } else if (/^--(?:regexp|file)=/.test(arg)) {
        patternGiven = true;
      } else if (!arg.startsWith("--")) {
        const cluster = arg.slice(1);
        for (let offset = 0; offset < cluster.length; offset += 1) {
          const flag = cluster[offset]!;
          if (!valueTaking.has(flag)) continue;
          if (flag === "e" || flag === "f") patternGiven = true;
          if (offset === cluster.length - 1) index += 1;
          break;
        }
      }
      continue;
    }
    if (!patternGiven) {
      patternGiven = true;
      continue;
    }
    words.push(arg);
  }
  return words;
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

/** The directory a command runs in, followed through `cd`. */
interface WorkingDirectory {
  /** Where relative paths resolve; undefined when the caller gave no directory. */
  path: string | undefined;
  /** A `cd` went somewhere F5 can't resolve (`cd "$X"`, `cd -`), so relative paths mean nothing. */
  lost: boolean;
}

const HOME_PREFIX_ONLY = /^(?:~|\$HOME|\$\{HOME\})/;

function expandHome(word: string, home: string | undefined): string | undefined {
  if (!HOME_ROOTED.test(word)) return word;
  return home ? home + word.replace(HOME_PREFIX_ONLY, "") : undefined;
}

function allowedDeleteRoots(context: EndpointSafeShellContext): string[] {
  return [
    ...(context.cwd ? [context.cwd] : []),
    ...(context.temporaryDirectories ?? []),
    NodeOs.tmpdir(),
    "/tmp",
    "/private/tmp",
    "/private/var/folders",
    "/var/folders",
  ];
}

/** Why deleting `target` recursively is refused, or undefined when it stays inside the allowed roots. */
function deleteTargetRefusal(
  target: string,
  context: EndpointSafeShellContext,
  directory: WorkingDirectory,
): string | undefined {
  const home = context.homeDirectory?.replace(/\/+$/, "");
  const expanded = expandHome(target, home);
  if (expanded === undefined) return `it deletes inside the home directory (${target})`;
  if (HOME_ROOTED.test(target) && expanded === home) return "it deletes the home directory";
  if (expanded.startsWith("$")) return undefined;
  const roots = allowedDeleteRoots(context);
  if (NodePath.isAbsolute(expanded)) {
    return roots.some((root) => isInside(root, expanded))
      ? undefined
      : `it deletes ${target}, outside the thread's folder and the temporary directories`;
  }
  if (directory.lost) {
    return `it deletes ${target} after a \`cd\` that F5 cannot resolve. Use an absolute path inside the thread's folder`;
  }
  const base = directory.path ?? context.cwd;
  if (!base) {
    return expanded.split("/").includes("..")
      ? `it deletes ${target}, which can leave the thread's folder`
      : undefined;
  }
  const resolved = NodePath.resolve(base, expanded);
  return roots.some((root) => isInside(root, resolved))
    ? undefined
    : `it deletes ${target}, which leaves the thread's folder`;
}

function bulkDeleteRefusal(
  program: string,
  args: ReadonlyArray<string>,
  context: EndpointSafeShellContext,
  directory: WorkingDirectory,
): string | undefined {
  if (program === "rm" && isRecursive(args)) {
    for (const target of args.filter((arg) => !arg.startsWith("-"))) {
      const reason = deleteTargetRefusal(target, context, directory);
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
        const reason = deleteTargetRefusal(target, context, directory);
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

/** Follows `cd`, `pushd` and `popd` so a later relative path resolves where the shell would. */
function followDirectoryChange(
  program: string,
  args: ReadonlyArray<string>,
  context: EndpointSafeShellContext,
  directory: WorkingDirectory,
): void {
  if (program === "popd") {
    directory.lost = true;
    return;
  }
  if (program !== "cd" && program !== "pushd") return;
  const target = args.find((arg) => !arg.startsWith("-") || arg === "-");
  const home = context.homeDirectory?.replace(/\/+$/, "");
  const expanded = target === undefined ? home : expandHome(target, home);
  const base = directory.path ?? context.cwd;
  if (
    expanded === undefined ||
    expanded === "-" ||
    /[$`*?[]/.test(expanded) ||
    (!NodePath.isAbsolute(expanded) && (directory.lost || !base))
  ) {
    directory.lost = true;
    return;
  }
  directory.path = NodePath.isAbsolute(expanded)
    ? NodePath.normalize(expanded)
    : NodePath.resolve(base!, expanded);
  directory.lost = false;
}

/** The script of `bash -c '…'`, `zsh -lc '…'` and the like. */
function shellScript(args: ReadonlyArray<string>): string | undefined {
  const flag = args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
  return flag === -1 ? undefined : args[flag + 1];
}

const MAX_NESTED_SHELLS = 4;

function inspect(
  command: string,
  context: EndpointSafeShellContext,
  isSensitivePath: (word: string) => boolean,
  directory: WorkingDirectory,
  depth: number,
): string | undefined {
  if (depth > MAX_NESTED_SHELLS) return undefined;
  for (const body of quotedSubstitutions(command)) {
    const reason = inspect(body, context, isSensitivePath, { ...directory }, depth + 1);
    if (reason) return reason;
  }
  for (const segment of splitSegments(command)) {
    const parsed = programAndArguments(tokenize(segment));
    if (!parsed) continue;
    const { program, programWord, args } = parsed;

    if (isShellProgram(program)) {
      const script = shellScript(args);
      if (script !== undefined) {
        const reason = inspect(script, context, isSensitivePath, { ...directory }, depth + 1);
        if (reason) return reason;
      }
    }

    if (PROCESS_MONITORS.has(program) || program === "launchctl")
      return `\`${program}\` lists or signals processes beyond the ones you started. Track the process you started by its pid and use \`ps -p <pid>\` or \`kill <pid>\` for it`;
    if ((program === "ps" || program === "lsof") && !isAllowedProcessLookup(program, args))
      return `\`${program}\` without a pid lists every process on the machine. Use \`ps -p <pid>\`, or \`lsof -i :<port>\` for a port`;

    if (BINARY_INSPECTORS.has(program))
      return `\`${program}\` reads another executable's bytes. Read its documentation, \`--help\` output or the source instead`;
    if (TEXT_SEARCHERS.has(program) && readsBinaryAsText(program, args))
      return `\`${program}\` with \`-a\`/\`--text\` reads binaries as text. Search source files without it, or read the tool's documentation`;
    if (
      ["bun", "node", "deno", "tsx"].includes(program) &&
      args.some((arg) => arg === "-e" || arg === "--eval" || arg === "-p" || arg === "-pe") &&
      args.some((arg) => arg.includes("resolveBundledClaudeExecutable"))
    )
      return "resolving and then running or scanning the bundled Claude executable is refused. Read the SDK's package metadata or documentation instead";

    // A searcher's pattern is text to find, not a path to read.
    const pathWords = [
      programWord,
      ...(TEXT_SEARCHERS.has(program) ? searchPathWords(program, args) : args),
    ];
    const base = directory.lost ? undefined : (directory.path ?? context.cwd);
    if (
      program !== "ls" &&
      pathWords.some((word) => {
        if (word.startsWith("-")) return false;
        if (CLAUDE_SDK_BINARY_PATH.test(word)) return true;
        if (!APP_BUNDLE_PATH.test(word)) return false;
        // An application the thread built inside its own folder is the thread's to run.
        const home = context.homeDirectory?.replace(/\/+$/, "");
        const path = expandHome(word, home);
        const resolved =
          path === undefined
            ? undefined
            : NodePath.isAbsolute(path)
              ? path
              : base
                ? NodePath.resolve(base, path)
                : undefined;
        return !(resolved && context.cwd && isInside(context.cwd, resolved));
      })
    )
      return "it runs or reads another vendor's bundled executable. Read the SDK's package metadata or documentation instead";

    if (program === "security" && /^(?:find|dump|export|delete)-/.test(args[0] ?? ""))
      return "`security` reads or changes the keychain";
    const sensitive = pathWords.find((word) => isSensitivePath(word));
    if (sensitive)
      return `${sensitive} holds credentials or another agent's data. Work inside the thread's folder and ask the user to provide what you need`;

    const deletion = bulkDeleteRefusal(program, args, context, directory);
    if (deletion) return `a recursive delete is refused because ${deletion}`;

    followDirectoryChange(program, args, context, directory);
  }
  return undefined;
}

/**
 * Why the endpoint-safe policy refuses `command`, or undefined when it may run. Every segment of a
 * compound command is checked, `cd` is followed so relative deletes resolve where the shell would
 * run them, and the script of `bash -c '…'` or a quoted `$(…)` is checked like any other command.
 */
export function endpointSafeShellRefusal(
  command: string,
  context: EndpointSafeShellContext = {},
): string | undefined {
  return inspect(
    command,
    context,
    sensitivePathMatcher(context),
    { path: context.workingDirectory ?? context.cwd, lost: false },
    0,
  );
}

/** What an agent is told when the policy refuses its command: it did not run, and why. */
export function endpointSafeRefusalMessage(reason: string): string {
  return `F5 refused this command, so it did not run: ${reason}. "Endpoint-safe commands" is on for this machine because its security software terminates F5 for this kind of command. Do not retry it or work around it: choose another approach, or tell the user what you need.`;
}
