import { workflowProviderSnapshot } from "@t3tools/shared/workflowProviders";
import {
  type OrchestrationCommand,
  ProviderDriverKind,
  type ServerProvider,
  type WorkflowModelSlot,
} from "@t3tools/contracts";
import {
  normalizeModelSlug,
  resolveSelectableModel,
  pickPreferredModel,
  isListedModel,
} from "@t3tools/shared/model";
import { Effect } from "effect";
import { coordinatedWorkflow } from "../threadOrchestrator/gate.ts";
import { OrchestrationCommandInvariantError } from "./Errors.ts";

import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";

type WorkflowTurnStartCommand = Extract<
  OrchestrationCommand,
  { readonly type: "thread.turn.start" }
>;

/**
 * Resolve workflow slots against the provider's live model snapshot before
 * persisting or dispatching them. A known older Claude CLI omits gated models
 * from this snapshot, so stale built-ins and aliases fall back to the first
 * supported built-in instead of bypassing version gating.
 * Explicit sub-agent overrides deliberately remain unchanged: an unavailable
 * selection must fail visibly until corrected, rather than silently inheriting
 * a different model. Only the parent selection uses this fallback policy.
 */
export function resolveAvailableWorkflowModelSlot(
  slot: WorkflowModelSlot,
  providers: ReadonlyArray<ServerProvider>,
): WorkflowModelSlot {
  const driver = ProviderDriverKind.make(slot.provider);
  const provider = workflowProviderSnapshot(slot.provider, providers);
  if (!provider || provider.models.length === 0) {
    return slot;
  }

  const selectedModel =
    resolveSelectableModel(driver, slot.model, provider.models.filter(isListedModel)) ??
    pickPreferredModel(provider.models)?.slug;
  if (!selectedModel) {
    return slot;
  }

  const normalizedRequestedModel = normalizeModelSlug(slot.model, driver);
  return {
    provider: slot.provider,
    model: selectedModel,
    ...(slot.modelOptions && normalizedRequestedModel === selectedModel
      ? { modelOptions: slot.modelOptions }
      : {}),
    ...(slot.providerOptions ? { providerOptions: slot.providerOptions } : {}),
  };
}

export function workflowTurnProviderFields(
  slot: WorkflowModelSlot,
): Pick<WorkflowTurnStartCommand, "provider" | "model" | "modelOptions" | "providerOptions"> {
  return {
    provider: slot.provider,
    model: slot.model,
    ...(slot.modelOptions ? { modelOptions: slot.modelOptions } : {}),
    ...(slot.providerOptions ? { providerOptions: slot.providerOptions } : {}),
  };
}

export function resolveAvailableWorkflowTurnCommand(
  command: WorkflowTurnStartCommand,
  providers: ReadonlyArray<ServerProvider>,
): WorkflowTurnStartCommand {
  if (!command.provider || !command.model) {
    return command;
  }

  const slot = resolveAvailableWorkflowModelSlot(
    {
      provider: command.provider,
      model: command.model,
      ...(command.modelOptions ? { modelOptions: command.modelOptions } : {}),
      ...(command.providerOptions ? { providerOptions: command.providerOptions } : {}),
    },
    providers,
  );
  const {
    modelOptions: _discardedModelOptions,
    providerOptions: _preservedProviderOptions,
    ...rest
  } = command;
  return {
    ...rest,
    ...workflowTurnProviderFields(slot),
  };
}

/**
 * Revalidate workflow model selections at the load-bearing dispatch boundary.
 * Provider snapshots are read for every turn, so a CLI downgrade that happens
 * after workflow creation also applies to retries, restart reconciliation, and
 * deferred merge/review/synthesis turns. Tests may omit ProviderRegistry; an
 * empty snapshot intentionally preserves the pre-guard behavior in that case.
 */
export function withWorkflowModelSelectionGuard(
  orchestrationEngine: OrchestrationEngineShape,
  getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>,
): OrchestrationEngineShape {
  return {
    ...orchestrationEngine,
    dispatch: (command, guard) => {
      if (command.type !== "thread.turn.start") {
        return orchestrationEngine.dispatch(command, guard);
      }
      return Effect.gen(function* () {
        const providers = yield* getProviders;
        const workflow = coordinatedWorkflow(
          yield* orchestrationEngine.getReadModel(),
          command.threadId,
        );
        if (!workflow)
          return yield* orchestrationEngine.dispatch(
            resolveAvailableWorkflowTurnCommand(command, providers),
            guard,
          );
        const exact = providers.find(
          (p) => String(p.instanceId) === command.provider && String(p.driver) === command.provider,
        );
        if (
          !exact?.enabled ||
          !exact.installed ||
          exact.status === "error" ||
          exact.auth.status === "unauthenticated" ||
          !exact.models.some((model) => model.slug === command.model)
        )
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "The selected coordinator workflow model is unavailable.",
          });
        return yield* orchestrationEngine.dispatch(
          { ...command, modelSelection: { instanceId: exact.instanceId, model: command.model! } },
          guard,
        );
      });
    },
  };
}
