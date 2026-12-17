import { mobileResults } from "@t3tools/contracts/mobile/v1";
import { Schema } from "effect";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, ScrollView, View } from "react-native";
import { Directions, Gesture, GestureDetector } from "react-native-gesture-handler";
import { useMobileModel } from "../../../../src/core/model";
import { mobileSync } from "../../../../src/core/sync";
import {
  parseUnifiedDiff,
  type ParsedDiffFile,
  type ParsedDiffLine,
} from "../../../../src/diffParser";
import { haptic } from "../../../../src/design/haptics";
import { Icon, type SFSymbol } from "../../../../src/design/icons";
import { InsetItem } from "../../../../src/design/InsetGroup";
import {
  Button,
  Card,
  EmptyState,
  IconButton,
  Screen,
  Segmented,
  Spinner,
  Text,
} from "../../../../src/design/primitives";
import { useTheme } from "../../../../src/design/theme";
import { diffText, space, type Palette } from "../../../../src/design/tokens";
import {
  gutterDigits,
  hunkIndices,
  LARGE_FILE_LINES,
  summarizeFile,
  type ChangeKind,
  type FileSummary,
} from "../../../../src/features/review/review";
import { describeRpcError, rpcErrorCode } from "../../../../src/features/shared/hostAction";

import { onActiveHost } from "../../../../src/features/thread/HostGuard";
export { RouteErrorBoundary as ErrorBoundary } from "../../../../src/features/shared/ErrorBoundary";

type Scope = "turn" | "conversation";
type Review =
  | { state: "loading" }
  | { state: "error"; message: string; retry: boolean }
  | {
      state: "ready";
      files: readonly ParsedDiffFile[];
      summaries: readonly FileSummary[];
      truncated: boolean;
    };
const decodeReview = Schema.decodeUnknownSync(mobileResults.getCheckpointReview);

const kindGlyph: Record<ChangeKind, { icon: SFSymbol; label: string }> = {
  added: { icon: "plus.square", label: "Added" },
  deleted: { icon: "minus.square", label: "Deleted" },
  renamed: { icon: "arrow.right.square", label: "Renamed" },
  modified: { icon: "square.and.pencil", label: "Modified" },
};

function kindColor(palette: Palette, kind: ChangeKind) {
  return kind === "added"
    ? palette.status.success.text
    : kind === "deleted"
      ? palette.status.destructive.text
      : palette.mutedForeground;
}

const DiffLine = memo(function DiffLine({
  line,
  digits,
  wrap,
}: {
  line: ParsedDiffLine;
  digits: number;
  wrap: boolean;
}) {
  const palette = useTheme();
  if (line.type === "hunk" || line.type === "meta")
    return (
      <View
        style={{
          backgroundColor: palette.muted,
          paddingHorizontal: space.md,
          paddingVertical: space.xs,
        }}
      >
        <Text
          style={[diffText, { color: palette.mutedForeground }]}
          numberOfLines={wrap ? undefined : 1}
        >
          {line.content}
        </Text>
      </View>
    );
  const sign = line.type === "add" ? "+" : line.type === "delete" ? "−" : " ";
  const background =
    line.type === "add" ? palette.diffAdd : line.type === "delete" ? palette.diffDelete : undefined;
  const signColor =
    line.type === "add"
      ? palette.status.success.text
      : line.type === "delete"
        ? palette.status.destructive.text
        : palette.faintForeground;
  return (
    <View style={{ flexDirection: "row", backgroundColor: background }}>
      <Text
        style={[diffText, { color: palette.faintForeground, paddingLeft: space.sm }]}
        accessibilityElementsHidden
        importantForAccessibility="no"
      >
        {String(line.oldLine ?? "").padStart(digits)} {String(line.newLine ?? "").padStart(digits)}
      </Text>
      <Text style={[diffText, { color: signColor, width: 16, textAlign: "center" }]}>{sign}</Text>
      <Text
        selectable
        style={[
          diffText,
          { color: palette.foreground, paddingRight: space.md, flexShrink: wrap ? 1 : 0 },
        ]}
      >
        {line.content || " "}
      </Text>
    </View>
  );
});

