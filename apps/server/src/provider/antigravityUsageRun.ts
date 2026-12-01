import { AntigravityInstallation } from "./AntigravityInstallation.ts";
import { acquireAccountAdmission } from "../profiles/ProviderAccountGuard.ts";
import { AccountUsageReadError } from "../usage/accountUsageErrors.ts";
import {
  runAntigravityUsageCommand,
  type AntigravityUsageRun,
} from "../usage/antigravityCliUsage.ts";
import { antigravityEnvironment, prepareAntigravityProfile } from "./acp/AntigravityAcpSupport.ts";
import {
  AntigravityAuthStateUnreadableError,
  AntigravityCredentialReadError,
  AntigravityReconnectRequired,
  antigravityAccountKey,
  antigravityReadiness,
  isAntigravityAuthCurrent,
  readAntigravityAuthState,
  type AntigravityAuthConfig,
} from "./antigravityAuthSupport.ts";

/** Seams for tests; production uses the real guard, auth state, installation and process. */
export interface AntigravityUsageRunDependencies {
  readonly currentVersion: (stateDir: string) => Promise<string | null>;
  readonly acquireAdmission: typeof acquireAccountAdmission;
  readonly isAuthCurrent: typeof isAntigravityAuthCurrent;
  readonly readiness: typeof antigravityReadiness;
  readonly revision: (profileDirectory: string) => Promise<number>;
  readonly accountKey: typeof antigravityAccountKey;
  readonly prepare: typeof prepareAntigravityProfile;
  readonly runCommand: typeof runAntigravityUsageCommand;
}

const defaults: AntigravityUsageRunDependencies = {
  currentVersion: (stateDir) =>
    new AntigravityInstallation(stateDir).resolve().then(
      (result) => result.version,
      () => null,
    ),
  acquireAdmission: acquireAccountAdmission,
  isAuthCurrent: isAntigravityAuthCurrent,
  readiness: antigravityReadiness,
  revision: (profileDirectory) =>
    readAntigravityAuthState(profileDirectory).then((state) => state.revision),
  accountKey: antigravityAccountKey,
  prepare: prepareAntigravityProfile,
  runCommand: runAntigravityUsageCommand,
};

/**
 * How one Antigravity instance runs `/usage` (and `/credits` after it). Account admission is held
 * from before the sign-in checks until the CLI exits, as for a session launch: Connect,
 * Disconnect and provider updates are refused for the run (at most 30 seconds per command, so
 * about a minute with both) instead of changing the sign-in files it is using. The executable is
 * resolved once, so the version that is gated is the binary that runs.
 */
export function makeAntigravityUsageRun(input: {
  readonly stateDir: string;
  readonly instanceId: string;
  readonly profileDirectory: string;
  readonly auth: AntigravityAuthConfig;
  readonly keyUnavailable: boolean;
  /** Written to `settings.json` like a session launch does, so the run never resets it. */
  readonly useAiCredits?: boolean;
  /** The instance's process environment (`buildAccountExecutionEnvironment`). */
  readonly environment: NodeJS.ProcessEnv;
  readonly dependencies?: Partial<AntigravityUsageRunDependencies>;
}): AntigravityUsageRun {
  const deps = { ...defaults, ...input.dependencies };
  const { stateDir, instanceId, profileDirectory, auth } = input;
  return async (signal, body) => {
    let release: () => void;
    try {
      release = deps.acquireAdmission(stateDir, instanceId);
    } catch {
      throw new AccountUsageReadError("temporary-failure");
    }
    try {
      if (!deps.isAuthCurrent(stateDir, instanceId, auth))
        throw new AccountUsageReadError("temporary-failure");
      const readiness = await deps.readiness({
        profileDirectory,
        auth,
        keyUnavailable: input.keyUnavailable,
      });
      if (readiness.readFailed) throw new AccountUsageReadError("temporary-failure");
      if (!readiness.ready) throw new AccountUsageReadError("authentication-required");
      let prepared: Awaited<ReturnType<typeof prepareAntigravityProfile>>;
      try {
        prepared = await deps.prepare({
          stateDir,
          instanceId,
          environment: input.environment,
          auth,
          useAiCredits: input.useAiCredits === true,
        });
      } catch (cause) {
        if (cause instanceof AntigravityReconnectRequired)
          throw new AccountUsageReadError("authentication-required");
        if (
          cause instanceof AntigravityCredentialReadError ||
          cause instanceof AntigravityAuthStateUnreadableError
        )
          throw new AccountUsageReadError("temporary-failure");
        throw new AccountUsageReadError("process-unavailable");
      }
      const before = prepared.revision ?? (await deps.revision(profileDirectory));
      const account = await deps.accountKey(profileDirectory, {
        credential: prepared.credential,
        revision: before,
      });
      const environment = antigravityEnvironment(
        input.environment,
        prepared.home,
        prepared.executable.harnessPath,
        prepared.browser,
        auth,
      );
      const value = await body({
        version: prepared.executable.version ?? null,
        account,
        spawn: (command = "/usage") =>
          deps
            .runCommand({
              executablePath: prepared.executable.executablePath,
              profileDirectory: prepared.home,
              environment,
              signal,
              command,
            })
            .catch(() => {
              throw new AccountUsageReadError("process-unavailable");
            }),
      });
      // Admission keeps account jobs out; a revision change here means the state moved anyway.
      const latest = await deps.readiness({
        profileDirectory,
        auth,
        keyUnavailable: input.keyUnavailable,
      });
      if (
        !latest.ready ||
        latest.credential?.identity !== prepared.credential?.identity ||
        latest.credential?.continuity !== prepared.credential?.continuity ||
        (await deps.currentVersion(stateDir)) !== prepared.executable.version ||
        (await deps.revision(profileDirectory)) !== before
      )
        throw new AccountUsageReadError("temporary-failure");
      return value;
    } finally {
      release();
    }
  };
}
