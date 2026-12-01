import { githubShellEnvironment } from "./git/githubShellStartup";
import { CODEX_PACKAGE_MANAGER_ENV_NAMES } from "./provider/codexExecutable.ts";
import {
  BROWSER_OPEN_TOKEN_ENV,
  browserLauncherDir,
  browserLauncherPath,
  browserOpenEnabled,
} from "./browser/BrowserOpenLauncher";
import { githubLauncherDir } from "./git/GithubCliLauncher";
import { profileGithubEnvironment } from "./git/profileGithubEnvironment";
import { appendGitConfigPairs, profileSessionGitConfigPairs } from "./git/gitConfigEnvironment";
import { knownGithubHostsSync } from "./git/GithubCliProjection";
import * as Path from "node:path";
import type { ActiveProfile, ProviderInstanceEnvironment } from "@t3tools/contracts";
import { PROJECT_SCRIPT_ENV_NAMES } from "@t3tools/shared/projectScripts";
import { SERVER_AUTH_TOKEN_ENV_NAMES } from "./serverAuth";
import { SECRET_STORE_KEY_ENV } from "./auth/secretStoreKey";
const BLOCKED_PROVIDER_ENV_PREFIXES = ["OTEL_", "F5_LAUNCHER_", "F5_UPDATE_"] as const;
const BLOCKED_F5_SERVER_ENV = new Set<string>([
  "F5_STANDALONE",
  "F5_STANDALONE_DIR",
  "F5_INSTALL_ROOT",
  "F5_MODE",
  "F5_PORT",
  "F5_HOST",
  "F5_NO_BROWSER",
  "F5_QUIET_NETWORK",
  "F5_AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
  "F5_STATE_DIR",
  "F5_HOME",
  "F5_LOG_WS_EVENTS",
  "F5_LOG_THREAD_OPEN_TIMINGS",
  "F5_LOG_PROJECTION_TIMINGS",
]);
const CODEX_PACKAGE_MANAGER_ENV = new Set<string>(CODEX_PACKAGE_MANAGER_ENV_NAMES);
const SERVER_CREDENTIAL_ENV = new Set<string>([
  "F5_MCP_TOKEN",
  "F5_PI_MCP_BEARER_TOKEN",
  "F5_GIT_CREDENTIAL_TOKEN",
  BROWSER_OPEN_TOKEN_ENV,
  SECRET_STORE_KEY_ENV,
  ...SERVER_AUTH_TOKEN_ENV_NAMES,
]);

export function isServerCredentialEnvKey(key: string): boolean {
  const name = key.toUpperCase();
  return SERVER_CREDENTIAL_ENV.has(name) || /^F5_(?:MCP_HUB|[A-Z]+_MCP)_TOKEN_/u.test(name);
}

export function isBlockedProviderEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  return (
    // Only the spawn site that knows the thread may set a browser-open token; an inherited one
    // (for example, F5 started from another F5's terminal) never reaches F5's children.
    // The backend's own credential never reaches them either: a child holding it could connect
    // as a client, answer its own approval requests and open terminals.
    BLOCKED_F5_SERVER_ENV.has(normalizedKey) ||
    isServerCredentialEnvKey(normalizedKey) ||
    CODEX_PACKAGE_MANAGER_ENV.has(normalizedKey) ||
    BLOCKED_PROVIDER_ENV_PREFIXES.some((prefix) => normalizedKey.startsWith(prefix))
  );
}

/**
 * Provider subprocesses should not inherit workstation-level OpenTelemetry
 * configuration. On managed machines that can redirect Codex / Claude logs and
 * traces to unrelated endpoints, producing noisy export errors and leaking
 * telemetry intended only for the parent shell or desktop app.
 *
 * Agent CLIs are also opted out of their vendors' crash reporting (see
 * {@link applyProviderTelemetryOptOut}) unless `telemetryOptOut` is false, as it is for
 * terminals and git.
 */
export function buildProviderChildProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides?: NodeJS.ProcessEnv,
  options: { readonly telemetryOptOut?: boolean } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (isBlockedProviderEnvKey(key)) {
      continue;
    }
    env[key] = value;
  }

  // Before the overrides, so a provider instance's own environment setting still wins.
  if (options.telemetryOptOut !== false) applyProviderTelemetryOptOut(env);

  if (!overrides) {
    return env;
  }

  for (const [key, value] of Object.entries(overrides)) {
    const normalizedKey = key.toUpperCase();
    if (
      CODEX_PACKAGE_MANAGER_ENV.has(normalizedKey) ||
      SERVER_AUTH_TOKEN_ENV_NAMES.some((name) => name === normalizedKey)
    ) {
      continue;
    }
    if (process.platform === "win32") {
      for (const inherited of Object.keys(env))
        if (inherited.toUpperCase() === normalizedKey) delete env[inherited];
    }
    if (/^F5_(?:LAUNCHER_|UPDATE_|STANDALONE(?:_DIR)?$|INSTALL_ROOT$)/i.test(key)) continue;
    if (value === undefined) {
      delete env[key];
      continue;
    }
    env[key] = value;
  }

  return env;
}

/**
 * Vendor telemetry opt-outs that cost agent CLIs nothing: crash reporting. Codex is also
 * opted out of analytics through `-c analytics.enabled=false`.
 *
 * `DO_NOT_TRACK` and `DISABLE_TELEMETRY` are deliberately not set. Claude Code treats either
 * as "no feature-flag download", which disables Code Mode, Remote Control and every other
 * flag-gated feature. F5 still forwards them when the user sets them.
 */
