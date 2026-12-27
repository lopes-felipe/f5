import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { RuntimeItemId, type ProviderRuntimeEvent, type TurnId } from "@t3tools/contracts";
import { Effect, Random } from "effect";

export interface AssistantTextBlockState {
  readonly itemId: string;
  readonly blockIndex: number;
  readonly messageId: string | undefined;
  snapshotText?: string;
  interrupted?: boolean;
  emittedTextDelta: boolean;
  readonly emittedTextParts: string[];
  fallbackText: string;
  streamClosed: boolean;
  completionEmitted: boolean;
}

export function extractAssistantTextBlocks(message: SDKMessage): Array<string> {
  if (message.type !== "assistant") {
    return [];
  }

  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return [];
  }

  const fragments: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") {
      fragments.push(candidate.text);
    }
  }

  return fragments;
}

interface AssistantTextTurn {
  readonly turnId: TurnId;
  readonly assistantTextBlocks: Map<number, AssistantTextBlockState>;
  readonly assistantTextBlockOrder: AssistantTextBlockState[];
  nextSyntheticAssistantBlockIndex: number;
  assistantStreamMessageId?: string;
  assistantSnapshotUuids?: Set<string>;
}
type TextEvent = Extract<ProviderRuntimeEvent, { type: "content.delta" | "item.completed" }>;
type EmittedTextEvent = TextEvent extends infer E
  ? E extends TextEvent
    ? Pick<E, "type" | "itemId" | "turnId" | "payload" | "raw">
    : never
  : never;

