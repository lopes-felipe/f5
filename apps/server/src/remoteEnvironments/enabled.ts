/** Environment variables that switch SSH environments, the first one set wins. */
export const REMOTE_ENVIRONMENTS_FLAGS = [
  "F5_REMOTE_ENVIRONMENTS",
  // The name from the experimental period, still honoured.
  "F5_EXPERIMENTAL_REMOTE_ENVIRONMENTS",
] as const;

const TRUE = new Set(["1", "true", "on", "yes"]);
const FALSE = new Set(["0", "false", "off", "no"]);

/** The flag's value: on, off, or undefined when unset, empty or unrecognized. */
export function remoteEnvironmentsFlag(env: NodeJS.ProcessEnv): boolean | undefined {
  for (const name of REMOTE_ENVIRONMENTS_FLAGS) {
    const value = env[name]?.trim().toLowerCase();
    if (!value) continue;
    if (TRUE.has(value)) return true;
    if (FALSE.has(value)) return false;
  }
  return undefined;
}

/**
 * SSH environments are generally available on macOS workstations, where
 * F5_REMOTE_ENVIRONMENTS=0 turns them off. A Linux workstation still opts in with
 * F5_REMOTE_ENVIRONMENTS=1. Windows has no SSH route yet.
 */
export function remoteEnvironmentsEnabled(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const flag = remoteEnvironmentsFlag(env);
  if (platform === "darwin") return flag !== false;
  if (platform === "linux") return flag === true;
  return false;
}
