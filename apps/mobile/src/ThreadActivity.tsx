import { MobileCommandExecution, type MobileThreadTail } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { useState } from "react";
import { Text, View } from "react-native";
import { mobileSync } from "./core/sync";
import { Action, Card, styles } from "./ui";

type Activity = (typeof MobileThreadTail.Type.activity)[number];
const decode = Schema.decodeUnknownSync(MobileCommandExecution);

export function ThreadActivity({
  threadId,
  activity,
  ready,
}: {
  threadId: string;
  activity: typeof MobileThreadTail.Type.activity;
  ready: boolean;
}) {
  // Pages have their own cards in the conversation, so they are not listed again here.
  const tools = activity.filter((item) => !item.htmlRender);
  if (!tools.length) return null;
  const rows = [...new Map(tools.map((item) => [item.executionId ?? item.id, item])).values()];
  return (
    <Card title="Activity">
      {rows.map((item) => (
        <ActivityRow
          key={item.executionId ?? item.id}
          threadId={threadId}
          activity={item}
          ready={ready}
        />
      ))}
    </Card>
  );
}

function ActivityRow({
  threadId,
  activity,
  ready,
}: {
  threadId: string;
  activity: Activity;
  ready: boolean;
}) {
  const [execution, setExecution] = useState<typeof MobileCommandExecution.Type>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  return (
    <View style={{ gap: 4 }}>
      <Text style={styles.muted}>{activity.summary}</Text>
      {activity.executionId && (
        <Action
          quiet
          label={execution ? "Hide command output" : "View command output"}
          disabled={!ready || busy}
          onPress={() => {
            if (execution) {
              setExecution(null);
              return;
            }
            setBusy(true);
            setError(false);
            void mobileSync
              .rpc("getCommandExecution", { threadId, id: activity.executionId! }, true)
              .then((value) => {
                const result = decode(value);
                if (result) setExecution(result);
                else setError(true);
              })
              .catch(() => setError(true))
              .finally(() => setBusy(false));
          }}
        />
      )}
      {error && <Text style={styles.alert}>Command output is unavailable.</Text>}
      {execution && (
        <>
          <Text selectable style={styles.text}>
            {execution.title}
          </Text>
          <Text selectable style={[styles.muted, { fontFamily: "Menlo" }]}>
            {execution.output || "No output"}
          </Text>
          {execution.truncated && (
            <Text style={styles.muted}>Open on the host for more output.</Text>
          )}
        </>
      )}
    </View>
  );
}
