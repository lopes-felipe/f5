import {
  MobileCommandExecution,
  type MobileMessage,
  type MobileTurnSummary,
} from "@t3tools/contracts/mobile/v1";
import { isImageOnlyBootstrapPrompt } from "@t3tools/shared/composerSendText";
import { Schema } from "effect";
import * as Clipboard from "expo-clipboard";
import { memo, useState } from "react";
import { ActionSheetIOS, Pressable, ScrollView, View } from "react-native";
import { mobileSync } from "../../core/sync";
import { Icon } from "../../design/icons";
import { Button, Card, Spinner, Text } from "../../design/primitives";
import { useTheme } from "../../design/theme";
import { radius, space } from "../../design/tokens";
import { showToast } from "../../design/toast";
import { Markdown } from "../markdown/Markdown";
import { describeRpcError } from "../shared/hostAction";
import { workSummary, type Activity } from "./timeline";

type Message = typeof MobileMessage.Type;
const decodeExecution = Schema.decodeUnknownSync(MobileCommandExecution);

function copyMessage(text: string) {
  ActionSheetIOS.showActionSheetWithOptions(
    { options: ["Copy message", "Cancel"], cancelButtonIndex: 1 },
    (index) => {
      if (index === 0) void Clipboard.setStringAsync(text).then(() => showToast("Copied"));
    },
  );
}

function Attachments({ count }: { count: number }) {
  const palette = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
      <Icon name="photo" size={13} color={palette.mutedForeground} />
      <Text variant="footnote" tone="muted">
        {count === 1 ? "Photo attachment" : `${count} photo attachments`}
      </Text>
    </View>
  );
}

/** Your messages sit right in a bubble; the agent's run full width, like the desktop. */
export const MessageItem = memo(function MessageItem({ message }: { message: Message }) {
  const palette = useTheme();
  const showText = !isImageOnlyBootstrapPrompt(message.text) || !message.imageCount;
  if (message.role === "user")
    return (
      <View style={{ alignItems: "flex-end", paddingLeft: space.xxl * 1.5 }}>
        <Pressable
          onLongPress={() => copyMessage(message.text)}
          accessibilityHint="Long-press to copy"
          style={{
            backgroundColor: palette.secondary,
            borderRadius: radius.sheet,
            borderCurve: "continuous",
            borderBottomRightRadius: radius.control / 2,
            paddingHorizontal: space.md + 2,
            paddingVertical: space.sm + 2,
            gap: space.xs,
          }}
        >
          {showText ? <Markdown text={message.text} streaming={message.streaming} /> : null}
          {message.imageCount ? <Attachments count={message.imageCount} /> : null}
        </Pressable>
      </View>
    );
  return (
    <Pressable onLongPress={() => copyMessage(message.text)} style={{ gap: space.xs }}>
      {message.role !== "assistant" ? (
        <Text variant="caption" tone="muted">
          {message.role === "system" ? "System" : message.role}
        </Text>
      ) : null}
      {showText ? <Markdown text={message.text} streaming={message.streaming} /> : null}
      {message.imageCount ? <Attachments count={message.imageCount} /> : null}
      {message.truncated ? (
        <Text variant="footnote" tone="muted">
          Shortened on iPhone. Open the conversation on the host for the full message.
        </Text>
      ) : null}
    </Pressable>
  );
});

function ToolGlyph({ entry, live }: { entry: Activity; live: boolean }) {
  const palette = useTheme();
  if (entry.status === "failed" || entry.kind === "runtime.error")
    return <Icon name="xmark.circle.fill" size={14} color={palette.status.destructive.fill} />;
  if (live && (entry.status === "running" || entry.kind === "tool.started")) return <Spinner />;
  return (
    <Icon
      name={entry.executionId ? "terminal" : "wrench.and.screwdriver"}
      size={13}
      color={palette.faintForeground}
    />
  );
}

function CommandOutput({ threadId, executionId }: { threadId: string; executionId: string }) {
  const palette = useTheme();
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "error"; message: string }
    | { kind: "ready"; execution: NonNullable<typeof MobileCommandExecution.Type> }
  >({ kind: "idle" });
  if (state.kind === "idle" || state.kind === "error")
    return (
      <View style={{ gap: space.xs }}>
        {state.kind === "error" ? (
          <Text variant="footnote" tone="destructive">
            {state.message}
          </Text>
        ) : null}
        <Button
          label="Show output"
          size="sm"
          variant="ghost"
          icon="chevron.down"
          style={{ alignSelf: "flex-start" }}
          onPress={() => {
            setState({ kind: "loading" });
            void mobileSync
              .rpc("getCommandExecution", { threadId, id: executionId }, true)
              .then((value) => {
                const execution = decodeExecution(value);
                setState(
                  execution
                    ? { kind: "ready", execution }
                    : { kind: "error", message: "Command output is unavailable." },
                );
              })
              .catch((error: unknown) =>
                setState({
                  kind: "error",
                  message: describeRpcError(error, {}, "Command output is unavailable."),
                }),
              );
          }}
        />
      </View>
    );
  if (state.kind === "loading") return <Spinner label="Loading output" />;
  const { execution } = state;
  return (
    <View
      style={{
        backgroundColor: palette.secondary,
        borderRadius: radius.control,
        overflow: "hidden",
      }}
    >
      <Text
        variant="footnote"
        mono
        selectable
        style={{ padding: space.sm, color: palette.mutedForeground }}
      >
        $ {execution.title}
      </Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <Text variant="footnote" mono selectable style={{ padding: space.sm, paddingTop: 0 }}>
          {execution.output || "No output"}
        </Text>
      </ScrollView>
      {execution.truncated ? (
        <Text variant="caption" tone="muted" style={{ padding: space.sm }}>
          Open on the host for the rest of the output.
        </Text>
      ) : null}
    </View>
  );
}

