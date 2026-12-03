import { mobileResults, type mobileMethods } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { useRef, useState } from "react";
import { Alert, FlatList, KeyboardAvoidingView, Modal, Platform, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { mobileSync } from "./core/sync";
import { useMobileModel } from "./core/model";
import { MobileRpcError } from "./core/wsClient";
import { Action, Card, Field, styles } from "./ui";

type Snapshot = typeof mobileResults.getQueue.Type;
type Change = typeof mobileMethods.updateQueue.Type.change;
type Draft = { itemId: string; updatedAt: string; text: string };
const decodeQueue = Schema.decodeUnknownSync(mobileResults.getQueue);

export function TurnQueue({ threadId, disabled }: { threadId: string; disabled: boolean }) {
  const active = useMobileModel((state) => state.active);
  const [open, setOpen] = useState(false);
  const [queue, setQueue] = useState<Snapshot | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const busy = useRef(false);

  async function run(change?: Change) {
    if (busy.current || disabled || (change && !queue)) return;
    busy.current = true;
    setOpen(true);
    setLoading(true);
    setNotice("");
    try {
      const result =
        change && queue
          ? await mobileSync.rpc("updateQueue", { threadId, revision: queue.revision, change })
          : await mobileSync.rpc("getQueue", { threadId });
      setQueue(decodeQueue(result));
      if (change) setDraft(null);
    } catch (error) {
      const code = error instanceof MobileRpcError ? error.code : "";
      if (code !== "invalid-request" && code !== "host-only") setQueue(null);
      setNotice(
        code === "invalid-request"
          ? "This text isn’t supported in a queued turn."
          : code === "host-only"
            ? "Manage this turn or hold on the host."
            : code === "forbidden"
              ? "The host denied access to the queue."
              : "Couldn’t confirm the queue. Refresh before making another change.",
      );
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  function close() {
    if (busy.current) return;
    setOpen(false);
    setQueue(null);
    setDraft(null);
  }

  function move(index: number, offset: number) {
    const itemIds = queue?.items.map((item) => item.itemId);
    if (!itemIds || !itemIds[index] || !itemIds[index + offset]) return;
    [itemIds[index], itemIds[index + offset]] = [itemIds[index + offset]!, itemIds[index]!];
    void run({ action: "reorder", itemIds });
  }

  return (
    <>
      <Action label="Turn queue" quiet disabled={disabled || loading} onPress={() => void run()} />
      {open && (
        <Modal animationType="slide" onRequestClose={close}>
          <SafeAreaView style={styles.screen}>
            {active && (
              <KeyboardAvoidingView
                behavior={Platform.OS === "ios" ? "padding" : undefined}
                style={[styles.content, { flex: 1 }]}
              >
                <View style={styles.row}>
                  <Action label="Close" quiet disabled={loading} onPress={close} />
                  <Action
                    label="Refresh queue"
                    quiet
                    disabled={loading || disabled}
                    onPress={() => void run()}
                  />
                  {queue && (
                    <Action
                      label={queue.paused ? "Resume queue" : "Pause queue"}
                      disabled={loading || disabled || (queue.paused && !queue.canResume)}
                      onPress={() => void run({ action: "pause", paused: !queue.paused })}
                    />
                  )}
                </View>
                {queue?.paused && !queue.canResume && (
                  <Text style={styles.muted}>
                    The host is holding this queue. See the host for recovery options.
                  </Text>
                )}
                {loading && <Text style={styles.muted}>Syncing queue…</Text>}
                {!!notice && <Text style={styles.muted}>{notice}</Text>}
                {draft && (
                  <Card>
                    <Field
                      value={draft.text}
                      onChangeText={(text) => setDraft({ ...draft, text })}
                      accessibilityLabel="Queued message"
                      maxLength={8000}
                      multiline
                      style={{ maxHeight: 112 }}
                      editable={!loading}
                    />
                    <View style={styles.row}>
                      <Action
                        label="Save edit"
                        disabled={
                          loading ||
                          disabled ||
                          !queue ||
                          !draft.text.trim() ||
                          !queue.items.some(
                            (item) =>
                              item.itemId === draft.itemId && item.updatedAt === draft.updatedAt,
                          )
                        }
                        onPress={() => void run({ action: "edit", ...draft })}
                      />
                      <Action
                        label="Discard edit"
                        quiet
                        disabled={loading}
                        onPress={() => setDraft(null)}
                      />
                    </View>
                  </Card>
                )}
                {queue && (
                  <FlatList
                    data={queue.items}
                    keyExtractor={(item) => item.itemId}
                    refreshing={loading}
                    onRefresh={() => void run()}
                    keyboardShouldPersistTaps="handled"
                    ListEmptyComponent={<Text style={styles.muted}>No queued turns.</Text>}
                    renderItem={({ item, index }) => {
                      const locked =
                        loading || disabled || item.status === "dispatching" || item.locked;
                      const identity = { itemId: item.itemId, updatedAt: item.updatedAt };
                      const reordering =
                        locked ||
                        queue.items.some((entry) => entry.status === "dispatching" || entry.locked);
                      return (
                        <Card>
                          <Text style={styles.muted} numberOfLines={5}>
                            {item.text || "Queued attachment"}
                          </Text>
                          <Text style={styles.muted}>
                            {item.scheduledAt
                              ? item.status +
                                " · Scheduled " +
                                new Date(item.scheduledAt).toLocaleString()
                              : item.status}
                          </Text>
                          <View style={styles.row}>
                            <Action
                              label="Edit"
                              quiet
                              disabled={locked || !item.editable}
                              onPress={() => setDraft({ ...identity, text: item.text })}
                            />
                            <Action
                              label="Move up"
                              quiet
                              disabled={reordering || index === 0}
                              onPress={() => move(index, -1)}
                            />
                            <Action
                              label="Move down"
                              quiet
                              disabled={reordering || index === queue.items.length - 1}
                              onPress={() => move(index, 1)}
                            />
                            <Action
                              label="Promote"
                              quiet
                              disabled={reordering || !queue.canPromote || item.status !== "queued"}
                              onPress={() => void run({ action: "promote", ...identity })}
                            />
                            <Action
                              label="Cancel turn"
                              quiet
                              disabled={locked}
                              onPress={() =>
                                Alert.alert(
                                  "Cancel queued turn?",
                                  "The message will be removed from the queue.",
                                  [
                                    { text: "Keep", style: "cancel" },
                                    {
                                      text: "Cancel turn",
                                      style: "destructive",
                                      onPress: () => void run({ action: "cancel", ...identity }),
                                    },
                                  ],
                                )
                              }
                            />
                          </View>
                        </Card>
                      );
                    }}
                  />
                )}
              </KeyboardAvoidingView>
            )}
          </SafeAreaView>
        </Modal>
      )}
    </>
  );
}
