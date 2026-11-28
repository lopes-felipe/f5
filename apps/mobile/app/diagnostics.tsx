import type { MobileShell } from "@t3tools/contracts/mobile/v1";
import { nativeApplicationVersion, nativeBuildVersion } from "expo-application";
import { getNetworkStateAsync } from "expo-network";
import { useEffect, useRef, useState } from "react";
import { Platform, ScrollView, Share, Text } from "react-native";
import { checkPhoneAccess, type RouteCheck } from "../src/core/diagnostics";
import { useMobileModel } from "../src/core/model";
import { mobileSync } from "../src/core/sync";
import { MobileConnectionError } from "../src/core/wsClient";
import { ThreadList } from "../src/ThreadList";
import { Action, Card, styles } from "../src/ui";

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
  if (result.failedAt) lines.push("Failed at " + result.failedAt);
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
      const results = await mobileSync.runDiagnostics(
        (paired, signal) =>
          checkPhoneAccess(paired, signal, (shell, signal) => {
            signal.throwIfAborted();
            return new Promise<void>((resolve, reject) => {
              let timer: ReturnType<typeof setTimeout>;
              const finish = () => {
                clearTimeout(timer);
                signal.removeEventListener("abort", abort);
              };
              const abort = () => {
                finish();
                reject(signal.reason);
              };
              timer = setTimeout(() => {
                finish();
                reject(new Error("First list layout timed out"));
              }, 5000);
              signal.addEventListener("abort", abort, { once: true });
              setPreview({
                shell,
                laidOut: () => {
                  finish();
                  resolve();
                },
              });
            }).finally(() => {
              if (!controller.signal.aborted) setPreview(null);
            });
          }),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setReport(
        [
          "F5 " +
            nativeApplicationVersion +
            " (" +
            nativeBuildVersion +
            ") · " +
            Platform.OS +
            " " +
            Platform.Version,
          "Host " + (hostVersion ?? "unknown") + " · Network " + (network?.type ?? "unknown"),
          ...results.map(formatRoute),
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
      <ThreadList
        shell={preview.shell}
        ready
        header={<Text style={styles.heading}>Measuring the first thread layout…</Text>}
        onFirstLayout={preview.laidOut}
      />
    );

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Card title="Connection checks">
        <Text style={styles.muted}>
          Checks each saved Tailscale address, measures the thread list, and uploads and downloads a
          small test file that expires on the host. Keep F5 open until the report appears.
        </Text>
        <Action
          label={running ? "Checking…" : "Run connection checks"}
          disabled={running || !server}
          onPress={() => void start()}
        />
        {error && <Text style={styles.alert}>{error}</Text>}
      </Card>
      {report && (
        <Card title="Results">
          <Text selectable accessibilityLiveRegion="polite" style={styles.text}>
            {report}
          </Text>
          <Action
            label="Share results"
            quiet
            onPress={() => void Share.share({ message: report })}
          />
        </Card>
      )}
    </ScrollView>
  );
}