/** Consecutive tool activity, collapsed to one line until opened. */
export const WorkLog = memo(function WorkLog({
  threadId,
  entries,
  live,
}: {
  threadId: string;
  entries: readonly Activity[];
  live: boolean;
}) {
  const palette = useTheme();
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const latest = entries.at(-1);
  return (
    <View style={{ gap: space.xs }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={(live ? "Working. " : "Worked. ") + workSummary(entries)}
        onPress={() => setOpen((value) => !value)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          minHeight: 34,
          paddingHorizontal: space.sm,
          borderRadius: radius.control,
          backgroundColor: pressed ? palette.controlHover : "transparent",
        })}
      >
        {live ? <Spinner /> : <Icon name="hammer" size={13} color={palette.faintForeground} />}
        <Text variant="footnote" tone="muted" style={{ flexShrink: 0 }}>
          {live ? "Working" : "Worked"} · {workSummary(entries)}
        </Text>
        {!open && latest ? (
          <Text variant="footnote" tone="faint" numberOfLines={1} style={{ flex: 1 }}>
            {latest.summary}
          </Text>
        ) : (
          <View style={{ flex: 1 }} />
        )}
        <Icon
          name={open ? "chevron.up" : "chevron.down"}
          size={11}
          color={palette.faintForeground}
        />
      </Pressable>
      {open ? (
        <View
          style={{
            gap: space.xs,
            paddingLeft: space.sm,
            borderLeftWidth: 2,
            borderLeftColor: palette.border,
            marginLeft: space.md,
          }}
        >
          {entries.map((entry) => (
            <View key={entry.id} style={{ gap: space.xs, paddingLeft: space.sm }}>
              <Pressable
                accessibilityRole={entry.executionId ? "button" : "text"}
                disabled={!entry.executionId}
                onPress={() => setExpanded((value) => (value === entry.id ? null : entry.id))}
                style={{
                  flexDirection: "row",
                  gap: space.sm,
                  alignItems: "flex-start",
                  minHeight: 28,
                  paddingVertical: 3,
                }}
              >
                <View style={{ paddingTop: 2 }}>
                  <ToolGlyph entry={entry} live={live} />
                </View>
                <Text variant="footnote" style={{ flex: 1 }} selectable>
                  {entry.summary}
                </Text>
              </Pressable>
              {expanded === entry.id && entry.executionId ? (
                <CommandOutput threadId={threadId} executionId={entry.executionId} />
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});

export function TurnChip({
  turn,
  onReview,
}: {
  turn: typeof MobileTurnSummary.Type;
  onReview?: (() => void) | undefined;
}) {
  const palette = useTheme();
  const stats = turn.diffStats!;
  return (
    <Pressable
      accessibilityRole={onReview ? "button" : "text"}
      accessibilityLabel={`Changed ${stats.files} files, ${stats.additions} additions, ${stats.deletions} deletions`}
      disabled={!onReview}
      onPress={onReview}
      style={({ pressed }) => ({
        alignSelf: "flex-start",
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        paddingHorizontal: space.md,
        minHeight: 32,
        borderRadius: radius.pill,
        backgroundColor: pressed ? palette.controlActive : palette.secondary,
      })}
    >
      <Icon name="doc.text.magnifyingglass" size={13} color={palette.mutedForeground} />
      <Text variant="footnote" tone="muted">
        Changed {stats.files} {stats.files === 1 ? "file" : "files"}
      </Text>
      <Text variant="footnote" tone="success">
        +{stats.additions}
      </Text>
      <Text variant="footnote" tone="destructive">
        −{stats.deletions}
      </Text>
    </Pressable>
  );
}

export function PlanCard({
  plan,
  canImplement,
  onImplement,
  onRefine,
}: {
  plan: string;
  canImplement: boolean;
  onImplement: () => void;
  onRefine: () => void;
}) {
  const palette = useTheme();
  return (
    <Card>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Icon name="doc.text.fill" size={15} color={palette.status.warning.fill} />
        <Text variant="headline" accessibilityRole="header">
          Proposed plan
        </Text>
      </View>
      <Markdown text={plan} />
      {canImplement ? (
        <View style={{ flexDirection: "row", gap: space.sm, paddingTop: space.xs }}>
          <Button
            label="Implement plan"
            variant="primary"
            icon="play.fill"
            onPress={onImplement}
            style={{ flex: 1 }}
          />
          <Button label="Refine" icon="text.bubble" onPress={onRefine} />
        </View>
      ) : null}
    </Card>
  );
}