/** Keeps completion text and stream deltas in the same ordered block state. */
export function makeClaudeAssistantText<C extends { turnState: AssistantTextTurn | undefined }>(
  emit: (context: C, event: EmittedTextEvent) => Effect.Effect<void>,
) {
  const ensureAssistantTextBlock = (
    context: C,
    blockIndex: number,
    options?: {
      readonly fallbackText?: string;
      readonly streamClosed?: boolean;
    },
  ): Effect.Effect<
    | {
        readonly blockIndex: number;
        readonly block: AssistantTextBlockState;
      }
    | undefined
  > =>
    Effect.gen(function* () {
      const turnState = context.turnState;
      if (!turnState) {
        return undefined;
      }

      const existing = turnState.assistantTextBlocks.get(blockIndex);
      if (
        existing &&
        !existing.completionEmitted &&
        existing.messageId === turnState.assistantStreamMessageId
      ) {
        if (existing.fallbackText.length === 0 && options?.fallbackText) {
          existing.fallbackText = options.fallbackText;
        }
        if (options?.streamClosed) {
          existing.streamClosed = true;
        }
        return { blockIndex, block: existing };
      }

      const block: AssistantTextBlockState = {
        itemId: yield* Random.nextUUIDv4,
        blockIndex,
        messageId: turnState.assistantStreamMessageId,
        emittedTextDelta: false,
        emittedTextParts: [],
        fallbackText: options?.fallbackText ?? "",
        streamClosed: options?.streamClosed ?? false,
        completionEmitted: false,
      };
      turnState.assistantTextBlocks.set(blockIndex, block);
      turnState.assistantTextBlockOrder.push(block);
      return { blockIndex, block };
    });

  const streamAssistantText = (
    context: C,
    blockIndex: number,
    delta: string,
    message: SDKMessage,
    method: string,
  ) =>
    Effect.gen(function* () {
      const turn = context.turnState;
      if (!turn || delta.length === 0) return;
      const entry = yield* ensureAssistantTextBlock(context, blockIndex);
      if (!entry) return;
      entry.block.emittedTextDelta = true;
      entry.block.emittedTextParts.push(delta);
      yield* emit(context, {
        type: "content.delta",
        turnId: turn.turnId,
        itemId: RuntimeItemId.make(entry.block.itemId),
        payload: { streamKind: "assistant_text", delta },
        raw: { source: "claude.sdk.message", method, payload: message },
      });
    });

  const createSyntheticAssistantTextBlock = (
    context: C,
    fallbackText: string,
  ): Effect.Effect<
    | {
        readonly blockIndex: number;
        readonly block: AssistantTextBlockState;
      }
    | undefined
  > =>
    Effect.gen(function* () {
      const turnState = context.turnState;
      if (!turnState) {
        return undefined;
      }

      const blockIndex = turnState.nextSyntheticAssistantBlockIndex;
      turnState.nextSyntheticAssistantBlockIndex -= 1;
      return yield* ensureAssistantTextBlock(context, blockIndex, {
        fallbackText,
        streamClosed: true,
      });
    });

  const completeAssistantTextBlock = (
    context: C,
    block: AssistantTextBlockState,
    options?: {
      readonly force?: boolean;
      readonly rawMethod?: string;
      readonly rawPayload?: unknown;
      readonly correction?: boolean;
    },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turnState = context.turnState;
      if (!turnState || (block.completionEmitted && !options?.correction)) {
        return;
      }

      if (!options?.force && !block.streamClosed) {
        return;
      }

      const streamedText = block.emittedTextDelta
        ? block.emittedTextParts.join("")
        : block.fallbackText;
      const text = block.snapshotText || streamedText;
      if (!block.emittedTextDelta && !block.completionEmitted && text.length > 0) {
        yield* emit(context, {
          type: "content.delta",
          turnId: turnState.turnId,
          itemId: RuntimeItemId.make(block.itemId),
          payload: {
            streamKind: "assistant_text",
            delta: text,
          },
          ...(options?.rawMethod || options?.rawPayload
            ? {
                raw: {
                  source: "claude.sdk.message" as const,
                  ...(options.rawMethod ? { method: options.rawMethod } : {}),
                  payload: options?.rawPayload,
                },
              }
            : {}),
        });
      }

      block.completionEmitted = true;
      if (turnState.assistantTextBlocks.get(block.blockIndex) === block) {
        turnState.assistantTextBlocks.delete(block.blockIndex);
      }

      yield* emit(context, {
        type: "item.completed",
        itemId: RuntimeItemId.make(block.itemId),
        turnId: turnState.turnId,
        payload: {
          itemType: "assistant_message",
          status: "completed",
          title: block.interrupted ? "Interrupted reply" : "Assistant message",
          data: {
            text,
            ...(block.interrupted ? { interrupted: true } : {}),
            ...(block.snapshotText &&
            text !== streamedText &&
            (block.emittedTextDelta || options?.correction)
              ? { authoritativeSnapshot: true }
              : {}),
          },
          ...(block.fallbackText.length > 0 ? { detail: block.fallbackText } : {}),
        },
        ...(options?.rawMethod || options?.rawPayload
          ? {
              raw: {
                source: "claude.sdk.message" as const,
                ...(options.rawMethod ? { method: options.rawMethod } : {}),
                payload: options?.rawPayload,
              },
            }
          : {}),
      });
    });

  const backfillAssistantTextBlocksFromSnapshot = (
    context: C,
    message: SDKMessage,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turnState = context.turnState;
      if (!turnState || message.type !== "assistant") {
        return;
      }

      const snapshotTextBlocks = extractAssistantTextBlocks(message);
      if (snapshotTextBlocks.length === 0) {
        return;
      }

      const snapshots = (turnState.assistantSnapshotUuids ??= new Set());
      if (snapshots.has(message.uuid)) return;
      snapshots.add(message.uuid);
      const remaining = turnState.assistantTextBlockOrder.filter(
        (block) => block.messageId === message.message.id,
      );
      const cumulative =
        message.aborted &&
        remaining.length === snapshotTextBlocks.length &&
        remaining.some((block) => block.snapshotText !== undefined);
      const orderedBlocks = cumulative
        ? remaining
        : turnState.assistantTextBlockOrder.filter(
            (block) =>
              block.snapshotText === undefined &&
              (block.messageId === undefined || block.messageId === message.message.id),
          );

      for (const [position, text] of snapshotTextBlocks.entries()) {
        const block =
          orderedBlocks[position] ??
          (text ? (yield* createSyntheticAssistantTextBlock(context, text))?.block : undefined);
        if (!block) continue;
        if (cumulative && block.snapshotText !== undefined) continue;
        block.snapshotText = text;
        if (message.aborted) {
          block.interrupted = true;
          block.streamClosed = true;
        }
        const correction =
          block.completionEmitted &&
          text.length > 0 &&
          (block.interrupted === true ||
            text !==
              (block.emittedTextDelta ? block.emittedTextParts.join("") : block.fallbackText));
        if (block.streamClosed && (!block.completionEmitted || correction)) {
          yield* completeAssistantTextBlock(context, block, {
            correction,
            rawMethod: "claude/assistant",
            rawPayload: message,
          });
        }
      }
    });

  return {
    ensureAssistantTextBlock,
    streamAssistantText,
    completeAssistantTextBlock,
    backfillAssistantTextBlocksFromSnapshot,
  };
}
