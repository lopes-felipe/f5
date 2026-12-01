import {
  CommandId,
  ProviderDriverKind,
  defaultInstanceIdForDriver,
  isKnownProviderKind,
  isRuntimeMode,
  type OrchestrationCommand,
  type OrchestrationThread,
  type ServerProvider,
} from "@t3tools/contracts";
import type { MobileThreadControls, mobileMethods } from "@t3tools/contracts/mobile/v1";
import { timeOrderedUuid } from "@t3tools/shared/ids";
import { inferProviderForModel } from "@t3tools/shared/model";
import { RUNTIME_MODES_BY_AUTONOMY, runtimeModeCapabilities } from "@t3tools/shared/runtimeMode";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";
import { MobileRouteError } from "./listener.ts";

type Controls = typeof MobileThreadControls.Type;
type SetControls = typeof mobileMethods.setThreadControls.Type;

const RUNTIME_MODE_LABELS: Record<string, string> = {
  "approval-required": "Ask first",
  "auto-accept-edits": "Accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

/** The provider instance a thread runs on, as the desktop composer resolves it. */
export function threadProviderInstanceId(thread: OrchestrationThread) {
  return (
    thread.session?.providerInstanceId ??
    thread.modelSelection?.instanceId ??
    defaultInstanceIdForDriver(
      ProviderDriverKind.make(
        thread.session?.providerName ?? inferProviderForModel(thread.model, "codex"),
      ),
    )
  );
}

function threadModel(thread: OrchestrationThread) {
  return thread.modelSelection?.model ?? thread.model;
}

/** Changes whenever anything the phone could overwrite changes. */
export function threadControlsRevision(thread: OrchestrationThread) {
  return canonicalJsonHash({
    instanceId: threadProviderInstanceId(thread),
    model: threadModel(thread),
    interactionMode: thread.interactionMode,
    runtimeMode: thread.runtimeMode,
  }).slice(0, 32);
}

/**
 * The model, mode and access choices the phone may offer for a thread. Models come from the
 * thread's own provider instance: switching providers stays a desktop decision, as in the
 * desktop composer.
 */
export function mobileThreadControls(
  thread: OrchestrationThread,
  providers: readonly ServerProvider[],
): Controls {
  const instanceId = threadProviderInstanceId(thread);
  const provider = providers.find((entry) => entry.instanceId === instanceId && entry.enabled);
  const capabilities =
    provider && isKnownProviderKind(provider.driver)
      ? runtimeModeCapabilities(provider.driver, provider.availableRuntimeModes)
      : new Set([thread.runtimeMode]);
  const running = thread.session?.status === "running" || !!thread.session?.activeTurnId;
  const models = (provider?.models ?? []).slice(0, 100).map((model) => ({
    id: model.slug,
    label: model.name,
  }));
  return {
    revision: threadControlsRevision(thread),
    current: {
      model: threadModel(thread),
      interactionMode: thread.interactionMode,
      runtimeMode: thread.runtimeMode,
    },
    models,
    runtimeModes: RUNTIME_MODES_BY_AUTONOMY.filter(
      (mode) => capabilities.has(mode) || mode === thread.runtimeMode,
    ).map((mode) => ({ id: mode, label: RUNTIME_MODE_LABELS[mode] ?? mode })),
    canChangeModel: !running && models.length > 1,
  };
}

/** The orchestration commands for one phone change, after checking it against the host's state. */
export function threadControlCommands(
  thread: OrchestrationThread,
  providers: readonly ServerProvider[],
  body: SetControls,
): OrchestrationCommand[] {
  if (body.revision !== threadControlsRevision(thread)) throw new MobileRouteError("stale-action");
  const controls = mobileThreadControls(thread, providers);
  const base = () => ({
    threadId: thread.id,
    commandId: CommandId.makeUnsafe(timeOrderedUuid()),
    createdAt: new Date().toISOString(),
  });
  const commands: OrchestrationCommand[] = [];
  if (body.model !== undefined && body.model !== controls.current.model) {
    if (!controls.canChangeModel) throw new MobileRouteError("stale-action");
    if (!controls.models.some((model) => model.id === body.model))
      throw new MobileRouteError("invalid-request");
    commands.push({
      ...base(),
      type: "thread.meta.update",
      model: body.model,
      modelSelection: { instanceId: threadProviderInstanceId(thread), model: body.model },
      deferModelSwitch: true,
    } as OrchestrationCommand);
  }
  if (body.interactionMode !== undefined && body.interactionMode !== thread.interactionMode)
    commands.push({
      ...base(),
      type: "thread.interaction-mode.set",
      interactionMode: body.interactionMode,
    } as OrchestrationCommand);
  if (body.runtimeMode !== undefined && body.runtimeMode !== thread.runtimeMode) {
    if (
      !isRuntimeMode(body.runtimeMode) ||
      !controls.runtimeModes.some((mode) => mode.id === body.runtimeMode)
    )
      throw new MobileRouteError("invalid-request");
    commands.push({
      ...base(),
      type: "thread.runtime-mode.set",
      runtimeMode: body.runtimeMode,
    } as OrchestrationCommand);
  }
  return commands;
}

/** True when the change gives the thread more access than it has. */
export function raisesThreadAccess(thread: OrchestrationThread, runtimeMode: string | undefined) {
  if (!runtimeMode || !isRuntimeMode(runtimeMode)) return false;
  return (
    RUNTIME_MODES_BY_AUTONOMY.indexOf(runtimeMode) >
    RUNTIME_MODES_BY_AUTONOMY.indexOf(thread.runtimeMode)
  );
}
