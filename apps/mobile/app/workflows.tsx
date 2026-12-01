import { mobileResults } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { Stack, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Alert, FlatList, Text, View } from "react-native";
import { useMobileModel } from "../src/core/model";
import { mobileSync } from "../src/core/sync";
import { Action, Card, styles } from "../src/ui";

type Workflow = (typeof mobileResults.getWorkflows.Type.workflows)[number];
const decodeList = Schema.decodeUnknownSync(mobileResults.getWorkflows);
const decodeRetry = Schema.decodeUnknownSync(mobileResults.retryWorkflow);
const kinds = { planning: "Planning", review: "Code review", investigation: "Investigation" };

export default function WorkflowsScreen() {
  const router = useRouter();
  const serverId = useMobileModel((state) => state.server?.serverId);
  const projects = useMobileModel((state) => state.shell?.projects);
  const ready = useMobileModel((state) => state.status === "ready" && !state.stale);
  const [workflows, setWorkflows] = useState<readonly Workflow[]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const busy = useRef(false);

  const load = useCallback(
    async (retry?: Workflow) => {
      if (!ready || busy.current) return;
      busy.current = true;
      setLoading(true);
      setNotice("");
      try {
        if (retry) {
          const result = decodeRetry(
            await mobileSync.rpc(
              "retryWorkflow",
              {
                workflowId: retry.id,
                kind: retry.kind,
                updatedAt: retry.updatedAt,
              },
              true,
            ),
          );
          if (result.status === "host-confirmation")
            setNotice("Review this retry on the host. A previous attempt may already be running.");
          else setNotice("Retry requested.");
        }
        setWorkflows(decodeList(await mobileSync.rpc("getWorkflows", {})).workflows);
      } catch {
        setNotice(
          retry
            ? "Couldn’t confirm the retry. Refresh before trying again."
            : "Couldn’t load workflows. Check your connection and host version.",
        );
      } finally {
        setLoading(false);
        busy.current = false;
      }
    },
    [ready],
  );

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  return (
    <View style={styles.screen}>
      <Stack.Screen options={{ title: "Workflows" }} />
      <FlatList
        contentContainerStyle={styles.content}
        data={workflows}
        keyExtractor={(item) => item.kind + ":" + item.id}
        refreshing={loading}
        onRefresh={() => void load()}
        ListHeaderComponent={
          <View style={{ gap: 8 }}>
            {!ready && <Text style={styles.muted}>Waiting for the host connection…</Text>}
            {!!notice && <Text style={styles.muted}>{notice}</Text>}
            <Action
              label="Refresh workflows"
              quiet
              disabled={!ready || loading}
              onPress={() => void load()}
            />
          </View>
        }
        ListEmptyComponent={
          !loading && !notice && ready ? (
            <Text style={styles.muted}>No active workflows.</Text>
          ) : undefined
        }
        renderItem={({ item }) => (
          <Card>
            <Text style={styles.title}>{item.title}</Text>
            <Text style={styles.muted}>
              {[kinds[item.kind], projects?.find((project) => project.id === item.projectId)?.name]
                .filter(Boolean)
                .join(" · ")}
            </Text>
            {item.stages.map((stage, index) => (
              <View key={index} style={styles.between}>
                <Text style={[styles.muted, { flexShrink: 1 }]}>
                  {stage.label} ·{" "}
                  {stage.needsAnswer ? "Answer needed" : stage.status.replaceAll("_", " ")}
                </Text>
                {stage.threadId && serverId && (
                  <Action
                    label={stage.needsAnswer ? "Answer" : "Open"}
                    quiet
                    onPress={() =>
                      router.push({
                        pathname: "/thread/[serverId]/[threadId]",
                        params: { serverId, threadId: stage.threadId! },
                      })
                    }
                  />
                )}
              </View>
            ))}
            {item.canRetry && (
              <Action
                label="Retry failed stages"
                disabled={!ready || loading}
                onPress={() =>
                  Alert.alert(
                    "Retry failed stages?",
                    "F5 will retry eligible stages on the host.",
                    [
                      { text: "Cancel", style: "cancel" },
                      { text: "Retry", onPress: () => void load(item) },
                    ],
                  )
                }
              />
            )}
          </Card>
        )}
      />
    </View>
  );
}