export const PROVIDER_TELEMETRY_OPT_OUT_ENV: Readonly<Record<string, string>> = {
  DISABLE_ERROR_REPORTING: "1",
};

/** Sets each opt-out the environment does not already define, so a user's own value wins. */
export function applyProviderTelemetryOptOut(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const defined = new Set(Object.keys(env).map((key) => key.toUpperCase()));
  for (const [name, value] of Object.entries(PROVIDER_TELEMETRY_OPT_OUT_ENV))
    if (!defined.has(name)) env[name] = value;
  return env;
}

/** Marks processes F5 launches for agents and terminals. */
export const AGENT_PROCESS_ENV = "F5_AGENT_PROCESS";

export const PROFILE_ISOLATED_CREDENTIAL_ENV_NAMES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "XAI_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_CONFIG_FILE",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_CONFIG_DIR",
] as const;
const reservedEnvironment =
  /^(?:HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|XDG_.*|CODEX_HOME|PI_CODING_AGENT_DIR|CLAUDE_CONFIG_DIR|CLAUDE_SECURESTORAGE_CONFIG_DIR|GIT_CONFIG_.*|GIT_ASKPASS|SSH_ASKPASS|SSH_AUTH_SOCK|GIT_SSH|GIT_SSH_COMMAND|F5_.*|T3CODE_.*)$/i;
export function assertAccountEnvironmentOverrides(environment: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(environment))
    if (reservedEnvironment.test(key))
      throw new Error(
        `Environment variable ${key} is reserved for account isolation. Configure the provider home using its settings field.`,
      );
}
export function buildAccountExecutionEnvironment(input: {
  purpose: "provider" | "terminal" | "git" | "account";
  profile: ActiveProfile | undefined;
  stateDir: string;
  baseEnv: NodeJS.ProcessEnv;
  instance?: ProviderInstanceEnvironment | undefined;
  overrides?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const isolated = input.profile !== undefined && !input.profile.isDefault;
  const base = { ...input.baseEnv };
  for (const key of Object.keys(base))
    if (key.toUpperCase() === "F5_PROFILE_ISOLATED") delete base[key];
  if (isolated) {
    for (const key of Object.keys(base)) {
      const normalized = key.toUpperCase();
      if (
        PROFILE_ISOLATED_CREDENTIAL_ENV_NAMES.some((name) => name === normalized) ||
        reservedEnvironment.test(key) ||
        /^(GIT_AUTHOR_|GIT_COMMITTER_)/i.test(key)
      )
        delete base[key];
    }
  }
  const instance = Object.fromEntries(
    (input.instance ?? []).map((variable) => [variable.name, variable.value]),
  );
  if (isolated) {
    assertAccountEnvironmentOverrides(instance);
    // F5 sets the project script variables itself; configured instance env still may not.
    if (input.overrides)
      assertAccountEnvironmentOverrides(
        Object.fromEntries(
          Object.entries(input.overrides).filter(
            ([key]) => !PROJECT_SCRIPT_ENV_NAMES.some((name) => name === key.toUpperCase()),
          ),
        ),
      );
  }
  const environment = profileGithubEnvironment(
    buildProviderChildProcessEnv(
      base,
      { ...instance, ...input.overrides },
      { telemetryOptOut: input.purpose === "provider" },
    ),
    input.stateDir,
  );
  if (input.purpose === "provider" || input.purpose === "terminal") {
    // Recursion guard: the Agent Bridge STDIO shim serves no tools to F5's own agents.
    environment[AGENT_PROCESS_ENV] = "1";
    const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    environment[pathKey] =
      githubLauncherDir(input.stateDir) + Path.delimiter + (environment[pathKey] ?? "");
    if (browserOpenEnabled()) {
      environment.BROWSER = browserLauncherPath(input.stateDir);
      environment[pathKey] =
        browserLauncherDir(input.stateDir) + Path.delimiter + environment[pathKey];
    }
    if (isolated)
      appendGitConfigPairs(
        environment,
        profileSessionGitConfigPairs({
          stateDir: input.stateDir,
          launcherDir: githubLauncherDir(input.stateDir),
          isolated,
          githubHosts: knownGithubHostsSync(input.stateDir),
        }),
      );
  }
  if (!isolated)
    return input.purpose === "provider" || input.purpose === "terminal"
      ? githubShellEnvironment(environment, input.stateDir)
      : environment;
  const home = Path.join(input.stateDir, "provider-homes", "claude");
  const drive = /^[a-z]:/i.exec(home)?.[0];
  return {
    ...environment,
    F5_PROFILE_ISOLATED: "1",
    HOME: home,
    USERPROFILE: home,
    ...(drive ? { HOMEDRIVE: drive, HOMEPATH: home.slice(2) } : {}),
    APPDATA: Path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: Path.join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: Path.join(home, ".config"),
    XDG_DATA_HOME: Path.join(home, ".local", "share"),
    XDG_CACHE_HOME: Path.join(home, ".cache"),
    CODEX_HOME: Path.join(input.stateDir, "provider-homes", "codex"),
    CLAUDE_CONFIG_DIR: Path.join(home, ".claude"),
    CLAUDE_SECURESTORAGE_CONFIG_DIR: Path.join(home, ".claude"),
    GH_CONFIG_DIR: Path.join(input.stateDir, "github"),
    ...(input.purpose === "git"
      ? {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: Path.join(input.stateDir, "gitconfig"),
          GIT_TERMINAL_PROMPT: "0",
        }
      : {}),
  };
}
