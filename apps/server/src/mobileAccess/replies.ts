import {
  CommandId,
  MessageId,
  ProviderKind,
  ThreadId,
  type AttachmentUpload,
  type NextTurnQueueSubmitInput,
  type OrchestrationThread,
  type OrchestrationReadModel,
  type TurnSubmissionResult,
} from "@t3tools/contracts";
import type {
  MobileReplyReceipt,
  MobileThreadTail,
  MobileSubmitReply,
  mobileMethods,
} from "@t3tools/contracts/mobile/v1";
import {
  isReservedHostLocalSlashCommandName,
  rewriteComposerRuntimeSkillInvocationForSend,
} from "@t3tools/shared/slashCommands";
import { readRuntimeConfiguredPayload } from "@t3tools/shared/orchestrationActivityPayload";
import { activeSteerTurnId } from "@t3tools/shared/providerRuntimeCapabilities";
import { IMAGE_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerSendText";
import { buildPlanImplementationPrompt } from "@t3tools/shared/threadReferences";
import { Schema } from "effect";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";
import type { NextTurnQueueSubmissionRecord } from "../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { RouteRequestError } from "../turnSubmissionErrors.ts";
import { workflowEntries } from "../orchestration/workflowArchiveLifecycle.ts";
import { mobilePlanAction } from "../orchestration/mobilePlanAction.ts";
import { MobileRouteError } from "./listener.ts";
import { mobileAttachmentScope } from "./attachmentScope.ts";

type Reply = typeof MobileSubmitReply.Type;
type Receipt = typeof MobileReplyReceipt.Type;
type Submission = (typeof mobileMethods.submissionStatus)["Type"];

function replyDefaults(thread: OrchestrationThread) {
  return {
    model: thread.model,
    ...(thread.modelSelection && { modelSelection: thread.modelSelection }),
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
  };
}

export function mobileReplyRevision(thread: OrchestrationThread) {
  return canonicalJsonHash(replyDefaults(thread));
}

export function mobileReplyAvailable(thread: OrchestrationThread, model: OrchestrationReadModel) {
  return (
    thread.archivedAt === null &&
    !workflowEntries(model).some(
      ({ workflow, threadIds }) =>
        workflow.deletedAt === null &&
        workflow.archivedAt !== null &&
        threadIds.includes(thread.id),
    )
  );
}

export function mobileImplementation(thread: OrchestrationThread, model: OrchestrationReadModel) {
  if (
    workflowEntries(model).some(
      ({ workflow, threadIds }) => workflow.deletedAt === null && threadIds.includes(thread.id),
    )
  )
    return null;
  return mobilePlanAction(thread);
}

const replyRejectionReasons = new Map([
  ["MobileReplyDefaultsChanged", "stale-defaults"],
  ["MobileReplyThreadUnavailable", "thread-unavailable"],
  ["SteerTargetChanged", "stale-turn"],
  ["AttachmentIngressError", "image-unavailable"],
  ["WorkspaceUnavailable", "workspace-unavailable"],
  ["NextTurnQueueLimitExceededError", "queue-full"],
  ["NextTurnQueueConflictError", "queue-conflict"],
  ["NextTurnQueueThreadNotFoundError", "thread-unavailable"],
  ["NextTurnQueueBootstrapNotAllowedError", "send-rejected"],
  ["NextTurnQueueIdempotencyConflictError", "id-conflict"],
]);
const knownRejectionReasons = new Set(replyRejectionReasons.values());
export function mobileReplyRejectionReason(code?: string) {
  return code === undefined ? undefined : replyRejectionReasons.get(code);
}

export function isDesktopInvocation(thread: OrchestrationThread | undefined, text: string) {
  const prompt = text.trimStart();
  const command = /^\/([\w-]+)(?=\s|$)/.exec(prompt)?.[1];
  if (command && isReservedHostLocalSlashCommandName(command)) return true;
  if (!/^[/$][a-z]/i.test(prompt)) return false;
  const providerName = thread?.session?.providerName;
  const provider = Schema.is(ProviderKind)(providerName) ? providerName : undefined;
  const runtime = thread?.activities.findLast((activity) => activity.kind === "runtime.configured");
  return (
    rewriteComposerRuntimeSkillInvocationForSend({
      text: prompt,
      provider,
      runtimeSlashCommands: runtime
        ? readRuntimeConfiguredPayload(runtime.payload)?.slashCommands
        : undefined,
    }).skillCall !== undefined
  );
}

const unknown: Receipt = { disposition: "unknown" };
const rejected: Receipt = { disposition: "rejected", reason: "send-rejected" };

type ImageLimits = NonNullable<typeof MobileThreadTail.Type.replyImageLimits>;
export type UploadedImages = (
  scope: ThreadId,
  ids: readonly string[],
) => Promise<readonly (AttachmentUpload | null)[]>;

/** Checks a phone's uploaded photos against the provider's limits before a turn uses them. */
export async function checkImageUploads(
  attachments: readonly { readonly uploadId: string }[],
  limits: ImageLimits | undefined,
  scope: ThreadId | undefined,
  uploadedImages: UploadedImages | undefined,
): Promise<"image-limit" | "image-unavailable" | null> {
  const ids = attachments.map(({ uploadId }) => uploadId);
  if (
    !limits ||
    !scope ||
    !uploadedImages ||
    ids.length > limits.maxCount ||
    new Set(ids).size !== ids.length
  )
    return "image-limit";
  const uploads = await uploadedImages(scope, ids);
  let total = 0;
  for (const upload of uploads) {
    if (!upload || upload.kind !== "image") return "image-unavailable";
    total += upload.sizeBytes;
    if (upload.sizeBytes > limits.maxImageBytes || total > limits.maxImagesBytes)
      return "image-limit";
  }
  return null;
}

export function makeMobileReplies(options: {
  ledger: (submissionId: CommandId) => Promise<NextTurnQueueSubmissionRecord | null>;
  projectedUserMessage: (threadId: ThreadId, messageId: MessageId) => Promise<string | undefined>;
  paused: (threadId: ThreadId) => Promise<boolean>;
  imageLimits?: (thread: OrchestrationThread) => Promise<ImageLimits>;
  uploadedImages?: UploadedImages;
  releaseImages?: (scope: ThreadId, ids: readonly string[]) => Promise<unknown>;
  submit: (
    input: NextTurnQueueSubmitInput,
    requestHash: string,
    beforeAdmission: (
      thread: OrchestrationThread | undefined,
      model: OrchestrationReadModel,
    ) => RouteRequestError | undefined,
    uploadScope?: ThreadId,
    implementationRevision?: string,
  ) => Promise<TurnSubmissionResult>;
}) {
  function readRecord(input: Submission) {
    return options.ledger(CommandId.makeUnsafe(input.submissionId));
  }

  function matches(record: NextTurnQueueSubmissionRecord, input: Submission) {
    return record.threadId === input.threadId && record.messageId === input.messageId;
  }

  async function projected(input: Submission) {
    return options.projectedUserMessage(
      ThreadId.makeUnsafe(input.threadId),
      MessageId.makeUnsafe(input.messageId),
    );
  }

  async function receipt(record: NextTurnQueueSubmissionRecord): Promise<Receipt> {
    switch (record.disposition) {
      case "started":
        return { disposition: record.reasonCode === "steered" ? "steered" : "started" };
      case "pending":
      case "queued":
        return { disposition: (await options.paused(record.threadId)) ? "paused" : "queued" };
      default:
        return record.reasonCode && knownRejectionReasons.has(record.reasonCode)
          ? { disposition: "rejected", reason: record.reasonCode }
          : rejected;
    }
  }

  return {
    imageLimits: options.imageLimits,
    async releaseImage(deviceId: string, threadId: string, uploadId: string) {
      await options.releaseImages?.(
        mobileAttachmentScope(deviceId, ThreadId.makeUnsafe(threadId)),
        [uploadId],
      );
      return { released: true };
    },
    async status(input: Submission): Promise<Receipt> {
      const record = await readRecord(input);
      if (record) return matches(record, input) ? receipt(record) : unknown;
      return (await projected(input)) !== undefined ? { disposition: "started" } : unknown;
    },
    async submit(
      body: Reply,
      thread: OrchestrationThread | undefined,
      authorized: () => boolean,
      deviceId?: string,
      model?: OrchestrationReadModel,
    ): Promise<Receipt> {
      if (!authorized()) throw new MobileRouteError("forbidden");
      // Hash the immutable mobile request, including the intent and the observed defaults.
      const requestHash = canonicalJsonHash({ mobileReply: body });
      async function replay() {
        const known = await readRecord(body);
        if (!known) return null;
        if (!matches(known, body) || known.requestHash !== requestHash)
          return { disposition: "rejected" as const, reason: "id-conflict" };
        return receipt(known);
      }
      const known = await replay();
      if (known) return known;
      const attachments = body.attachments ?? [];
      const text =
        attachments.length && !body.text.trim() ? IMAGE_ONLY_BOOTSTRAP_PROMPT : body.text;
      const existing = await projected(body);
      if (existing !== undefined)
        return (
          (await replay()) ??
          (existing === text && attachments.length === 0
            ? { disposition: "started" }
            : { disposition: "rejected", reason: "id-conflict" })
        );

      if (!thread || thread.archivedAt !== null)
        return { disposition: "rejected", reason: "thread-unavailable" };
      if (body.replyRevision !== mobileReplyRevision(thread))
        return { disposition: "rejected", reason: "stale-defaults" };
      if (isDesktopInvocation(thread, body.text))
        return { disposition: "rejected", reason: "desktop-composer" };
      const { intent } = body;
      if (
        !text.trim() ||
        !Number.isFinite(Date.parse(body.createdAt)) ||
        (intent !== "auto" && intent !== "queue-tail" && intent !== "steer") ||
        (intent === "steer") !== (body.observedTurnId !== undefined)
      )
        return { disposition: "rejected", reason: "invalid-reply" };
      const expectedTurnId = intent === "steer" ? activeSteerTurnId(thread) : null;
      if (intent === "steer" && expectedTurnId !== body.observedTurnId)
        return { disposition: "rejected", reason: "stale-turn" };
      if (intent === "steer" && (await options.paused(thread.id)))
        return { disposition: "rejected", reason: "queue-paused" };
      const implementation =
        body.implementationRevision && model ? mobileImplementation(thread, model) : null;
      if (
        body.implementationRevision &&
        (intent !== "auto" ||
          attachments.length ||
          implementation?.revision !== body.implementationRevision)
      )
        return { disposition: "rejected", reason: "stale-defaults" };
      const uploadScope =
        deviceId && attachments.length ? mobileAttachmentScope(deviceId, thread.id) : undefined;
      if (attachments.length) {
        const problem = await checkImageUploads(
          attachments,
          await options.imageLimits?.(thread),
          uploadScope,
          options.uploadedImages,
        );
        if (problem === "image-unavailable")
          return (await replay()) ?? { disposition: "rejected", reason: problem };
        if (problem) return { disposition: "rejected", reason: problem };
      }
      if (!authorized()) throw new MobileRouteError("forbidden");

      const submissionId = CommandId.makeUnsafe(body.submissionId);
      const result = await options.submit(
        {
          submissionId,
          intent,
          command: {
            type: "thread.turn.start",
            commandId: submissionId,
            threadId: thread.id,
            createdAt: new Date(body.createdAt).toISOString(),
            message: {
              messageId: MessageId.makeUnsafe(body.messageId),
              role: "user",
              text: implementation
                ? buildPlanImplementationPrompt(implementation.plan.planMarkdown)
                : text,
              attachments,
            },
            ...replyDefaults(thread),
            ...(implementation && {
              interactionMode: "default" as const,
              sourceProposedPlan: { threadId: thread.id, planId: implementation.plan.id },
            }),
            ...(expectedTurnId && { expectedTurnId }),
          },
        },
        requestHash,
        (current, model) => {
          if (!authorized())
            return new RouteRequestError({ message: "Phone access ended.", code: "Forbidden" });
          if (!current || !mobileReplyAvailable(current, model))
            return new RouteRequestError({
              message: "The conversation is unavailable on the phone.",
              code: "MobileReplyThreadUnavailable",
            });
          if (mobileReplyRevision(current) !== body.replyRevision)
            return new RouteRequestError({
              message: "The conversation settings changed.",
              code: "MobileReplyDefaultsChanged",
            });
          if (expectedTurnId && activeSteerTurnId(current) !== expectedTurnId)
            return new RouteRequestError({
              message: "The active turn or its steering capability changed.",
              code: "SteerTargetChanged",
            });
          if (
            implementation &&
            mobileImplementation(current, model)?.revision !== implementation.revision
          )
            return new RouteRequestError({
              message: "The proposed plan changed.",
              code: "MobileReplyDefaultsChanged",
            });
          return undefined;
        },
        uploadScope,
        implementation?.revision,
      );
      if (result.disposition === "queued")
        return result.snapshot.holds.length > 0
          ? {
              disposition: "paused",
              holdReasons: result.snapshot.holds.map((hold) => hold.reasonCode),
            }
          : { disposition: "queued" };
      if (result.disposition === "started" || result.disposition === "steered")
        return { disposition: result.disposition };
      if (knownRejectionReasons.has(result.reasonCode))
        return { disposition: "rejected", reason: result.reasonCode };
      return rejected;
    },
  };
}
