import { mobileResults } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, FlatList, Pressable, RefreshControl, View } from "react-native";
import Animated from "react-native-reanimated";
import { useMobileModel } from "../../../src/core/model";
import { mobileSync } from "../../../src/core/sync";
import { Icon } from "../../../src/design/icons";
import {
  Button,
  Card,
  EmptyState,
  entering,
  Screen,
  Text,
  type Tone,
} from "../../../src/design/primitives";
import { useTheme } from "../../../src/design/theme";
import { space, type Status } from "../../../src/design/tokens";
import { showToast } from "../../../src/design/toast";
import { ConnectionPill } from "../../../src/features/connection/ConnectionPill";
import { describeRpcError } from "../../../src/features/shared/hostAction";

export { RouteErrorBoundary as ErrorBoundary } from "../../../src/features/shared/ErrorBoundary";

type Workflow = (typeof mobileResults.getWorkflows.Type.workflows)[number];
type Stage = Workflow["stages"][number];
const decodeList = Schema.decodeUnknownSync(mobileResults.getWorkflows);
const decodeRetry = Schema.decodeUnknownSync(mobileResults.retryWorkflow);
const kinds = { planning: "Planning", review: "Code review", investigation: "Investigation" };
const FALLBACK_POLL_MS = 30_000;

function stageStatus(stage: Stage): Status | null {
  if (stage.needsAnswer) return "attention";
  if (/fail|error|cancel/.test(stage.status)) return "destructive";
  if (/complete|done|succeed|approved/.test(stage.status)) return "success";
  if (/run|progress|active|working|start/.test(stage.status)) return "info";
  if (/wait|pending|block/.test(stage.status)) return "warning";
  return null;
}

function StageStepper({ stages }: { stages: readonly Stage[] }) {
  const palette = useTheme();
  return (
    <View
      accessible
      accessibilityLabel={stages
        .map(
          (stage) =>
            `${stage.label}: ${stage.needsAnswer ? "answer needed" : stage.status.replaceAll("_", " ")}`,
        )
        .join(", ")}
      style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}
    >
      {stages.map((stage, index) => {
        const status = stageStatus(stage);
        return (
          <View
            key={index}
            style={{ flexDirection: "row", alignItems: "center", flex: 1, gap: space.xs }}
          >
            <View
              style={{
                width: 10,
                height: 10,
                borderRadius: 5,
                backgroundColor: status ? palette.status[status].fill : palette.input,
              }}
            />
            {index < stages.length - 1 && (
              <View
                style={{ flex: 1, height: 2, borderRadius: 1, backgroundColor: palette.border }}
              />
            )}
          </View>
        );
      })}
    </View>
  );
}

function WorkflowCard({
  workflow,
  projectName,
  serverId,
  ready,
  onRetry,
  index,
}: {
  workflow: Workflow;
  projectName: string | undefined;
  serverId: string | undefined;
  ready: boolean;
  onRetry: (workflow: Workflow) => void;
  index: number;
}) {
  const router = useRouter();
  const palette = useTheme();
  const waiting = workflow.stages.find((stage) => stage.needsAnswer && stage.threadId);
  const openStage = (threadId: string) => {
    if (serverId)
      router.push({ pathname: "/thread/[serverId]/[threadId]", params: { serverId, threadId } });
  };
  return (
    <Animated.View entering={entering(index)}>
      <Card>
        <Text variant="headline">{workflow.title}</Text>
        <Text variant="footnote" tone="muted">
          {[kinds[workflow.kind], projectName].filter(Boolean).join(" · ")}
        </Text>
        <View style={{ paddingVertical: space.xs }}>
          <StageStepper stages={workflow.stages} />
        </View>
        {waiting?.threadId ? (
          <Card tone="attention" style={{ padding: space.md }}>
            <Text variant="callout" tone="attention">
              {waiting.label} needs your answer.
            </Text>
            <Button
              label="Answer"
              size="sm"
              variant="primary"
              onPress={() => openStage(waiting.threadId!)}
            />
          </Card>
        ) : null}
        <View style={{ gap: 2 }}>
          {workflow.stages.map((stage, stageIndex) => {
            const status = stageStatus(stage);
            const tone: Tone = status ?? "muted";
            return (
              <Pressable
                key={stageIndex}
                accessibilityRole={stage.threadId ? "button" : "text"}
                disabled={!stage.threadId}
                onPress={() => stage.threadId && openStage(stage.threadId)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  minHeight: 40,
                  paddingHorizontal: space.xs,
                  borderRadius: 8,
                  backgroundColor: pressed ? palette.controlHover : "transparent",
                })}
              >
                <Text style={{ flex: 1 }} numberOfLines={1}>
                  {stage.label}
                </Text>
                <Text variant="footnote" tone={tone}>
                  {stage.needsAnswer ? "Answer needed" : stage.status.replaceAll("_", " ")}
                </Text>
                {stage.threadId ? (
                  <Icon name="chevron.right" size={12} color={palette.faintForeground} />
                ) : null}
              </Pressable>
            );
          })}
        </View>
        {workflow.canRetry ? (
          <Button
            label="Retry failed stages"
            icon="arrow.clockwise"
            disabled={!ready}
            onPress={() => onRetry(workflow)}
          />
        ) : null}
      </Card>
    </Animated.View>
  );
}

