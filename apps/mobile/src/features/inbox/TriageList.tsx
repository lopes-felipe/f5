import type { MobileShell } from "@t3tools/contracts/mobile/v1";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { SectionList, View } from "react-native";
import { InsetHeader, InsetItem } from "../../design/InsetGroup";
import { EmptyState } from "../../design/primitives";
import { space } from "../../design/tokens";
import { useNow } from "../shared/useNow";
import { nextSnoozeExpiry, type Thread, type Visits } from "../threads/status";
import { ThreadRow } from "../threads/ThreadRow";
import { triage, type TriageItem, type TriageSection } from "./triage";

/** Re-renders when a snooze expires so the conversation reappears on time. */
function useSnoozeClock(shell: typeof MobileShell.Type | null) {
  const minute = useNow(60_000);
  const [now, setNow] = useState(minute);
  useEffect(() => setNow(Date.now()), [minute, shell]);
  useEffect(() => {
    const next = nextSnoozeExpiry(shell?.threads ?? [], now);
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - now + 1, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [now, shell]);
  return now;
}

export function TriageList({
  shell,
  visits,
  header,
  refreshControl,
  actionsEnabled,
  onOpen,
  onFirstLayout,
  emptyAction,
}: {
  shell: typeof MobileShell.Type | null;
  visits: Visits;
  header?: ReactElement;
  refreshControl?: ReactElement;
  actionsEnabled: boolean;
  onOpen: (thread: Thread) => void;
  onFirstLayout?: () => void;
  emptyAction?: ReactElement;
}) {
  const now = useSnoozeClock(shell);
  const { sections } = useMemo(() => triage(shell, visits, now), [shell, visits, now]);
  const firstId = sections[0]?.data[0]?.thread.id;
  return (
    <SectionList<TriageItem, TriageSection>
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl, flexGrow: 1 }}
      stickySectionHeadersEnabled={false}
      sections={sections}
      keyExtractor={(item) => item.thread.id}
      refreshControl={refreshControl}
      ListHeaderComponent={header}
      ListEmptyComponent={
        shell ? (
          <View onLayout={onFirstLayout}>
            <EmptyState
              icon="checkmark.seal"
              title="All clear"
              message="Nothing needs you right now. New approvals, questions and finished turns appear here."
              action={emptyAction}
            />
          </View>
        ) : undefined
      }
      renderSectionHeader={({ section }) => (
        <InsetHeader title={section.title} detail={String(section.data.length)} />
      )}
      renderItem={({ item, index, section }) => (
        <View onLayout={item.thread.id === firstId ? onFirstLayout : undefined}>
          <InsetItem index={index} count={section.data.length}>
            <ThreadRow
              thread={item.thread}
              state={item.state}
              projectName={item.projectName}
              now={now}
              onOpen={onOpen}
              actionsEnabled={actionsEnabled}
            />
          </InsetItem>
        </View>
      )}
    />
  );
}
