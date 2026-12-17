import {
  CommandId,
  DEFAULT_NEW_THREAD_TITLE,
  MessageId,
  ThreadId,
  isKnownProviderKind,
  isProviderAvailable,
  type ModelSelection,
  type NextTurnQueueSubmitInput,
  type OrchestrationProject,
  type OrchestrationReadModel,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  type TurnSubmissionResult,
} from "@t3tools/contracts";
import type { MobileImageLimits, MobileStartConversation } from "@t3tools/contracts/mobile/v1";
import {
  getDefaultModel,
  inferProviderForModel,
  pickPreferredModel,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import {
  runtimeModeCapabilities,
  supportedRuntimeModeAtOrBelow,
} from "@t3tools/shared/runtimeMode";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { projectProviderSnapshots } from "@t3tools/shared/serverSettings";
import { mobileAttachmentScope } from "./attachmentScope.ts";
import { checkImageUploads, isDesktopInvocation, type UploadedImages } from "./replies.ts";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";
import type { NextTurnQueueSubmissionRecord } from "../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { MobileRouteError } from "./listener.ts";

type Start = typeof MobileStartConversation.Type;

export function resolveMobileConversationDefaults(
  project: OrchestrationProject,
  settings: ServerSettings,
  providers: readonly ServerProvider[],
): { modelSelection: ModelSelection; runtimeMode: RuntimeMode; interactionMode: "default" } | null {
  const ready = projectProviderSnapshots(providers, settings, project.id).filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.status !== "error" &&
      (provider.status !== "disabled" ||
        providers.some((entry) => entry.instanceId === provider.instanceId && !entry.enabled)) &&
      isKnownProviderKind(provider.driver),
  );
  const selection = project.defaultModelSelection;
  const model = selection?.model ?? project.defaultModel;
  const preferredId =
    selection?.instanceId ?? (model ? inferProviderForModel(model, "codex") : "codex");
  const legacyDriver = project.defaultModel && inferProviderForModel(project.defaultModel, "codex");
  const exact = ready.find((provider) => provider.instanceId === preferredId);
  const preferred = exact ?? ready.find((provider) => provider.driver === legacyDriver);
  const provider = preferred ?? ready[0];
  if (!provider || !isKnownProviderKind(provider.driver)) return null;
  const candidate = exact ? model : preferred ? project.defaultModel : null;
  const resolved =
    resolveSelectableModel(provider.driver, candidate, provider.models) ??
    pickPreferredModel(provider.models)?.slug ??
    getDefaultModel(provider.driver);
  const runtimeMode = supportedRuntimeModeAtOrBelow(
    runtimeModeCapabilities(provider.driver, provider.availableRuntimeModes),
    settings.defaultRuntimeMode,
  );
  if (!runtimeMode) return null;
  return {
    modelSelection: {
      instanceId: provider.instanceId,
      model: resolved,
      ...(selection?.instanceId === provider.instanceId &&
        selection.model === resolved &&
        selection.options && { options: selection.options }),
    },
    runtimeMode,
    interactionMode: "default",
  };
}

