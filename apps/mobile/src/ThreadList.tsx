import type { MobileShell, MobileThreadShell } from "@t3tools/contracts/mobile/v1";
import { compareThreadsByActivity } from "@t3tools/shared/threadOrdering";
import { hasUnseenCompletion } from "@t3tools/shared/threadAttention";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { Pressable, SectionList, Text, View } from "react-native";
import { colors, styles } from "./ui";

type Thread = typeof MobileThreadShell.Type;

function attention(thread: Thread) {
  const { pendingApprovalRequestIds, pendingInputRequestIds, planReady, latestFailedTurnId } =
    thread.attention;
  if (pendingApprovalRequestIds.length) return { label: "Approval needed", order: 0 };
  if (pendingInputRequestIds.length) return { label: "Answer needed", order: 1 };
  if (thread.workflowRole) return null;
  if (planReady) return { label: "Plan ready", order: 2 };
  if (latestFailedTurnId) return { label: "Turn failed", order: 3 };
  return null;
}

export function ThreadList({
  shell,
  header,
  refresh,
  ready,
  onOpen,
  onActions,
  visits,
  onFirstLayout,
}: {
  shell: typeof MobileShell.Type | null;
  header: ReactElement;
  refresh?: ReactElement;
  ready: boolean;
  onOpen?: (id: string) => void;
  onActions?: (thread: Thread) => void;
  visits?: Readonly<Record<string, string>> | null;
  onFirstLayout?: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function schedule() {
      const time = Date.now();
      setNow(time);
      let next = Infinity;
      for (const thread of shell?.threads ?? []) {
        const expiry = Date.parse(thread.snoozedUntil ?? "");
        if (expiry > time && expiry < next) next = expiry;
      }
      if (Number.isFinite(next))
        timer = setTimeout(schedule, Math.min(next - time + 1, 2_147_483_647));
    }
    schedule();
    return () => clearTimeout(timer);
  }, [shell]);
  const sections = useMemo(() => {
    const projectNames = new Map(shell?.projects.map((project) => [project.id, project.name]));
    const threads = (shell?.threads ?? [])
      .filter(
        (thread) =>
          !thread.archivedAt &&
          !thread.settledAt &&
          !thread.isSideChat &&
          (!thread.snoozedUntil || Date.parse(thread.snoozedUntil) <= now) &&
          (!thread.workflowRole || attention(thread)),
      )
      .map((thread) => ({ ...thread, lastInteractionAt: thread.latestActivityAt }))
      .sort(compareThreadsByActivity);
    const needs: Thread[] = [];
    const working: Thread[] = [];
    const recent: Thread[] = [];
    for (const thread of threads) {
      if (attention(thread)) needs.push(thread);
      else if (thread.sessionStatus === "running" || thread.sessionStatus === "connecting")
        working.push(thread);
      else recent.push(thread);
    }
    needs.sort((a, b) => (attention(a)?.order ?? 0) - (attention(b)?.order ?? 0));
    return [
      { title: "Needs you", data: needs },
      { title: "Working", data: working },
      { title: "Recent", data: recent },
    ]
      .filter(({ data }) => data.length > 0)
      .map(({ title, data }) => {
        const groups = new Map<string | null, Thread[]>();
        for (const thread of data) {
          const group = groups.get(thread.projectId);
          if (group) group.push(thread);
          else groups.set(thread.projectId, [thread]);
        }
        return {
          title,
          data: [...groups].flatMap(([projectId, group]) =>
            group.map((thread, index) => ({
              thread,
              project: index === 0 ? projectNames.get(projectId ?? "") : undefined,
            })),
          ),
        };
      });
  }, [shell, now]);
  const firstId = sections[0]?.data[0]?.thread.id;

  return (
    <SectionList<{ thread: Thread; project: string | undefined }, { title: string }>
      style={styles.screen}
      contentContainerStyle={[styles.content, { flexGrow: 1 }]}
      stickySectionHeadersEnabled={false}
      sections={sections}
      keyExtractor={(item) => item.thread.id}
      refreshControl={refresh}
      ListHeaderComponent={header}
      ListEmptyComponent={() =>
        ready ? (
          <View onLayout={onFirstLayout}>
            <Text style={styles.muted}>No active conversations.</Text>
          </View>
        ) : null
      }
      renderSectionHeader={({ section }) => (
        <Text accessibilityRole="header" style={[styles.heading, { marginVertical: 8 }]}>
          {section.title}
        </Text>
      )}
      renderItem={({ item: { thread: item, project } }) => {
        const decision = attention(item);
        const unseen =
          visits?.[""] !== undefined &&
          !decision &&
          item.latestTurn?.state === "completed" &&
          hasUnseenCompletion({
            latestTurn: { ...item.latestTurn, requestedAt: item.createdAt },
            lastVisitedAt: Object.hasOwn(visits, item.id) ? visits[item.id] : visits[""],
          });
        return (
          <Pressable
            accessibilityRole={onOpen ? "button" : undefined}
            style={[styles.card, { marginBottom: 8 }]}
            onLayout={item.id === firstId ? onFirstLayout : undefined}
            onPress={onOpen ? () => onOpen(item.id) : undefined}
            onLongPress={onActions && ready ? () => onActions(item) : undefined}
            accessibilityActions={
              onActions && ready ? [{ name: "options", label: "Conversation actions" }] : []
            }
            onAccessibilityAction={(event) => {
              if (ready && event.nativeEvent.actionName === "options") onActions?.(item);
            }}
          >
            {project && <Text style={styles.muted}>{project}</Text>}
            <Text style={styles.text} numberOfLines={2}>
              {item.title}
            </Text>
            {decision && (
              <Text style={{ color: colors.accent, fontWeight: "600" }}>{decision.label}</Text>
            )}
            {unseen && <Text style={styles.muted}>Completed · Unread</Text>}
          </Pressable>
        );
      }}
    />
  );
}