function FileDiff({ file, wrap }: { file: ParsedDiffFile; wrap: boolean }) {
  const palette = useTheme();
  const [showLarge, setShowLarge] = useState(false);
  const digits = useMemo(() => gutterDigits(file), [file]);
  const sticky = useMemo(() => hunkIndices(file), [file]);
  if (file.lines.length > LARGE_FILE_LINES && !showLarge)
    return (
      <EmptyState
        icon="doc.text"
        title="Large file"
        message={`This file has ${file.lines.length} diff lines.`}
        action={<Button label="Show diff" onPress={() => setShowLarge(true)} />}
      />
    );
  const list = (
    <FlatList
      data={file.lines}
      keyExtractor={(line) => line.id}
      renderItem={({ item }) => <DiffLine line={item} digits={digits} wrap={wrap} />}
      stickyHeaderIndices={sticky}
      initialNumToRender={60}
      windowSize={11}
      style={{ backgroundColor: palette.background }}
      contentContainerStyle={{ paddingBottom: space.xxl }}
    />
  );
  return wrap ? (
    list
  ) : (
    <ScrollView horizontal bounces={false} contentContainerStyle={{ minWidth: "100%" }}>
      {list}
    </ScrollView>
  );
}

/** A checkpoint's changes: the file list, then one file's unified diff. Swipe between files. */
function ReviewScreen() {
  const router = useRouter();
  const palette = useTheme();
  const params = useLocalSearchParams<{
    threadId: string;
    scope?: string;
    turnCount?: string;
    canReviewTurn?: string;
  }>();
  const threadId = params.threadId;
  const latest = useMobileModel((state) => state.details.get(threadId)?.reviewCheckpoint);
  // A turn chip opens its own checkpoint; otherwise the latest one.
  const pinned = Number(params.turnCount);
  const checkpoint = useMemo(
    () =>
      Number.isInteger(pinned) && pinned > 0
        ? { turnCount: pinned, canReviewTurn: params.canReviewTurn === "1" }
        : latest,
    [latest, params.canReviewTurn, pinned],
  );
  const status = useMobileModel((state) => state.status);
  const [scope, setScope] = useState<Scope>(
    params.scope === "conversation" || !checkpoint?.canReviewTurn ? "conversation" : "turn",
  );
  const [review, setReview] = useState<Review>({ state: "loading" });
  const [index, setIndex] = useState<number | null>(null);
  const [wrap, setWrap] = useState(false);
  const generation = useRef(0);
  const turnCount = checkpoint?.turnCount;

  const load = useCallback(async () => {
    if (turnCount === undefined) return;
    const request = ++generation.current;
    setReview({ state: "loading" });
    setIndex(null);
    try {
      const { patch, truncated } = decodeReview(
        await mobileSync.rpc("getCheckpointReview", { threadId, turnCount, scope }, true),
      );
      if (request !== generation.current) return;
      const files = parseUnifiedDiff(patch);
      setReview({ state: "ready", files, summaries: files.map(summarizeFile), truncated });
    } catch (error) {
      if (request !== generation.current) return;
      const code = rpcErrorCode(error);
      setReview({
        state: "error",
        retry: code !== "workspace-unavailable" && code !== "forbidden",
        message: describeRpcError(
          error,
          {
            "stale-action": "The checkpoint changed. Try again after syncing.",
            "workspace-unavailable": "This patch is unavailable on iPhone. Check it on the host.",
            forbidden: "This patch is unavailable on iPhone. Check it on the host.",
          },
          "Couldn't load the diff. Check the connection and try again.",
        ),
      });
    }
  }, [scope, threadId, turnCount]);

  // Load once the connection is ready, and again when the scope changes.
  const ready = status === "ready";
  useEffect(() => {
    if (ready) void load();
  }, [load, ready]);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  const files = review.state === "ready" ? review.files : [];
  const file = index === null ? undefined : files[index];
  const summary = index === null || review.state !== "ready" ? undefined : review.summaries[index];
  const step = useCallback(
    (offset: number) =>
      setIndex((current) => {
        if (current === null) return current;
        const next = current + offset;
        if (next < 0 || next >= files.length) return current;
        haptic.selection();
        return next;
      }),
    [files.length],
  );
  const swipe = useMemo(
    () =>
      Gesture.Race(
        Gesture.Fling()
          .direction(Directions.RIGHT)
          .runOnJS(true)
          .onEnd(() => step(-1)),
        Gesture.Fling()
          .direction(Directions.LEFT)
          .runOnJS(true)
          .onEnd(() => step(1)),
      ),
    [step],
  );

  const title = file && summary ? summary.path.split("/").at(-1)! : "Changes";
  return (
    <Screen grouped={!file}>
      <Stack.Screen
        options={{
          title,
          headerLeft: () =>
            file ? (
              <IconButton
                icon="chevron.left"
                label="All files"
                variant="ghost"
                onPress={() => setIndex(null)}
              />
            ) : null,
          headerRight: () =>
            file ? (
              <View style={{ flexDirection: "row", gap: space.xs }}>
                <IconButton
                  icon={wrap ? "arrow.left.and.right.text.vertical" : "text.alignleft"}
                  label={wrap ? "Scroll long lines" : "Wrap long lines"}
                  variant="ghost"
                  onPress={() => setWrap((value) => !value)}
                />
                <IconButton
                  icon="chevron.up"
                  label="Previous file"
                  variant="ghost"
                  disabled={index === 0}
                  onPress={() => step(-1)}
                />
                <IconButton
                  icon="chevron.down"
                  label="Next file"
                  variant="ghost"
                  disabled={index === files.length - 1}
                  onPress={() => step(1)}
                />
              </View>
            ) : (
              <Button label="Done" variant="ghost" size="sm" onPress={() => router.back()} />
            ),
        }}
      />
      {!checkpoint ? (
        <EmptyState
          icon="doc.text.magnifyingglass"
          title="No checkpoint"
          message="This conversation has no changes to review yet."
        />
      ) : file && summary ? (
        <GestureDetector gesture={swipe}>
          <View style={{ flex: 1 }}>
            <View style={{ paddingHorizontal: space.lg, paddingVertical: space.sm, gap: 2 }}>
              <Text variant="footnote" tone="muted" numberOfLines={2} selectable>
                {summary.previousPath ? `${summary.previousPath} → ${summary.path}` : summary.path}
              </Text>
              <Text variant="caption" tone="faint">
                {index! + 1} of {files.length} · +{summary.additions} −{summary.deletions}
              </Text>
            </View>
            <FileDiff key={file.id} file={file} wrap={wrap} />
          </View>
        </GestureDetector>
      ) : (
        <FlatList
          data={review.state === "ready" ? review.summaries : []}
          keyExtractor={(_, i) => String(i)}
          contentContainerStyle={{ paddingVertical: space.lg, gap: 0 }}
          ListHeaderComponent={
            <View style={{ paddingHorizontal: space.lg, paddingBottom: space.lg, gap: space.md }}>
              {checkpoint.canReviewTurn && checkpoint.turnCount > 1 ? (
                <Segmented
                  value={scope}
                  options={[
                    { value: "turn", label: params.turnCount ? "This turn" : "Latest turn" },
                    { value: "conversation", label: "Conversation" },
                  ]}
                  onChange={setScope}
                />
              ) : null}
              {review.state === "ready" && review.truncated ? (
                <Card tone="warning">
                  <Text variant="footnote">
                    The file list and patch are partial. Open this checkpoint on the host for the
                    full diff.
                  </Text>
                </Card>
              ) : null}
              {review.state === "ready" && review.files.length ? (
                <Text variant="footnote" tone="muted">
                  {review.files.length} {review.files.length === 1 ? "file" : "files"} · +
                  {review.summaries.reduce((sum, entry) => sum + entry.additions, 0)} −
                  {review.summaries.reduce((sum, entry) => sum + entry.deletions, 0)}
                </Text>
              ) : null}
            </View>
          }
          ListEmptyComponent={
            review.state === "loading" ? (
              <Spinner label="Loading changes" size="large" />
            ) : review.state === "error" ? (
              <EmptyState
                icon="exclamationmark.triangle"
                title="Couldn't load changes"
                message={review.message}
                action={
                  review.retry ? (
                    <Button label="Try again" disabled={!ready} onPress={() => void load()} />
                  ) : undefined
                }
              />
            ) : (
              <EmptyState
                icon="checkmark.circle"
                title={review.truncated ? "Too large for iPhone" : "No changed files"}
                message={review.truncated ? "No complete file patches fit on iPhone." : undefined}
              />
            )
          }
          renderItem={({ item, index: row }) => (
            <InsetItem index={row} count={files.length}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${kindGlyph[item.kind].label} ${item.path}, ${item.additions} additions, ${item.deletions} deletions`}
                onPress={() => setIndex(row)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.md,
                  minHeight: 52,
                  paddingHorizontal: space.lg,
                  paddingVertical: space.sm,
                  backgroundColor: pressed ? palette.controlHover : undefined,
                })}
              >
                <Icon
                  name={kindGlyph[item.kind].icon}
                  size={16}
                  color={kindColor(palette, item.kind)}
                />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text variant="callout" numberOfLines={1}>
                    {item.path.split("/").at(-1)}
                  </Text>
                  <Text variant="caption" tone="muted" numberOfLines={1} ellipsizeMode="head">
                    {item.path}
                  </Text>
                </View>
                <Text variant="footnote" tone="success">
                  +{item.additions}
                </Text>
                <Text variant="footnote" tone="destructive">
                  −{item.deletions}
                </Text>
                <Icon name="chevron.right" size={12} color={palette.faintForeground} />
              </Pressable>
            </InsetItem>
          )}
        />
      )}
    </Screen>
  );
}

export default onActiveHost(ReviewScreen);
