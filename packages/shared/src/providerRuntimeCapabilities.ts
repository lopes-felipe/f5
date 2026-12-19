import { compareCodexCliVersions, parseCodexCliVersion } from "./codexCliVersion";
import {
  isKnownProviderKind,
  type OrchestrationThread,
  type ProviderRuntimeCapabilities,
  type ProviderSessionAction,
  type ProviderSessionCapabilities,
} from "@t3tools/contracts";
import { providerMaxImages } from "./attachmentLimits";
import { driverSupportsReadOnlyWorkflowTurns, runtimeBuildTarget } from "./workflowProviders";

export function supportsCodexAsyncQuestions(version: string | null | undefined): boolean {
  const match = version?.match(/(?:^|\s)v?(\d+)\.(\d+)\.(\d+)/);
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 153);
}

function codexVersionAtLeast(version: string | null | undefined, minimum: string): boolean {
  const parsed = version ? parseCodexCliVersion(version) : null;
  return parsed !== null && compareCodexCliVersions(parsed, minimum) >= 0;
}

/** Compaction and two post-compaction resumes were certified separately on 0.159.2. */
export function supportsCodexNativeCompaction(version: string | null | undefined): boolean {
  return codexVersionAtLeast(version, "0.159.2");
}

/** Other native operations require the runtime certified by the full live spike. */
export function supportsCodexNativeOperations(version: string | null | undefined): boolean {
  return codexVersionAtLeast(version, "0.162.0");
}

export function supportsCodexRelease5(version: string | null | undefined): boolean {
  return codexVersionAtLeast(version, "0.166.0");
}

export function supportsCodexLazyStdio(version: string | null | undefined): boolean {
  return codexVersionAtLeast(version, "0.172.0");
}

export function supportsCodexRelease7(version: string | null | undefined): boolean {
  return codexVersionAtLeast(version, "0.178.0");
}

export function supportsCodexRelease6(version: string | null | undefined): boolean {
  return codexVersionAtLeast(version, "0.170.0");
}

/**
 * The single source of runtime capabilities. `variant` names the harness of a
 * driver with more than one (Cursor `acp` or `sdk`); absent means the
 * driver's legacy harness. A capability of a gated harness stays false until
 * its live gate passes.
 */
export function providerRuntimeCapabilities(
  driver: string,
  version?: string | null,
  variant?: string | null,
  buildTarget: string | undefined = runtimeBuildTarget(),
  /** The host's `os.release()`; a Windows sandbox certification is trusted only with it. */
  osRelease?: string,
): ProviderRuntimeCapabilities {
  if (driver === "cursor" && variant === "sdk") return cursorSdkRuntimeCapabilities();
  const rollback =
    driver === "codex" || driver === "claudeAgent" || driver === "opencode" || driver === "pi";
  const codexNative = driver === "codex" && supportsCodexNativeOperations(version);
  return {
    nativeReview: codexNative,
    nativeCompaction:
      driver === "claudeAgent" || (driver === "codex" && supportsCodexNativeCompaction(version)),
    nativeFork: driver === "claudeAgent" || codexNative,
    nativeGoals: codexNative,
    nativeAttachments: codexNative,
    childTaskInspection: driver === "claudeAgent" || codexNative,
    childTaskStop: driver === "claudeAgent",
    fileCheckpointing: driver === "claudeAgent",
    turnSteering: ["codex", "claudeAgent", "grok", "cursor", "antigravity", "muse"].includes(
      driver,
    ),
    conversationRollback: rollback,
    rollbackReadback: rollback,
    rollbackAffectsFiles: driver === "opencode",
    asyncQuestions: driver === "codex" && supportsCodexAsyncQuestions(version),
    maxImagesPerTurn: isKnownProviderKind(driver) ? providerMaxImages(driver) : 0,
    // Claude reports models through SDK initialization; Codex and Muse through `model/list`.
    reportedModels:
      driver === "claudeAgent" ||
      driver === "codex" ||
      driver === "muse" ||
      driver === "acp" ||
      driver === "pi" ||
      // Antigravity sessions report each model's `thought_level` option.
      driver === "antigravity",
    sessionCommandCatalog:
      driver === "claudeAgent" ||
      driver === "codex" ||
      driver === "grok" ||
      driver === "acp" ||
      driver === "pi" ||
      driver === "antigravity",
    instanceInventory: driver === "claudeAgent" || driver === "codex",
    nativeSessionCleanup: driver === "claudeAgent",
    readOnlyWorkflowTurns: driverSupportsReadOnlyWorkflowTurns(
      driver,
      version,
      buildTarget,
      osRelease,
    ),
  };
}

/**
 * Cursor SDK harness. Steering, compaction, rewind and subagent inspection
 * each wait on their own live gate, so none is claimed yet.
 */
function cursorSdkRuntimeCapabilities(): ProviderRuntimeCapabilities {
  return {
    nativeReview: false,
    nativeCompaction: false,
    nativeFork: false,
    nativeGoals: false,
    nativeAttachments: false,
    childTaskInspection: false,
    childTaskStop: false,
    fileCheckpointing: false,
    turnSteering: false,
    conversationRollback: false,
    rollbackReadback: false,
    rollbackAffectsFiles: false,
    asyncQuestions: false,
    maxImagesPerTurn: providerMaxImages("cursor"),
    reportedModels: true,
    sessionCommandCatalog: false,
    instanceInventory: false,
    nativeSessionCleanup: false,
    // Not certified until the SDK harness passes its gates.
    readOnlyWorkflowTurns: false,
  };
}

/**
 * Whether a session action is available. The session snapshot (when the thread
 * has one) is authoritative; otherwise the adapter-wide fallback decides.
 */
export function isSessionActionSupported(
  session: ProviderSessionCapabilities | null | undefined,
  action: ProviderSessionAction,
  fallback: boolean,
): boolean {
  const support = session?.actions.find((entry) => entry.action === action);
  return support ? support.supported : fallback;
}

/** Steering requires a live turn whose session advertises support for the current access mode. */
export function activeSteerTurnId(thread: Pick<OrchestrationThread, "runtimeMode" | "session">) {
  const session = thread.session;
  return session?.status === "running" &&
    session.runtimeMode === thread.runtimeMode &&
    isSessionActionSupported(session.capabilities, "steer", false)
    ? session.activeTurnId
    : null;
}
