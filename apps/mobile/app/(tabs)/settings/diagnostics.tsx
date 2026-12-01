import type { MobileShell } from "@t3tools/contracts/mobile/v1";
import { nativeApplicationVersion, nativeBuildVersion } from "expo-application";
import { getNetworkStateAsync } from "expo-network";
import { useEffect, useRef, useState } from "react";
import { Platform, ScrollView, Share } from "react-native";
import {
  checkPhoneAccess,
  type RouteCheck,
  waitForFirstListLayout,
} from "../../../src/core/diagnostics";
import { useMobileModel } from "../../../src/core/model";
import { mobileSync } from "../../../src/core/sync";
import { MobileConnectionError } from "../../../src/core/wsClient";
import { Button, Card, Screen, Text } from "../../../src/design/primitives";
import { space } from "../../../src/design/tokens";
import { TriageList } from "../../../src/features/inbox/TriageList";

export { RouteErrorBoundary as ErrorBoundary } from "../../../src/features/shared/ErrorBoundary";

type Preview = { shell: typeof MobileShell.Type; laidOut: () => void };

function formatRoute({ route, ...result }: RouteCheck) {
  const lines: string[] = [];
  if (result.socketMs !== undefined)
    lines.push("HTTP bootstrap and WebSocket passed in " + result.socketMs + " ms");
  if (result.decodeMs !== undefined) {
    lines.push(result.projects + " projects, " + result.threads + " threads");
    lines.push(
      result.gzipBytes === undefined ? "Gzip size unavailable" : result.gzipBytes + " gzip bytes",
      "JSON and schema decode " + result.decodeMs + " ms",
    );
  }
  if (result.firstListMs !== undefined)
    lines.push(
      "First list layout " + result.firstListMs + " ms, " + result.firstListTotalMs + " ms total",
    );
  if (result.attachment === "passed") lines.push("Temporary attachment upload and download passed");
  for (const { stage, reason } of result.failures) {
    lines.push("Failed at " + stage + " (" + reason + ")");
  }
  return route + "\n" + lines.join("\n");
}

export default function Diagnostics() {
  const server = useMobileModel((state) => state.server);
  const hostVersion = useMobileModel((state) => state.info?.serverVersion);
  const [running, setRunning] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [report, setReport] = useState("");
  const [error, setError] = useState("");
  const run = useRef<AbortController | null>(null);
  useEffect(() => () => run.current?.abort(), []);

  async function start() {
    if (run.current) return;
    const controller = new AbortController();
    run.current = controller;
    setRunning(true);
    setReport("");
    setError("");
    try {
      const network = await getNetworkStateAsync().catch(() => undefined);
      const { routes } = await mobileSync.runDiagnostics(
        (paired, signal) =>
          checkPhoneAccess(paired, signal, (shell, signal) =>
            waitForFirstListLayout(signal, (laidOut) => setPreview({ shell, laidOut })).finally(
              () => {
                if (!controller.signal.aborted) setPreview(null);
              },
            ),
          ),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setReport(
        [
          "F5 " +
            (nativeApplicationVersion ?? "unknown") +
            " (" +
            (nativeBuildVersion ?? "unknown") +
            ") · " +
            Platform.OS +
            " " +
            Platform.Version,
          "Host " +
            (routes.find((route) => route.hostVersion)?.hostVersion ?? hostVersion ?? "unknown") +
            " · Network " +
            (network?.type ?? "unknown"),
          ...routes.map(formatRoute),
        ].join("\n\n"),
      );
    } catch (problem) {
      if (!controller.signal.aborted)
        setError(
          problem instanceof MobileConnectionError && problem.state === "rate-limited"
            ? "The host asked F5 to wait. Try again after the connection recovers."
            : "The check stopped. Keep F5 open and try again.",
        );
    } finally {
      run.current = null;
      if (!controller.signal.aborted) {
        setPreview(null);
        setRunning(false);
      }
    }
  }

  if (preview)
    return (
      <Screen grouped>
        <TriageList
          shell={preview.shell}
          visits={null}
          actionsEnabled={false}
          onOpen={() => {}}
          header={
            <Text variant="headline" style={{ padding: space.lg }}>
              Measuring the first thread layout…
            </Text>
          }
          onFirstLayout={preview.laidOut}
        />
      </Screen>
    );

  return (
    <Screen grouped>
      <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.lg }}>
        <Card>
          <Text tone="muted">
            Checks each saved Tailscale address, measures the thread list, and uploads and downloads
            a small test file that expires on the host. Keep F5 open until the report appears.
          </Text>
          <Button
            label={running ? "Checking…" : "Run connection checks"}
            variant="primary"
            loading={running}
            disabled={!server}
            onPress={() => void start()}
          />
          {error ? <Text tone="destructive">{error}</Text> : null}
        </Card>
        {report ? (
          <Card>
            <Text variant="headline" accessibilityRole="header">
              Results
            </Text>
            <Button
              label="Share results"
              icon="square.and.arrow.up"
              onPress={() => void Share.share({ message: report })}
            />
            <Text selectable accessibilityLiveRegion="polite" variant="footnote" mono>
              {report}
            </Text>
          </Card>
        ) : null}
      </ScrollView>
    </Screen>
  );
}
