import { mobileResults } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { Stack, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Alert, FlatList, Text, View } from "react-native";
import { useMobileModel } from "../src/core/model";
import { mobileSync } from "../src/core/sync";
import { MobileRpcError } from "../src/core/wsClient";
import { Action, Card, styles } from "../src/ui";

type Workflow = (typeof mobileResults.getWorkflows.Type.workflows)[number];
const decodeList = Schema.decodeUnknownSync(mobileResults.getWorkflows);
const decodeRetry = Schema.decodeUnknownSync(mobileResults.retryWorkflow);
const kinds = { planning: "Planning", review: "Code review", investigation: "Investigation" };

export default function WorkflowsScreen() {
  const serverId = useMobileModel((state) => state.server?.serverId);
  return <WorkflowList key={serverId} serverId={serverId} />;
}

function WorkflowList({ serverId }: { serverId: string | undefined }) {
  const router = useRouter();
  const projects = useMobileModel((state) => state.shell?.projects);
  const ready = useMobileModel((state) => state.status === "ready" && !state.stale);
  const [workflows, setWorkflows] = useState<readonly Workflow[]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [listProblem, setListProblem] = useState("");
  const busy = useRef(false);

  const load = useCallback(
    async (retry?: Workflow) => {
      const current = () => useMobileModel.getState().server?.serverId === serverId;
      const state = useMobileModel.getState();
      if (!current() || state.status !== "ready" || state.stale || busy.current) {
        if (retry && current()) setNotice("Wait for the host to finish syncing, then try again.");
        return;
      }
      busy.current = true;
      setLoading(true);
      try {
        if (retry) {
          setNotice("");
          try {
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
            if (current())
              setNotice(
                result.status === "host-confirmation"
                  ? "Open this workflow on the host and press Retry there. A previous attempt may already be running."
                  : "Retry requested.",
              );
          } catch (error) {
            if (current()) {
              const code = error instanceof MobileRpcError ? error.code : "";
              setNotice(
                code === "stale-action"
                  ? "The workflow changed. Review the current stages before retrying."
                  : code === "forbidden"
                    ? "The host denied this retry."
                    : code === "rejected" || code === "host-only"
                      ? "The host declined this retry. Open the workflow on the host."
                      : "Couldn’t confirm the retry. Check the workflow before trying again.",
              );
            }
          }
        }
        const fresh = decodeList(await mobileSync.rpc("getWorkflows", {})).workflows;
        if (current()) {
          setWorkflows(fresh);
          setListProblem("");
        }
      } catch {
        if (current())
          setListProblem("Couldn’t refresh workflows. Check your connection and host version.");
      } finally {
        if (current()) setLoading(false);
        busy.current = false;
      }
    },
    [serverId],
  );

  useFocusEffect(
    useCallback(() => {
      void load();
      const timer = setInterval(() => void load(), 10000);
      return () => clearInterval(timer);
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
            {!!listProblem && <Text style={styles.muted}>{listProblem}</Text>}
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
