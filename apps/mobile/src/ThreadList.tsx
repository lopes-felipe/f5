import type { MobileShell, MobileThreadShell } from "@t3tools/contracts/mobile/v1";
import { useMemo, type ReactElement } from "react";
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
  onFirstLayout,
}: {
  shell: typeof MobileShell.Type | null;
  header: ReactElement;
  refresh?: ReactElement;
  ready: boolean;
  onOpen?: (id: string) => void;
  onFirstLayout?: () => void;
}) {
  const sections = useMemo(() => {
    const now = Date.now();
    const threads = (shell?.threads ?? [])
      .filter(
        (thread) =>
          !thread.archivedAt &&
          !thread.settledAt &&
          !thread.isSideChat &&
          (!thread.snoozedUntil || Date.parse(thread.snoozedUntil) <= now) &&
          (!thread.workflowRole || attention(thread)),
      )
      .sort(
        (left, right) =>
          right.latestActivityAt.localeCompare(left.latestActivityAt) ||
          right.createdAt.localeCompare(left.createdAt) ||
          right.id.localeCompare(left.id),
      );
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
    ].filter(({ data }) => data.length > 0);
  }, [shell]);
  const projectNames = useMemo(
    () => new Map(shell?.projects.map((project) => [project.id, project.name])),
    [shell],
  );
  const firstId = sections[0]?.data[0]?.id;

  return (
    <SectionList<Thread, { title: string }>
      style={styles.screen}
      contentContainerStyle={[styles.content, { flexGrow: 1 }]}
      stickySectionHeadersEnabled={false}
      sections={sections}
      keyExtractor={(item) => item.id}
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
      renderItem={({ item }) => {
        const decision = attention(item);
        return (
          <Pressable
            accessibilityRole={onOpen ? "button" : undefined}
            style={[styles.card, { marginBottom: 8 }]}
            onLayout={item.id === firstId ? onFirstLayout : undefined}
            onPress={onOpen ? () => onOpen(item.id) : undefined}
          >
            {item.projectId && <Text style={styles.muted}>{projectNames.get(item.projectId)}</Text>}
            <Text style={styles.text} numberOfLines={2}>
              {item.title}
            </Text>
            {decision && (
              <Text style={{ color: colors.accent, fontWeight: "600" }}>{decision.label}</Text>
            )}
          </Pressable>
        );
      }}
    />
  );
}