export default function WorkflowsScreen() {
  const serverId = useMobileModel((state) => state.server?.serverId);
  return <WorkflowList key={serverId} serverId={serverId} />;
}

function WorkflowList({ serverId }: { serverId: string | undefined }) {
  const palette = useTheme();
  const projects = useMobileModel((state) => state.shell?.projects);
  const shellSequence = useMobileModel((state) => state.shell?.snapshotSequence);
  const ready = useMobileModel((state) => state.status === "ready");
  const [workflows, setWorkflows] = useState<readonly Workflow[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState("");
  const [focused, setFocused] = useState(false);
  const busy = useRef(false);
  const current = useCallback(
    () => useMobileModel.getState().server?.serverId === serverId,
    [serverId],
  );

  const load = useCallback(async () => {
    if (!current() || useMobileModel.getState().status !== "ready" || busy.current) return;
    busy.current = true;
    setLoading(true);
    try {
      const fresh = decodeList(await mobileSync.rpc("getWorkflows", {})).workflows;
      if (current()) {
        setWorkflows(fresh);
        setProblem("");
      }
    } catch {
      if (current())
        setProblem("Couldn't refresh workflows. Check your connection and host version.");
    } finally {
      busy.current = false;
      if (current()) setLoading(false);
    }
  }, [current]);

  async function retry(workflow: Workflow) {
    try {
      const result = decodeRetry(
        await mobileSync.rpc(
          "retryWorkflow",
          { workflowId: workflow.id, kind: workflow.kind, updatedAt: workflow.updatedAt },
          true,
        ),
      );
      if (!current()) return;
      showToast(
        result.status === "host-confirmation"
          ? "Open this workflow on the host and press Retry there. A previous attempt may still be running."
          : "Retry requested",
        { tone: result.status === "host-confirmation" ? "warning" : "success" },
      );
    } catch (error) {
      if (current())
        showToast(
          describeRpcError(error, {
            "stale-action": "The workflow changed. Review the current stages before retrying.",
            forbidden: "The host denied this retry.",
            rejected: "The host declined this retry. Open the workflow on the host.",
            "host-only": "The host declined this retry. Open the workflow on the host.",
          }),
          { tone: "warning" },
        );
    }
    void load();
  }

  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      void load();
      const timer = setInterval(() => void load(), FALLBACK_POLL_MS);
      return () => {
        setFocused(false);
        clearInterval(timer);
      };
    }, [load]),
  );

  // Workflow events refresh the shell; follow them while the tab is visible.
  useEffect(() => {
    if (!focused || shellSequence === undefined) return;
    const timer = setTimeout(() => void load(), 800);
    return () => clearTimeout(timer);
  }, [focused, load, shellSequence]);

  useEffect(() => {
    if (ready && focused) void load();
  }, [focused, load, ready]);

  return (
    <Screen grouped>
      <FlatList
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: space.lg, gap: space.md, flexGrow: 1 }}
        data={workflows ?? []}
        keyExtractor={(item) => item.kind + ":" + item.id}
        refreshControl={
          <RefreshControl
            refreshing={loading}
            onRefresh={() => void load()}
            tintColor={palette.mutedForeground}
          />
        }
        ListHeaderComponent={
          <View style={{ gap: space.sm }}>
            <ConnectionPill expanded />
            {problem ? <Text tone="destructive">{problem}</Text> : null}
          </View>
        }
        ListEmptyComponent={
          workflows ? (
            <EmptyState
              icon="square.stack.3d.up"
              title="No active workflows"
              message="Planning, review and investigation workflows started on the host appear here."
            />
          ) : undefined
        }
        renderItem={({ item, index }) => (
          <WorkflowCard
            workflow={item}
            index={index}
            projectName={projects?.find((project) => project.id === item.projectId)?.name}
            serverId={serverId}
            ready={ready}
            onRetry={(workflow) =>
              Alert.alert("Retry failed stages?", "F5 will retry eligible stages on the host.", [
                { text: "Cancel", style: "cancel" },
                { text: "Retry", onPress: () => void retry(workflow) },
              ])
            }
          />
        )}
      />
    </Screen>
  );
}
