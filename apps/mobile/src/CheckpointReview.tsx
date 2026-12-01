import { mobileResults, type MobileThreadTail } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { useState } from "react";
import { FlatList, Modal, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { mobileSync } from "./core/sync";
import { parseUnifiedDiff, type ParsedDiffFile } from "./diffParser";
import { Action, colors, styles } from "./ui";

type Checkpoint = NonNullable<typeof MobileThreadTail.Type.reviewCheckpoint>;
type Scope = "turn" | "conversation";
type Review =
  | { state: "loading" | "error"; scope: Scope }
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

  async function load(scope: Scope) {
    setReview({ state: "loading", scope });
    try {
      const { patch, truncated } = Schema.decodeUnknownSync(mobileResults.getCheckpointReview)(
        await mobileSync.rpc("getCheckpointReview", {
          threadId,
          turnCount: checkpoint.turnCount,
          scope,
        }),
      );
      setReview({ state: "ready", scope, files: parseUnifiedDiff(patch), truncated });
    } catch {
      setReview({ state: "error", scope });
    }
  }

  function close() {
    if (review?.state === "loading") return;
    setReview(null);
    setFile(null);
    setShowLarge(false);
  }

  return (
    <View style={styles.row}>
      {checkpoint.canReviewTurn && (
        <Action
          label="Review latest changes"
          disabled={disabled}
          onPress={() => void load("turn")}
        />
      )}
      <Action
        label="Review conversation changes"
        quiet
        disabled={disabled}
        onPress={() => void load("conversation")}
      />
      {review && (
        <Modal animationType="slide" onRequestClose={close}>
          <SafeAreaView style={styles.screen}>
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
                <Action label="Close" quiet disabled={review.state === "loading"} onPress={close} />
              </View>
              {review.state === "loading" && <Text style={styles.muted}>Loading changes…</Text>}
              {review.state === "error" && (
                <>
                  <Text style={styles.muted}>
                    Couldn’t load this checkpoint. Check the host and retry.
                  </Text>
                  <Action label="Retry" onPress={() => void load(review.scope)} />
                </>
              )}
              {review.state === "ready" && (
                <>
                  {review.truncated && (
                    <Text style={styles.muted}>
                      Open this checkpoint on the host for the full diff.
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
                              {`${item.oldLine ?? " "}  ${item.newLine ?? " "}  ${item.type === "add" ? "+" : item.type === "delete" ? "-" : " "}${item.content}`}
                            </Text>
                          )}
                        />
                      )}
                    </>
                  ) : (
                    <FlatList
                      data={review.files}
                      keyExtractor={(entry) => entry.id}
                      ListEmptyComponent={<Text style={styles.muted}>No changed files.</Text>}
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
          </SafeAreaView>
        </Modal>
      )}
    </View>
  );
}