export function makeMobileNewConversations(options: {
  resolve: (
    project: OrchestrationProject,
  ) => Promise<ReturnType<typeof resolveMobileConversationDefaults>>;
  ledger: (id: CommandId) => Promise<NextTurnQueueSubmissionRecord | null>;
  projected: (threadId: ThreadId, messageId: MessageId) => Promise<string | undefined>;
  /** Photo limits for the provider a new conversation would use; without it, photos are refused. */
  imageLimits?: (selection: ModelSelection) => Promise<typeof MobileImageLimits.Type>;
  uploadedImages?: UploadedImages;
  submit: (
    command: NextTurnQueueSubmitInput,
    hash: string,
    guard: (
      current: OrchestrationReadModel,
    ) => Promise<"stale-defaults" | "id-conflict" | "forbidden" | null>,
    commitGuard: (current: OrchestrationReadModel) => boolean,
    uploadScope?: ThreadId,
  ) => Promise<TurnSubmissionResult>;
}) {
  async function resolve(projectId: string, model: OrchestrationReadModel) {
    const project = model.projects.find(
      (entry) => entry.id === projectId && entry.deletedAt === null,
    );
    if (!project || isScratchProject(project)) return null;
    const defaults = await options.resolve(project);
    if (!defaults) return null;
    return {
      project,
      defaults,
      revision: canonicalJsonHash({ projectId, workspace: project.workspaceRoot, defaults }),
    };
  }
  const rejected = (reason: string) => ({ disposition: "rejected" as const, reason });
  return {
    async defaults(projectId: string, model: OrchestrationReadModel) {
      const current = await resolve(projectId, model);
      if (!current) throw new MobileRouteError("workspace-unavailable");
      // Without limits the phone offers no photos; a failed lookup mustn't block starting.
      const imageLimits = await Promise.resolve(
        options.imageLimits?.(current.defaults.modelSelection),
      ).catch(() => undefined);
      return {
        revision: current.revision,
        model: current.defaults.modelSelection.model,
        runtimeMode: current.defaults.runtimeMode,
        interactionMode: current.defaults.interactionMode,
        ...(imageLimits && { imageLimits }),
      };
    },
    async start(
      body: Start,
      model: OrchestrationReadModel,
      authorized: () => boolean,
      deviceId?: string,
    ) {
      if (!authorized()) throw new MobileRouteError("forbidden");
      const submissionId = CommandId.makeUnsafe(body.submissionId);
      const threadId = ThreadId.makeUnsafe(body.threadId);
      const messageId = MessageId.makeUnsafe(body.messageId);
      const hash = canonicalJsonHash({ mobileNewConversation: body });
      // What the ledger says about this submission, or null before it has a record.
      async function replay() {
        const record = await options.ledger(submissionId);
        if (!record) return null;
        if (
          record.threadId !== threadId ||
          record.messageId !== messageId ||
          record.requestHash !== hash
        )
          return rejected("id-conflict");
        return record.disposition === "started"
          ? { disposition: "started" as const }
          : rejected("send-rejected");
      }
      const known = await replay();
      if (known) return known;
      const existing = await options.projected(threadId, messageId);
      // A projected message alone can't vouch for photos it doesn't show.
      if (existing !== undefined)
        return (
          (await replay()) ??
          (existing === body.text && !body.attachments?.length
            ? { disposition: "started" as const }
            : rejected("id-conflict"))
        );
      if (!body.text.trim() || !Number.isFinite(Date.parse(body.createdAt)))
        return rejected("invalid-reply");
      if (isDesktopInvocation(undefined, body.text)) return rejected("desktop-composer");
      const current = await resolve(body.projectId, model);
      if (!current || current.revision !== body.defaultsRevision) return rejected("stale-defaults");
      const attachments = body.attachments ?? [];
      const uploadScope =
        deviceId && attachments.length ? mobileAttachmentScope(deviceId, threadId) : undefined;
      if (attachments.length) {
        const problem = await checkImageUploads(
          attachments,
          await options.imageLimits?.(current.defaults.modelSelection),
          uploadScope,
          options.uploadedImages,
        );
        // A retry racing the first request finds its uploads already used: that one started.
        if (problem === "image-unavailable") return (await replay()) ?? rejected(problem);
        if (problem) return rejected(problem);
      }
      const createdAt = new Date(body.createdAt).toISOString();
      const { modelSelection, runtimeMode } = current.defaults;
      const interactionMode = body.overrides?.interactionMode ?? current.defaults.interactionMode;
      const result = await options.submit(
        {
          submissionId,
          intent: "auto",
          command: {
            type: "thread.turn.start",
            commandId: submissionId,
            threadId,
            createdAt,
            message: { messageId, role: "user", text: body.text, attachments },
            model: modelSelection.model,
            modelSelection,
            runtimeMode,
            interactionMode,
            bootstrap: {
              createThread: {
                projectId: current.project.id,
                title: DEFAULT_NEW_THREAD_TITLE,
                model: modelSelection.model,
                modelSelection,
                runtimeMode,
                interactionMode,
                branch: null,
                worktreePath: null,
                createdAt,
              },
              runSetupScript: false,
            },
          },
        },
        hash,
        async (latest) => {
          if (!authorized()) return "forbidden";
          if (latest.threads.some((thread) => thread.id === threadId)) return "id-conflict";
          const refreshed = await resolve(body.projectId, latest);
          if (!authorized()) return "forbidden";
          return refreshed?.revision === current.revision ? null : "stale-defaults";
        },
        (latest) =>
          authorized() &&
          latest.projects.some(
            (project) =>
              project.id === current.project.id &&
              project.deletedAt === null &&
              project.workspaceRoot === current.project.workspaceRoot,
          ),
        uploadScope,
      );
      if (result.disposition === "started") return { disposition: "started" as const };
      if (result.disposition === "rejected") return rejected(result.reasonCode);
      return { disposition: "unknown" as const };
    },
  };
}
