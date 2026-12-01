/**
 * SSH environments are generally available on macOS workstations. A Linux workstation still
 * opts in with F5_EXPERIMENTAL_REMOTE_ENVIRONMENTS=1, and setting it to 0 turns them off on macOS.
 * Windows has no SSH route yet.
 */
export function remoteEnvironmentsEnabled(
  platform: NodeJS.Platform = process.platform,
  flag: string | undefined = process.env.F5_EXPERIMENTAL_REMOTE_ENVIRONMENTS,
): boolean {
  if (platform === "darwin") return flag !== "0";
  if (platform === "linux") return flag === "1";
  return false;
}
