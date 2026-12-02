import { MOBILE_CLIENT_REPORT_MAX_CHARS } from "@t3tools/contracts/mobile/v1";
import { useState } from "react";
import { Alert, FlatList, Pressable, Share, View } from "react-native";
import {
  clearCrashReports,
  formatCrashReport,
  useCrashReports,
  type CrashReport,
} from "../../../src/core/crashReports";
import { useMobileModel } from "../../../src/core/model";
import { mobileSync } from "../../../src/core/sync";
import { Button, Card, EmptyState, Screen, Text } from "../../../src/design/primitives";
import { space } from "../../../src/design/tokens";
import { showToast } from "../../../src/design/toast";
import { relativeTime } from "../../../src/features/connection/connection";
import { describeRpcError } from "../../../src/features/shared/hostAction";

export { RouteErrorBoundary as ErrorBoundary } from "../../../src/features/shared/ErrorBoundary";

function ReportCard({ report, canSend }: { report: CrashReport; canSend: boolean }) {
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const text = formatCrashReport(report);
  return (
    <Card>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={{ gap: space.xs }}
      >
        <Text variant="headline">
          {report.name}
          <Text variant="footnote" tone="muted">
            {"  "}
            {relativeTime(report.at)}
          </Text>
        </Text>
        <Text variant="callout" tone="muted" numberOfLines={open ? undefined : 2}>
          {report.message}
        </Text>
        <Text variant="footnote" tone={report.fatal ? "destructive" : "faint"}>
          {report.fatal ? "Closed the app" : "Caught by F5"} · {report.route}
        </Text>
      </Pressable>
      {open ? (
        <>
          <Text selectable variant="caption" mono>
            {report.stack || "No stack trace"}
          </Text>
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button
              label="Share"
              size="sm"
              icon="square.and.arrow.up"
              onPress={() => void Share.share({ message: text })}
            />
            {canSend ? (
              <Button
                label="Send to host"
                size="sm"
                icon="paperplane"
                loading={sending}
                onPress={() => {
                  setSending(true);
                  void mobileSync
                    .rpc(
                      "reportClientError",
                      { report: text.slice(0, MOBILE_CLIENT_REPORT_MAX_CHARS) },
                      true,
                    )
                    .then(
                      () => showToast("Sent to the host log", { tone: "success" }),
                      (error: unknown) => showToast(describeRpcError(error), { tone: "warning" }),
                    )
                    .finally(() => setSending(false));
                }}
              />
            ) : null}
          </View>
        </>
      ) : null}
    </Card>
  );
}

export default function CrashReports() {
  const reports = useCrashReports((state) => state.reports);
  const canSend = useMobileModel(
    (state) => state.info?.clientReports === true && state.status === "ready",
  );
  const serverId = useMobileModel((state) => state.server?.serverId);
  return (
    <Screen grouped>
      <FlatList
        data={reports}
        keyExtractor={(report) => report.id}
        contentContainerStyle={{ padding: space.lg, gap: space.md, flexGrow: 1 }}
        ListHeaderComponent={
          <Text variant="footnote" tone="muted">
            Reports stay on this phone. They record where F5 failed and the stack, never
            conversation text.
          </Text>
        }
        ListEmptyComponent={<EmptyState icon="checkmark.shield" title="No crash reports" />}
        renderItem={({ item }) => (
          // A report only goes to the host that was connected when it happened.
          <ReportCard report={item} canSend={canSend && item.serverId === serverId} />
        )}
        ListFooterComponent={
          reports.length ? (
            <Button
              label="Delete all reports"
              variant="destructive"
              onPress={() =>
                Alert.alert("Delete all crash reports?", undefined, [
                  { text: "Cancel", style: "cancel" },
                  { text: "Delete", style: "destructive", onPress: () => void clearCrashReports() },
                ])
              }
            />
          ) : undefined
        }
      />
    </Screen>
  );
}
