import { mobileResults, type MobileThreadTail } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Modal, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { mobileSync } from "./core/sync";
import { useMobileModel } from "./core/model";
import { MobileRpcError } from "./core/wsClient";
import { parseUnifiedDiff, type ParsedDiffFile } from "./diffParser";
import { Action, colors, styles } from "./ui";

type Checkpoint = NonNullable<typeof MobileThreadTail.Type.reviewCheckpoint>;
type Scope = "turn" | "conversation";
type Review =
  | { state: "loading"; scope: Scope }
  | { state: "error"; scope: Scope; message: string; retry: boolean }
  | { state: "ready"; scope: Scope; files: readonly ParsedDiffFile[]; truncated: boolean };

export function CheckpointReview({
  threadId,
  checkpoint,
  disabled,
}: {
  threadId: string;
  checkpoint: Checkpoint;
  disabled: boolean;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [file, setFile] = useState<ParsedDiffFile | null>(null);
  const [showLarge, setShowLarge] = useState(false);
  const active = useMobileModel((state) => state.active);
  const digits = useMemo(
    () =>
      String(
        file?.lines.reduce(
          (largest, line) => Math.max(largest, line.oldLine ?? 0, line.newLine ?? 0),
          0,
        ) ?? 0,
      ).length,
    [file],
  );
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  async function load(scope: Scope) {
    if (disabled || (scope === "turn" && !checkpoint.canReviewTurn)) return;
    const request = ++generation.current;
    setReview({ state: "loading", scope });
    try {
      const { patch, truncated } = Schema.decodeUnknownSync(mobileResults.getCheckpointReview)(
        await mobileSync.rpc(
          "getCheckpointReview",
          {
            threadId,
            turnCount: checkpoint.turnCount,
            scope,
          },
          true,
        ),
      );
      if (request === generation.current)
        setReview({ state: "ready", scope, files: parseUnifiedDiff(patch), truncated });
    } catch (error) {
      if (request !== generation.current) return;
      const code = error instanceof MobileRpcError ? error.code : "";
      const unavailable = code === "workspace-unavailable" || code === "forbidden";
      setReview({
        state: "error",
        scope,
        retry: !unavailable,
        message:
          code === "stale-action"
            ? "The checkpoint changed. Try again after syncing."
            : unavailable
              ? "This patch is unavailable on iPhone. Check the checkpoint on the host."
              : "Couldn’t load the diff. Check the connection and try again.",
      });
    }
  }

  function close() {
    generation.current++;
    setReview(null);
    setFile(null);
    setShowLarge(false);
  }

  return (
    <View style={styles.row}>
      {checkpoint.canReviewTurn && (
        <Action
          label="Review latest checkpoint"
          disabled={disabled}
          onPress={() => void load("turn")}
        />
      )}
      {checkpoint.turnCount > 1 || !checkpoint.canReviewTurn ? (
        <Action
          label="Review conversation changes"
          quiet
          disabled={disabled}
          onPress={() => void load("conversation")}
        />
      ) : null}
      {review && (
        <Modal animationType="slide" onRequestClose={close}>
          <SafeAreaView style={styles.screen}>
            {active ? (
              <View style={[styles.content, { flex: 1 }]}>
                <View style={styles.row}>
                  {file && (
                    <Action
                      label="Changed files"
                      onPress={() => {
                        setFile(null);
                        setShowLarge(false);
                      }}
                    />
                  )}
                  <Action label="Close" quiet onPress={close} />
                </View>
                {review.state === "loading" && <Text style={styles.muted}>Loading changes…</Text>}
                {review.state === "error" && (
                  <>
                    <Text style={styles.muted}>{review.message}</Text>
                    {review.retry && (
                      <Action
                        label="Retry"
                        disabled={
                          disabled || (review.scope === "turn" && !checkpoint.canReviewTurn)
                        }
                        onPress={() => void load(review.scope)}
                      />
                    )}
                  </>
                )}
                {review.state === "ready" && (
                  <>
                    {review.truncated && (
                      <Text style={styles.muted}>
                        The file list and patch are partial. Open this checkpoint on the host for
                        the full diff.
                      </Text>
                    )}
                    {file ? (
                      <>
                        <Text style={styles.muted}>{file.newPath ?? file.oldPath ?? "File"}</Text>
                        {file.lines.length > 2000 && !showLarge ? (
                          <Action
                            label={`Show ${file.lines.length} diff lines`}
                            onPress={() => setShowLarge(true)}
                          />
                        ) : (
                          <FlatList
                            key={file.id}
                            data={file.lines}
                            keyExtractor={(line) => line.id}
                            renderItem={({ item }) => (
                              <Text
                                selectable
                                style={{
                                  fontFamily: "Courier",
                                  color:
                                    item.type === "add"
                                      ? "#a0e3ab"
                                      : item.type === "delete"
                                        ? "#ffa9a9"
                                        : colors.muted,
                                }}
                              >
                                {`${String(item.oldLine ?? "").padStart(digits)}  ${String(item.newLine ?? "").padStart(digits)}  ${item.type === "add" ? "+" : item.type === "delete" ? "-" : " "}${item.content}`}
                              </Text>
                            )}
                          />
                        )}
                      </>
                    ) : (
                      <FlatList
                        data={review.files}
                        keyExtractor={(entry) => entry.id}
                        ListEmptyComponent={
                          <Text style={styles.muted}>
                            {review.truncated
                              ? "No complete file patches fit on iPhone."
                              : "No changed files."}
                          </Text>
                        }
                        renderItem={({ item }) => (
                          <Action
                            label={item.newPath ?? item.oldPath ?? "File"}
                            quiet
                            onPress={() => setFile(item)}
                          />
                        )}
                      />
                    )}
                  </>
                )}
              </View>
            ) : (
              <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background }]} />
            )}
          </SafeAreaView>
        </Modal>
      )}
    </View>
  );
}
