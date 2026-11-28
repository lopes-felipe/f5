import {
  CommandId,
  MessageId,
  ThreadId,
  type NextTurnQueueSubmitInput,
  type OrchestrationThread,
  type TurnSubmissionResult,
} from "@t3tools/contracts";
import type {
  MobileReplyReceipt,
  MobileSubmitReply,
  mobileMethods,
} from "@t3tools/contracts/mobile/v1";
import { canonicalJsonHash } from "../canonicalJsonHash.ts";
import type { NextTurnQueueSubmissionRecord } from "../nextTurnQueue/Services/NextTurnQueueStore.ts";
import { RouteRequestError } from "../turnSubmissionErrors.ts";
import { MobileRouteError } from "./listener.ts";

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

const unknown: Receipt = { disposition: "unknown" };
const rejected: Receipt = { disposition: "rejected", reason: "send-rejected" };

export function makeMobileReplies(options: {
  ledger: (submissionId: CommandId) => Promise<NextTurnQueueSubmissionRecord | null>;
  projectedUserMessage: (threadId: ThreadId, messageId: MessageId) => Promise<string | undefined>;
  paused: (threadId: ThreadId) => Promise<boolean>;
  submit: (
    input: NextTurnQueueSubmitInput,
    requestHash: string,
    beforeAdmission: (thread: OrchestrationThread | undefined) => RouteRequestError | undefined,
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
        return { disposition: "started" };
      case "pending":
      case "queued":
        return { disposition: (await options.paused(record.threadId)) ? "paused" : "queued" };
      default:
        return rejected;
    }
  }

  return {
    async status(input: Submission): Promise<Receipt> {
      const record = await readRecord(input);
      if (record) return matches(record, input) ? receipt(record) : unknown;
      return (await projected(input)) !== undefined ? { disposition: "started" } : unknown;
    },
    async submit(
      body: Reply,
      thread: OrchestrationThread | undefined,
      authorized: () => boolean,
    ): Promise<Receipt> {
      if (!authorized()) throw new MobileRouteError("forbidden");
      // Hash the immutable mobile request, including the intent and the observed defaults.
      const requestHash = canonicalJsonHash({ mobileReply: body });
      const known = await readRecord(body);
      if (known) {
        if (!matches(known, body) || known.requestHash !== requestHash)
          return { disposition: "rejected", reason: "id-conflict" };
        return receipt(known);
      }
      const existing = await projected(body);
      if (existing !== undefined)
        return existing === body.text
          ? { disposition: "started" }
          : { disposition: "rejected", reason: "id-conflict" };

      if (!thread || thread.archivedAt !== null)
        return { disposition: "rejected", reason: "thread-unavailable" };
      if (body.replyRevision !== mobileReplyRevision(thread))
        return { disposition: "rejected", reason: "stale-defaults" };
      if (/^\s*[/$][\w-]/.test(body.text))
        return { disposition: "rejected", reason: "desktop-composer" };
      if (
        !body.text.trim() ||
        !Number.isFinite(Date.parse(body.createdAt)) ||
        body.intent !== "auto"
      )
        return { disposition: "rejected", reason: "invalid-reply" };
      if (!authorized()) throw new MobileRouteError("forbidden");

      const submissionId = CommandId.makeUnsafe(body.submissionId);
      const result = await options.submit(
        {
          submissionId,
          intent: "auto",
          command: {
            type: "thread.turn.start",
            commandId: submissionId,
            threadId: thread.id,
            createdAt: new Date(body.createdAt).toISOString(),
            message: {
              messageId: MessageId.makeUnsafe(body.messageId),
              role: "user",
              text: body.text,
              attachments: [],
            },
            ...replyDefaults(thread),
          },
        },
        requestHash,
        (current) => {
          if (!authorized())
            return new RouteRequestError({ message: "Phone access ended.", code: "Forbidden" });
          if (
            !current ||
            current.archivedAt !== null ||
            mobileReplyRevision(current) !== body.replyRevision
          )
            return new RouteRequestError({
              message: "The conversation settings changed.",
              code: "MobileReplyDefaultsChanged",
            });
          return undefined;
        },
      );
      if (result.disposition === "queued")
        return { disposition: result.snapshot.paused ? "paused" : "queued" };
      if (result.disposition === "started" || result.disposition === "steered")
        return { disposition: result.disposition };
      if (result.reasonCode === "stale-defaults")
        return { disposition: "rejected", reason: "stale-defaults" };
      return rejected;
    },
  };
}
